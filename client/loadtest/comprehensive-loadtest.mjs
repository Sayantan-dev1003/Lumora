import { io } from "socket.io-client";
import fs from "node:fs";
import { performance } from "node:perf_hooks";

const BASE = process.env.BASE_URL || "http://127.0.0.1:5000";
const FIXTURE = process.env.LOADTEST_FIXTURE || "/tmp/lumora-loadtest-fixture.json";
const LEVELS = (process.env.LOAD_LEVELS || "100,250,500,1000,1500,2000")
  .split(",").map((v) => Number(v.trim())).filter((v) => v > 0);
const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const allUsers = fixture.users;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (values, p) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Number(s[Math.max(0, Math.ceil(p / 100 * s.length) - 1)].toFixed(2));
};
const cookie = (token) => "token=" + token;

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  }));
}

async function connectSocket(user, join = true, joinDense = false) {
  const started = performance.now();
  const socket = io(BASE, {
    transports: ["websocket"], reconnection: false, timeout: 15000,
    extraHeaders: { Cookie: cookie(user.token) },
  });
  const received = new Set();
  const eventTimes = [];
  const starts = new Map();

  socket.on("task_created", (task) => {
    if (!task?.title) return;
    received.add(task.title);
    if (starts.has(task.title)) eventTimes.push(performance.now() - starts.get(task.title));
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      resolve({ ok: false, error: "connect-timeout" });
    }, 16000);
    socket.once("connect", () => {
      clearTimeout(timer);
      if (join) socket.emit("join_board", { boardId: user.boardId });
      if (joinDense) socket.emit("join_board", { boardId: user.denseBoardId });
      resolve({ ok: true, connectMs: performance.now() - started });
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve({ ok: false, error: error.message });
    });
  });
  return { ...outcome, socket, user, received, eventTimes, starts };
}

async function connectInvalid(token) {
  const socket = io(BASE, {
    transports: ["websocket"], reconnection: false, timeout: 5000,
    extraHeaders: token ? { Cookie: cookie(token) } : {},
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.disconnect(); resolve({ rejected: false, reason: "timeout" });
    }, 6000);
    socket.once("connect", () => {
      clearTimeout(timer); socket.disconnect();
      resolve({ rejected: false, reason: "unexpected-connect" });
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer); socket.disconnect();
      resolve({ rejected: true, reason: error.message });
    });
  });
}

async function requestJson(path, { user, token, method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const auth = token || user?.token;
  if (auth) headers.Cookie = cookie(auth);
  const response = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch {}
  return { status: response.status, json, raw };
}

async function runLoadLevel(level) {
  const users = allUsers.slice(0, level);
  const started = performance.now();
  const results = await Promise.all(users.map((user) => connectSocket(user)));
  const connected = results.filter((r) => r.ok);
  const connectionDuration = performance.now() - started;
  const connectionP95 = pct(connected.map((r) => r.connectMs), 95);
  const failedConnections = results.filter((r) => !r.ok).map((r) => r.error);

  if (connected.length !== level) {
    connected.forEach((r) => r.socket.disconnect());
    return { level, boards: level / 10, connected: connected.length,
      failedConnections, passed: false, reason: "connection failures" };
  }

  // Every client asks to join its seeded board; the server verifies each membership in PostgreSQL.
  await sleep(1500);
  const groups = [];
  for (let i = 0; i < level; i += 10) groups.push(users.slice(i, i + 10));

  // Attempt a cross-board join from a non-member. The next board's probe must not reach this socket.
  if (groups.length > 1) connected[0].socket.emit("join_board", { boardId: groups[1][0].boardId });
  await sleep(200);

  // One real task write per board: admin creates it and assigns it to one member.
  // Exactly the admin and assigned member should receive task_created.
  const probes = groups.map((group, index) => {
    const title = "LOAD-" + level + "-BOARD-" + index + "-" + group[0].userId;
    const adminSocket = connected[index * 10];
    const memberSocket = connected[index * 10 + 1];
    adminSocket.starts.set(title, performance.now());
    memberSocket.starts.set(title, performance.now());
    return { group, title, admin: group[0], member: group[1], boardId: group[0].boardId };
  });

  const apiLatencies = [];
  const apiFailures = [];
  const writesStarted = performance.now();
  await mapLimit(probes, 20, async (probe) => {
    const t = performance.now();
    const r = await requestJson("/api/tasks", {
      user: probe.admin, method: "POST",
      body: { title: probe.title, listId: probe.admin.listId, assignedUserId: probe.member.userId },
    });
    apiLatencies.push(performance.now() - t);
    if (r.status !== 201) apiFailures.push({ title: probe.title, status: r.status, body: r.raw.slice(0, 300) });
  });
  const writeDuration = (performance.now() - writesStarted) / 1000;

  const expected = probes.length * 2;
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    const delivered = connected.reduce((sum, r) => sum + r.received.size, 0);
    if (delivered >= expected) break;
    await sleep(100);
  }

  const missing = [];
  const leaks = [];
  for (let i = 0; i < probes.length; i++) {
    const probe = probes[i];
    const adminSocket = connected[i * 10];
    const memberSocket = connected[i * 10 + 1];
    if (!adminSocket.received.has(probe.title)) missing.push({ recipient: "admin", title: probe.title });
    if (!memberSocket.received.has(probe.title)) missing.push({ recipient: "assigned-member", title: probe.title });

    for (let j = 2; j < 10; j++) {
      if (connected[i * 10 + j].received.has(probe.title)) {
        leaks.push({ recipient: connected[i * 10 + j].user.userId, title: probe.title, reason: "same-board unauthorized recipient" });
      }
    }
    if (i === 1 && adminSocket.user.userId !== connected[0].user.userId &&
        connected[0].received.has(probe.title)) {
      leaks.push({ recipient: connected[0].user.userId, title: probe.title, reason: "cross-board join attempt" });
    }
  }

  const eventTimes = connected.flatMap((r) => r.eventTimes);
  const passed = connected.length === level && apiFailures.length === 0 &&
    missing.length === 0 && leaks.length === 0;
  const report = {
    level,
    boards: groups.length,
    authenticatedSocketConnections: connected.length,
    connectionP95Ms: connectionP95,
    connectionRatePerSecond: Number((connected.length / (connectionDuration / 1000)).toFixed(2)),
    boardProbeTaskWrites: probes.length,
    successfulTaskWrites: probes.length - apiFailures.length,
    apiWriteP95Ms: pct(apiLatencies, 95),
    taskWritesPerSecond: Number(((probes.length - apiFailures.length) / writeDuration).toFixed(2)),
    expectedAuthorizedEvents: expected,
    receivedExpectedEvents: expected - missing.length,
    authorizedEventDeliveryPct: Number(((expected - missing.length) / expected * 100).toFixed(2)),
    requestToEventP95Ms: pct(eventTimes, 95),
    missingAuthorizedEvents: missing.length,
    unauthorizedEventLeaks: leaks.length,
    failedConnections,
    apiFailures,
    passed,
  };
  connected.forEach((r) => r.socket.disconnect());
  await sleep(350);
  return report;
}

async function httpBurstTests() {
  const user = allUsers[0];
  const count = Number(process.env.HTTP_BURST_REQUESTS || 500);
  const limit = Number(process.env.HTTP_BURST_CONCURRENCY || 50);
  const paths = [
    "/health",
    "/api/boards?page=1&limit=10",
    "/api/tasks?boardId=" + user.boardId + "&page=1&limit=10",
    "/api/dashboard",
  ];
  const results = [];

  for (const path of paths) {
    const latencies = [];
    const failures = [];
    const started = performance.now();
    await mapLimit(Array.from({ length: count }, (_, i) => i), limit, async () => {
      const t = performance.now();
      try {
        const r = await requestJson(path, { user });
        latencies.push(performance.now() - t);
        if (r.status < 200 || r.status >= 300) {
          failures.push({ status: r.status, body: r.raw.slice(0, 200) });
        }
      } catch (error) {
        failures.push({ error: String(error) });
      }
    });
    const duration = (performance.now() - started) / 1000;
    results.push({
      path,
      requests: count,
      concurrency: limit,
      successes: count - failures.length,
      failures: failures.length,
      p50Ms: pct(latencies, 50),
      p95Ms: pct(latencies, 95),
      p99Ms: pct(latencies, 99),
      requestsPerSecond: Number(((count - failures.length) / duration).toFixed(2)),
      durationSeconds: Number(duration.toFixed(2)),
      sampleFailures: failures.slice(0, 5),
    });
  }

  return {
    totalRequests: count * paths.length,
    passed: results.every((r) => r.failures === 0),
    results,
  };
}

async function denseBoardTest() {
  const users = allUsers;
  const started = performance.now();
  const connections = await Promise.all(users.map((user) => connectSocket(user, false, true)));
  const connected = connections.filter((r) => r.ok);
  const failed = connections.filter((r) => !r.ok).map((r) => r.error);

  if (connected.length !== users.length) {
    connected.forEach((r) => r.socket.disconnect());
    return {
      passed: false,
      connected: connected.length,
      expected: users.length,
      failedConnections: failed.slice(0, 10),
    };
  }

  // All 2000 sockets request entry to one board; DB membership is checked for each.
  await sleep(2500);
  const admin = users[0];
  const assignee = users[1];
  const title = "DENSE-BOARD-" + Date.now();
  connected[0].starts.set(title, performance.now());
  connected[1].starts.set(title, performance.now());

  const write = await requestJson("/api/tasks", {
    user: admin,
    method: "POST",
    body: { title, listId: fixture.denseListId, assignedUserId: assignee.userId },
  });

  const eventDeadline = performance.now() + 15000;
  while (performance.now() < eventDeadline) {
    if (connected[0].received.has(title) && connected[1].received.has(title)) break;
    await sleep(100);
  }

  const adminReceived = connected[0].received.has(title);
  const assigneeReceived = connected[1].received.has(title);
  let unauthorizedRecipients = 0;
  for (let i = 2; i < connected.length; i++) {
    if (connected[i].received.has(title)) unauthorizedRecipients++;
  }

  const report = {
    usersOnOneBoard: users.length,
    authenticatedConnections: connected.length,
    connectionP95Ms: pct(connected.map((r) => r.connectMs), 95),
    taskCreateStatus: write.status,
    expectedAuthorizedRecipients: 2,
    receivedAuthorizedRecipients: Number(adminReceived) + Number(assigneeReceived),
    authorizedRecipientsCorrect: adminReceived && assigneeReceived,
    unauthorizedRecipients: unauthorizedRecipients,
    requestToEventP95Ms: pct(connected.flatMap((r) => r.eventTimes), 95),
    elapsedMs: Number((performance.now() - started).toFixed(2)),
    passed: connected.length === users.length && write.status === 201 &&
      adminReceived && assigneeReceived && unauthorizedRecipients === 0,
  };

  connected.forEach((r) => r.socket.disconnect());
  return report;
}

async function functionalSecurityTests() {
  const owner = allUsers[0], member = allUsers[1], foreign = allUsers[10];
  const out = [];
  const add = (name, passed, details = {}) => out.push({ name, passed: Boolean(passed), ...details });

  const missingAuth = await requestJson("/api/auth/me");
  add("REST rejects missing authentication", missingAuth.status === 401, { status: missingAuth.status });
  const invalidAuth = await requestJson("/api/auth/me", { token: "invalid.jwt.token" });
  add("REST rejects malformed JWT", invalidAuth.status === 401, { status: invalidAuth.status });
  const noCookieSocket = await connectInvalid(null);
  add("Socket.IO rejects missing cookie", noCookieSocket.rejected, noCookieSocket);
  const invalidSocket = await connectInvalid("invalid.jwt.token");
  add("Socket.IO rejects malformed JWT", invalidSocket.rejected, invalidSocket);

  const anonTask = await requestJson("/api/tasks", { method: "POST", body: { title: "anon", listId: owner.listId } });
  add("Task API rejects anonymous writes", anonTask.status === 401, { status: anonTask.status });
  const invalidBody = await requestJson("/api/tasks", {
    user: owner, method: "POST", body: { title: "", listId: "not-a-uuid" },
  });
  add("Zod rejects invalid task input", invalidBody.status === 400, { status: invalidBody.status });

  const foreignRead = await requestJson("/api/boards/" + foreign.boardId, { user: owner });
  add("REST prevents cross-board read", foreignRead.status === 404, { status: foreignRead.status });
  const foreignWrite = await requestJson("/api/tasks", {
    user: owner, method: "POST", body: { title: "cross-board", listId: foreign.listId },
  });
  add("REST prevents task creation in foreign board", foreignWrite.status === 404, { status: foreignWrite.status });

  const memberDelete = await requestJson("/api/boards/" + member.boardId, { user: member, method: "DELETE" });
  add("Non-owner cannot delete board", memberDelete.status === 403, { status: memberDelete.status });
  const memberList = await requestJson("/api/lists", {
    user: member, method: "POST", body: { title: "member-list", boardId: member.boardId },
  });
  add("Non-admin receives 403 when creating board list", memberList.status === 403, {
    status: memberList.status,
    note: memberList.status >= 500 ? "Rejected, but server returned 5xx instead of 4xx" : undefined,
  });

  const xss = await requestJson("/api/tasks", {
    user: owner, method: "POST",
    body: { title: "<script>alert(1)</script>", listId: owner.listId },
  });
  add("XSS title payload rejected or safely sanitized", xss.status === 400 ||
    (xss.status === 201 && !String(xss.json?.data?.title || "").includes("<script")),
    { status: xss.status, returnedTitle: xss.json?.data?.title });

  const boards = await requestJson("/api/boards?page=1&limit=10", { user: owner });
  add("Paginated board listing", boards.status === 200, { status: boards.status });
  const tasks = await requestJson("/api/tasks?boardId=" + owner.boardId + "&page=1&limit=10", { user: owner });
  add("Board-scoped task listing", tasks.status === 200, { status: tasks.status });

  const loginStatuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await requestJson("/api/auth/login", {
      method: "POST", body: { email: "missing-" + i + "@example.test", password: "incorrect" },
    });
    loginStatuses.push(r.status);
  }
  add("Auth rate limiter blocks attempt six",
    loginStatuses.slice(0, 5).every((s) => s === 401) && loginStatuses[5] === 429,
    { statuses: loginStatuses });

  return { total: out.length, passedCount: out.filter((x) => x.passed).length,
    passed: out.every((x) => x.passed), results: out };
}

async function reconnectTest() {
  const user = allUsers[0], member = allUsers[1];
  const first = await connectSocket(user);
  if (!first.ok) return { passed: false, reason: "initial connect failed" };
  first.socket.disconnect();
  await sleep(300);

  const second = await connectSocket(user);
  if (!second.ok) return { passed: false, reason: "second connect failed" };
  await sleep(500);
  const title = "RECONNECT-" + Date.now();
  second.starts.set(title, performance.now());

  const write = await requestJson("/api/tasks", {
    user, method: "POST", body: { title, listId: user.listId, assignedUserId: member.userId },
  });
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline && !second.received.has(title)) await sleep(100);
  const received = second.received.has(title);
  second.socket.disconnect();
  return { passed: write.status === 201 && received, taskStatus: write.status, eventAfterReconnect: received };
}

async function consistencyTests() {
  const owner = allUsers[0];
  const writes = [];
  const started = performance.now();
  await mapLimit(Array.from({ length: 50 }, (_, i) => i), 25, async (i) => {
    writes.push(await requestJson("/api/tasks", {
      user: owner, method: "POST",
      body: { title: "POSITION-RACE-" + i, listId: owner.listId },
    }));
  });
  const positions = writes.filter((r) => r.status === 201)
    .map((r) => r.json?.data?.position).filter(Number.isFinite);
  const duplicates = positions.length - new Set(positions).size;
  const race = {
    name: "Concurrent task creation preserves unique list positions",
    passed: writes.length === 50 && writes.every((r) => r.status === 201) && duplicates === 0,
    attempted: 50, succeeded: writes.filter((r) => r.status === 201).length,
    duplicatePositions: duplicates,
    durationMs: Number((performance.now() - started).toFixed(2)),
  };

  const dest = await requestJson("/api/lists", {
    user: owner, method: "POST", body: { title: "Move Destination", boardId: owner.boardId },
  });
  let move = { name: "Cross-list task move", passed: false, status: dest.status };
  if (dest.status === 201) {
    const task = await requestJson("/api/tasks", {
      user: owner, method: "POST", body: { title: "MOVE-CHECK", listId: owner.listId },
    });
    if (task.status === 201) {
      const moved = await requestJson("/api/tasks/" + task.json.data.id + "/move", {
        user: owner, method: "PATCH",
        body: { sourceListId: owner.listId, destinationListId: dest.json.data.id,
          sourceIndex: 0, destinationIndex: 0 },
      });
      move = {
        name: "Cross-list task move",
        passed: moved.status === 200 && moved.json?.data?.listId === dest.json.data.id,
        status: moved.status,
      };
    }
  }
  const tests = [race, move];
  return { total: tests.length, passedCount: tests.filter((t) => t.passed).length,
    passed: tests.every((t) => t.passed), results: tests };
}

async function main() {
  if (allUsers.length < Math.max(...LEVELS)) throw new Error("Insufficient synthetic fixtures");
  console.log("=== FUNCTIONAL / SECURITY ===");
  const functional = await functionalSecurityTests();
  console.log(JSON.stringify(functional, null, 2));
  console.log("=== HTTP BURST TESTS ===");
  const httpBurst = await httpBurstTests();
  console.log(JSON.stringify(httpBurst, null, 2));
  console.log("=== RECONNECT ===");
  const reconnect = await reconnectTest();
  console.log(JSON.stringify(reconnect, null, 2));
  console.log("=== DATA CONSISTENCY ===");
  const consistency = await consistencyTests();
  console.log(JSON.stringify(consistency, null, 2));
  console.log("=== AUTHENTICATED SOCKET STRESS ===");

  const loadResults = [];
  for (const level of LEVELS) {
    const r = await runLoadLevel(level);
    loadResults.push(r);
    console.log(JSON.stringify(r, null, 2));
    if (!r.passed) break;
  }
  console.log("=== DENSE SINGLE-BOARD TEST ===");
  const denseBoard = await denseBoardTest();
  console.log(JSON.stringify(denseBoard, null, 2));
  const passed = loadResults.filter((r) => r.passed);
  const max = passed.length ? Math.max(...passed.map((r) => r.level)) : 0;
  const summary = {
    benchmark: "Lumora comprehensive functional, security, consistency and Socket.IO stress",
    syntheticUsers: allUsers.length,
    syntheticBoards: fixture.boardCount,
    requestedLevels: LEVELS,
    maxConcurrentAuthenticatedSocketsPassed: max,
    boardsAtMaximum: max / 10,
    allLoadLevelsPassed: loadResults.length === LEVELS.length && loadResults.every((r) => r.passed),
    functional, reconnect, consistency, httpBurst, denseBoard, loadResults,
    overallPass: functional.passed && reconnect.passed && consistency.passed && httpBurst.passed &&
      denseBoard.passed && loadResults.length === LEVELS.length && loadResults.every((r) => r.passed),
  };
  console.log("LUMORA_COMPREHENSIVE_SUMMARY=" + JSON.stringify(summary));
  fs.writeFileSync("/tmp/lumora-comprehensive-summary.json", JSON.stringify(summary, null, 2));
  if (!summary.overallPass) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
