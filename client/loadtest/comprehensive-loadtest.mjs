import { io } from "socket.io-client";
import fs from "node:fs";
import { performance } from "node:perf_hooks";

const BASE = process.env.BASE_URL || "http://127.0.0.1:5000";
const FIXTURE = process.env.LOADTEST_FIXTURE || "/tmp/lumora-loadtest-fixture.json";
const LOAD_LEVELS = (process.env.LOAD_LEVELS || "100,250,500,1000,1500,2000")
  .split(",").map((value) => Number(value.trim())).filter((value) => value > 0);
const DENSE_LEVELS = (process.env.DENSE_LEVELS || "100,500,1000,1500,2000")
  .split(",").map((value) => Number(value.trim())).filter((value) => value > 0);
const SOAK_CLIENTS = Number(process.env.SOAK_CLIENTS || 500);
const SOAK_SECONDS = Number(process.env.SOAK_SECONDS || 45);
const CONNECT_PARALLELISM = Number(process.env.CONNECT_PARALLELISM || 250);
const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const users = fixture.users;
const USERS_PER_BOARD = Number(fixture.usersPerBoard || 10);
if (!Number.isInteger(USERS_PER_BOARD) || USERS_PER_BOARD < 2) {
  throw new Error("Fixture usersPerBoard must be an integer >= 2");
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function emitAck(socket, event, payload, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: "ack-timeout" }), timeoutMs);
    socket.emit(event, payload, (result) => {
      clearTimeout(timer);
      resolve(result && typeof result === "object" ? result : { ok: false, error: "invalid-ack" });
    });
  });
}
const pct = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)].toFixed(2));
};
const cookie = (token) => "token=" + token;

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await fn(items[index], index);
    }
  }));
}

async function requestJson(path, { user, token, method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const authToken = token || user?.token;
  if (authToken) headers.Cookie = cookie(authToken);
  const response = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch {}
  return { status: response.status, json, raw };
}

async function connectSocket(user, boardId = user.boardId) {
  const started = performance.now();
  const socket = io(BASE, {
    transports: ["websocket"],
    reconnection: false,
    timeout: 15000,
    extraHeaders: { Cookie: cookie(user.token) },
  });
  const received = new Set();
  const eventTimes = [];
  const starts = new Map();
  const disconnects = [];
  let intentionalClose = false;

  socket.on("task_created", (task) => {
    if (!task?.title) return;
    received.add(task.title);
    if (starts.has(task.title)) eventTimes.push(performance.now() - starts.get(task.title));
  });
  socket.on("disconnect", (reason) => {
    if (!intentionalClose) disconnects.push(reason);
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      resolve({ ok: false, error: "connect-timeout" });
    }, 16000);
    socket.once("connect", async () => {
      clearTimeout(timer);
      const connectMs = performance.now() - started;
      if (!boardId) {
        resolve({ ok: true, connectMs, joined: false });
        return;
      }

      const join = await emitAck(socket, "join_board", { boardId }, 7000);
      if (!join?.ok) {
        socket.disconnect();
        resolve({ ok: false, error: "join-rejected:" + (join?.error || "unknown") });
        return;
      }
      resolve({ ok: true, connectMs, joined: true });
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve({ ok: false, error: error.message });
    });
  });

  return {
    ...outcome, socket, user, received, eventTimes, starts, disconnects,
    close() {
      intentionalClose = true;
      socket.disconnect();
    },
  };
}

async function connectInvalid(token) {
  const socket = io(BASE, {
    transports: ["websocket"],
    reconnection: false,
    timeout: 5000,
    extraHeaders: token ? { Cookie: cookie(token) } : {},
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      resolve({ rejected: false, reason: "timeout" });
    }, 6000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.disconnect();
      resolve({ rejected: false, reason: "unexpected-connect" });
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      socket.disconnect();
      resolve({ rejected: true, reason: error.message });
    });
  });
}

async function connectMany(testUsers, boardIdSelector, parallelism = CONNECT_PARALLELISM) {
  // Preserve input order: user index is also the fixture's board/member index.
  const ordered = new Array(testUsers.length);
  const failures = [];
  const started = performance.now();

  await mapLimit(testUsers.map((user, index) => ({ user, index })), parallelism, async ({ user, index }) => {
    const result = await connectSocket(user, boardIdSelector(user));
    ordered[index] = result.ok ? result : null;
    if (!result.ok) failures.push({ userId: user.userId, error: result.error });
  });

  const connected = ordered.filter(Boolean);
  return {
    connected,
    failures,
    durationMs: performance.now() - started,
    p95Ms: pct(connected.map((item) => item.connectMs), 95),
  };
}

async function functionalSecurityTests() {
  const owner = users[0];
  const member = users[1];
  const foreign = users[USERS_PER_BOARD];
  const tests = [];
  const record = (name, passed, details = {}) => tests.push({ name, passed: Boolean(passed), ...details });

  const noAuth = await requestJson("/api/auth/me");
  record("REST rejects missing authentication", noAuth.status === 401, { status: noAuth.status });

  const invalidJwt = await requestJson("/api/auth/me", { token: "invalid.jwt.token" });
  record("REST rejects malformed JWT", invalidJwt.status === 401, { status: invalidJwt.status });

  const missingSocketCookie = await connectInvalid(null);
  record("Socket.IO rejects missing cookie", missingSocketCookie.rejected, missingSocketCookie);

  const invalidSocketJwt = await connectInvalid("invalid.jwt.token");
  record("Socket.IO rejects malformed JWT", invalidSocketJwt.rejected, invalidSocketJwt);

  const anonymousWrite = await requestJson("/api/tasks", {
    method: "POST", body: { title: "unauthenticated", listId: owner.listId },
  });
  record("REST rejects unauthenticated task creation", anonymousWrite.status === 401, { status: anonymousWrite.status });

  const badPayload = await requestJson("/api/tasks", {
    user: owner, method: "POST", body: { title: "", listId: "not-a-uuid" },
  });
  record("Zod rejects malformed task payload", badPayload.status === 400, { status: badPayload.status });

  const foreignBoardRead = await requestJson("/api/boards/" + foreign.boardId, { user: owner });
  record("REST prevents cross-board read", foreignBoardRead.status === 404, { status: foreignBoardRead.status });

  const foreignBoardWrite = await requestJson("/api/tasks", {
    user: owner, method: "POST",
    body: { title: "cross-board-write", listId: foreign.listId },
  });
  record("REST prevents task creation in a non-member board", foreignBoardWrite.status === 404, { status: foreignBoardWrite.status });

  const memberDelete = await requestJson("/api/boards/" + member.boardId, {
    user: member, method: "DELETE",
  });
  record("Non-owner cannot delete a board", memberDelete.status === 403, { status: memberDelete.status });

  const memberList = await requestJson("/api/lists", {
    user: member, method: "POST",
    body: { title: "member-must-not-create-list", boardId: member.boardId },
  });
  record("Non-admin list creation returns 403", memberList.status === 403, {
    status: memberList.status,
  });

  const xss = await requestJson("/api/tasks", {
    user: owner, method: "POST",
    body: { title: "<script>alert(1)</script>", listId: owner.listId },
  });
  const xssTitle = String(xss.json?.data?.title || "");
  record("XSS task title is rejected or sanitized", xss.status === 400 ||
    (xss.status === 201 && !xssTitle.toLowerCase().includes("<script")),
    { status: xss.status, returnedTitle: xssTitle });

  const boardPage = await requestJson("/api/boards?page=1&limit=10", { user: owner });
  record("Paginated board listing", boardPage.status === 200, { status: boardPage.status });

  const taskPage = await requestJson("/api/tasks?boardId=" + owner.boardId + "&page=1&limit=10", { user: owner });
  record("Board-scoped task listing", taskPage.status === 200, { status: taskPage.status });

  const dashboard = await requestJson("/api/dashboard/stats", { user: owner });
  record("Dashboard statistics endpoint", dashboard.status === 200, { status: dashboard.status });

  const loginStatuses = [];
  for (let index = 0; index < 6; index++) {
    const response = await requestJson("/api/auth/login", {
      method: "POST",
      body: { email: "missing-" + index + "@example.test", password: "incorrect-password" },
    });
    loginStatuses.push(response.status);
  }
  record("Authentication rate limiter blocks the sixth attempt",
    loginStatuses.slice(0, 5).every((status) => status === 401) && loginStatuses[5] === 429,
    { statuses: loginStatuses });

  return {
    total: tests.length,
    passedCount: tests.filter((test) => test.passed).length,
    passed: tests.every((test) => test.passed),
    results: tests,
  };
}

async function socketRoomIsolationTest() {
  const boardUsers = users.slice(0, USERS_PER_BOARD);
  const joined = await connectMany(boardUsers, (user) => user.boardId, USERS_PER_BOARD);
  if (joined.connected.length !== USERS_PER_BOARD) {
    joined.connected.forEach((item) => item.close());
    return { passed: false, connected: joined.connected.length, failures: joined.failures };
  }

  // Joining is async; wait for the membership lookup before testing event fan-out.
  await delay(1000);
  const admin = boardUsers[0];
  const assignee = boardUsers[1];
  const title = "ISOLATION-" + Date.now();
  const adminSocket = joined.connected.find((item) => item.user.userId === admin.userId);
  const assigneeSocket = joined.connected.find((item) => item.user.userId === assignee.userId);
  adminSocket.starts.set(title, performance.now());
  assigneeSocket.starts.set(title, performance.now());

  const write = await requestJson("/api/tasks", {
    user: admin, method: "POST",
    body: { title, listId: admin.listId, assignedUserId: assignee.userId },
  });
  await delay(1000);

  const allowed = Number(adminSocket.received.has(title)) + Number(assigneeSocket.received.has(title));
  const unexpected = joined.connected.filter((item) =>
    item.user.userId !== admin.userId &&
    item.user.userId !== assignee.userId &&
    item.received.has(title)
  );

  // A non-member attempts to join another board. Require an explicit denial ACK.
  const outsiderSocket = joined.connected[0];
  const foreignBoard = users[USERS_PER_BOARD];
  const joinDenied = await emitAck(outsiderSocket.socket, "join_board", { boardId: foreignBoard.boardId });
  const foreignTitle = "FOREIGN-BOARD-" + Date.now();
  const foreignAdmin = users[USERS_PER_BOARD];
  const foreignAssigned = users[USERS_PER_BOARD + 1];
  const foreignWrite = await requestJson("/api/tasks", {
    user: foreignAdmin, method: "POST",
    body: { title: foreignTitle, listId: foreignAdmin.listId, assignedUserId: foreignAssigned.userId },
  });
  await delay(500);

  const leakedAcrossBoard = outsiderSocket.received.has(foreignTitle);
  joined.connected.forEach((item) => item.close());

  return {
    passed: write.status === 201 && allowed === 2 && unexpected.length === 0 &&
      foreignWrite.status === 201 && joinDenied?.ok === false && !leakedAcrossBoard,
    taskWriteStatus: write.status,
    expectedAuthorizedRecipients: 2,
    receivedAuthorizedRecipients: allowed,
    unauthorizedSameBoardRecipients: unexpected.length,
    crossBoardJoinDenied: joinDenied?.ok === false,
    crossBoardJoinError: joinDenied?.error || null,
    foreignBoardProbeWriteStatus: foreignWrite.status,
    leakedAcrossBoard,
  };
}

async function reconnectTest() {
  const user = users[0];
  const assignee = users[1];
  const first = await connectSocket(user);
  if (!first.ok) return { passed: false, reason: "initial connection failed" };
  first.close();
  await delay(300);

  const second = await connectSocket(user);
  if (!second.ok) return { passed: false, reason: "reconnection failed" };
  await delay(800);

  const title = "RECONNECT-" + Date.now();
  second.starts.set(title, performance.now());
  const write = await requestJson("/api/tasks", {
    user, method: "POST",
    body: { title, listId: user.listId, assignedUserId: assignee.userId },
  });

  const deadline = performance.now() + 5000;
  while (performance.now() < deadline && !second.received.has(title)) await delay(100);
  const eventReceived = second.received.has(title);
  second.close();

  return {
    passed: write.status === 201 && eventReceived,
    taskWriteStatus: write.status,
    eventReceivedAfterReconnect: eventReceived,
  };
}

async function leaveBoardTest() {
  const admin = users[0];
  const assignee = users[1];
  const socket = await connectSocket(admin);
  if (!socket.ok) return { passed: false, reason: "socket connection failed" };
  await delay(700);

  // The current frontend emits leave_board, so a correct server should remove this socket.
  const leaveAck = await emitAck(socket.socket, "leave_board", { boardId: admin.boardId });
  await delay(150);

  const title = "LEAVE-BOARD-" + Date.now();
  socket.starts.set(title, performance.now());
  const write = await requestJson("/api/tasks", {
    user: admin, method: "POST",
    body: { title, listId: admin.listId, assignedUserId: assignee.userId },
  });
  await delay(700);

  const receivedAfterLeave = socket.received.has(title);
  socket.close();

  return {
    passed: write.status === 201 && leaveAck?.ok === true && !receivedAfterLeave,
    taskWriteStatus: write.status,
    leaveAcknowledged: leaveAck?.ok === true,
    receivedEventAfterLeave: receivedAfterLeave,
    note: receivedAfterLeave
      ? "Potential stale room membership: server appears not to process leave_board."
      : "Socket stopped receiving room events after leave_board.",
  };
}

async function consistencyTests() {
  const owner = users[0];
  const taskWrites = [];
  const started = performance.now();
  await mapLimit(Array.from({ length: 50 }, (_, index) => index), 25, async (index) => {
    const result = await requestJson("/api/tasks", {
      user: owner, method: "POST",
      body: { title: "POSITION-RACE-" + index, listId: owner.listId },
    });
    taskWrites.push(result);
  });

  const positions = taskWrites.filter((result) => result.status === 201)
    .map((result) => result.json?.data?.position)
    .filter((position) => Number.isFinite(position));
  const duplicates = positions.length - new Set(positions).size;

  const positionTest = {
    name: "50 concurrent task creates preserve unique positions",
    passed: taskWrites.length === 50 &&
      taskWrites.every((result) => result.status === 201) &&
      positions.length === 50 && duplicates === 0,
    attempted: 50,
    successful: taskWrites.filter((result) => result.status === 201).length,
    duplicatePositions: duplicates,
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };

  const destination = await requestJson("/api/lists", {
    user: owner, method: "POST",
    body: { title: "Move Destination", boardId: owner.boardId },
  });
  let moveTest = { name: "Cross-list task move preserves destination", passed: false, status: destination.status };
  if (destination.status === 201) {
    const task = await requestJson("/api/tasks", {
      user: owner, method: "POST",
      body: { title: "MOVE-CHECK", listId: owner.listId },
    });
    if (task.status === 201) {
      const moved = await requestJson("/api/tasks/" + task.json.data.id + "/move", {
        user: owner, method: "PATCH",
        body: {
          sourceListId: owner.listId,
          destinationListId: destination.json.data.id,
          sourceIndex: 0,
          destinationIndex: 0,
        },
      });
      moveTest = {
        name: "Cross-list task move preserves destination",
        passed: moved.status === 200 && moved.json?.data?.listId === destination.json.data.id,
        status: moved.status,
      };
    }
  }

  const results = [positionTest, moveTest];
  return {
    total: results.length,
    passedCount: results.filter((result) => result.passed).length,
    passed: results.every((result) => result.passed),
    results,
  };
}

async function httpBurstTests() {
  const user = users[0];
  const count = Number(process.env.HTTP_BURST_REQUESTS || 500);
  const concurrency = Number(process.env.HTTP_BURST_CONCURRENCY || 50);
  const paths = [
    "/health",
    "/api/boards?page=1&limit=10",
    "/api/tasks?boardId=" + user.boardId + "&page=1&limit=10",
    "/api/dashboard/stats",
  ];
  const results = [];

  for (const path of paths) {
    const latencies = [];
    const failures = [];
    const started = performance.now();

    await mapLimit(Array.from({ length: count }, (_, index) => index), concurrency, async () => {
      const requestStart = performance.now();
      try {
        const result = await requestJson(path, { user });
        latencies.push(performance.now() - requestStart);
        if (result.status < 200 || result.status >= 300) {
          failures.push({ status: result.status, body: result.raw.slice(0, 250) });
        }
      } catch (error) {
        failures.push({ error: String(error) });
      }
    });

    const durationSeconds = (performance.now() - started) / 1000;
    results.push({
      path,
      totalRequests: count,
      concurrency,
      successes: count - failures.length,
      failures: failures.length,
      p50Ms: pct(latencies, 50),
      p95Ms: pct(latencies, 95),
      p99Ms: pct(latencies, 99),
      throughputRps: Number(((count - failures.length) / durationSeconds).toFixed(2)),
      durationSeconds: Number(durationSeconds.toFixed(2)),
      sampleFailures: failures.slice(0, 3),
    });
  }

  return {
    totalRequests: results.reduce((sum, result) => sum + result.totalRequests, 0),
    passed: results.every((result) => result.failures === 0),
    results,
  };
}

async function runDistributedSocketLevel(level) {
  if (level % USERS_PER_BOARD !== 0) throw new Error("LOAD_LEVEL must be divisible by users per board");
  const selected = users.slice(0, level);
  const connection = await connectMany(selected, (user) => user.boardId);
  if (connection.connected.length !== level) {
    connection.connected.forEach((item) => item.close());
    return {
      level,
      boards: level / USERS_PER_BOARD,
      connected: connection.connected.length,
      connectionFailures: connection.failures.slice(0, 10),
      passed: false,
      reason: "Not all authenticated socket connections succeeded.",
    };
  }

  // join_board has no ACK; give all membership lookups time to complete.
  await delay(6000);
  const groups = [];
  for (let index = 0; index < level; index += USERS_PER_BOARD) groups.push(selected.slice(index, index + USERS_PER_BOARD));

  // The first board's admin deliberately attempts to join the second board.
  if (groups.length > 1) {
    const crossBoardJoin = await emitAck(connection.connected[0].socket, "join_board", { boardId: groups[1][0].boardId });
    if (crossBoardJoin?.ok !== false) {
      connection.connected.forEach((item) => item.close());
      return { level, boards: groups.length, passed: false, reason: "Cross-board join was not explicitly denied." };
    }
  }

  const probes = groups.map((group, boardIndex) => {
    const title = "DIST-" + level + "-" + boardIndex + "-" + Date.now();
    const adminSocket = connection.connected[boardIndex * USERS_PER_BOARD];
    const memberSocket = connection.connected[boardIndex * USERS_PER_BOARD + 1];
    adminSocket.starts.set(title, performance.now());
    memberSocket.starts.set(title, performance.now());
    return { group, boardIndex, title, admin: group[0], member: group[1] };
  });

  const writeLatencies = [];
  const writeFailures = [];
  const writeStarted = performance.now();
  await mapLimit(probes, 40, async (probe) => {
    const requestStart = performance.now();
    const response = await requestJson("/api/tasks", {
      user: probe.admin, method: "POST",
      body: { title: probe.title, listId: probe.admin.listId, assignedUserId: probe.member.userId },
    });
    writeLatencies.push(performance.now() - requestStart);
    if (response.status !== 201) {
      writeFailures.push({ status: response.status, boardIndex: probe.boardIndex, body: response.raw.slice(0, 250) });
    }
  });
  const writeDuration = (performance.now() - writeStarted) / 1000;

  const expectedEvents = probes.length * 2;
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    const received = connection.connected.reduce((sum, item) => sum + item.received.size, 0);
    if (received >= expectedEvents) break;
    await delay(100);
  }

  const missing = [];
  const leaks = [];
  for (const probe of probes) {
    const adminIndex = probe.boardIndex * USERS_PER_BOARD;
    const memberIndex = adminIndex + 1;
    const adminSocket = connection.connected[adminIndex];
    const memberSocket = connection.connected[memberIndex];

    if (!adminSocket.received.has(probe.title)) missing.push({ recipient: "admin", board: probe.boardIndex });
    if (!memberSocket.received.has(probe.title)) missing.push({ recipient: "assigned-member", board: probe.boardIndex });

    for (let offset = 2; offset < USERS_PER_BOARD; offset++) {
      if (connection.connected[adminIndex + offset].received.has(probe.title)) {
        leaks.push({ board: probe.boardIndex, memberOffset: offset });
      }
    }
    if (probe.boardIndex === 1 && connection.connected[0].received.has(probe.title)) {
      leaks.push({ board: 1, reason: "unauthorized cross-board join" });
    }
  }

  const eventLatencies = connection.connected.flatMap((item) => item.eventTimes);
  const result = {
    concurrentAuthenticatedSockets: connection.connected.length,
    boards: groups.length,
    usersPerBoard: USERS_PER_BOARD,
    connectionP95Ms: connection.p95Ms,
    connectionRatePerSecond: Number((level / (connection.durationMs / 1000)).toFixed(2)),
    boardTaskWrites: probes.length,
    successfulTaskWrites: probes.length - writeFailures.length,
    taskWriteP95Ms: pct(writeLatencies, 95),
    taskWriteThroughputRps: Number(((probes.length - writeFailures.length) / writeDuration).toFixed(2)),
    expectedAuthorizedEvents: expectedEvents,
    receivedAuthorizedEvents: expectedEvents - missing.length,
    authorizedEventDeliveryPct: Number(((expectedEvents - missing.length) / expectedEvents * 100).toFixed(2)),
    requestToEventP95Ms: pct(eventLatencies, 95),
    missingAuthorizedEvents: missing.length,
    unauthorizedEventLeaks: leaks.length,
    connectionFailures: connection.failures.length,
    apiFailures: writeFailures,
    passed: missing.length === 0 && leaks.length === 0 &&
      connection.failures.length === 0 && writeFailures.length === 0,
  };

  connection.connected.forEach((item) => item.close());
  await delay(500);
  return result;
}

async function runDenseBoardLevel(level) {
  const selected = users.slice(0, level);
  const connection = await connectMany(selected, (user) => user.denseBoardId);
  if (connection.connected.length !== level) {
    connection.connected.forEach((item) => item.close());
    return {
      usersOnOneBoard: level,
      connected: connection.connected.length,
      connectionFailures: connection.failures.slice(0, 10),
      passed: false,
    };
  }

  // Wait longer here: the server performs an individual membership lookup for each join.
  await delay(8000);
  const admin = selected[0];
  const assignee = selected[1];
  const title = "DENSE-" + level + "-" + Date.now();
  connection.connected[0].starts.set(title, performance.now());
  connection.connected[1].starts.set(title, performance.now());

  const write = await requestJson("/api/tasks", {
    user: admin, method: "POST",
    body: { title, listId: admin.denseListId, assignedUserId: assignee.userId },
  });

  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    if (connection.connected[0].received.has(title) &&
        connection.connected[1].received.has(title)) break;
    await delay(100);
  }

  const adminReceived = connection.connected[0].received.has(title);
  const assigneeReceived = connection.connected[1].received.has(title);
  let unauthorizedRecipients = 0;
  for (let index = 2; index < connection.connected.length; index++) {
    if (connection.connected[index].received.has(title)) unauthorizedRecipients++;
  }
  const report = {
    usersConnectedToOneBoard: connection.connected.length,
    connectionP95Ms: connection.p95Ms,
    taskWriteStatus: write.status,
    expectedAuthorizedRecipients: 2,
    receivedAuthorizedRecipients: Number(adminReceived) + Number(assigneeReceived),
    unauthorizedRecipients: unauthorizedRecipients,
    eventDeliveryP95Ms: pct(connection.connected.flatMap((item) => item.eventTimes), 95),
    connectionFailures: connection.failures.length,
    passed: write.status === 201 && adminReceived && assigneeReceived &&
      unauthorizedRecipients === 0 && connection.failures.length === 0,
  };
  connection.connected.forEach((item) => item.close());
  await delay(500);
  return report;
}

async function soakTest() {
  const selected = users.slice(0, SOAK_CLIENTS);
  const connection = await connectMany(selected, (user) => user.denseBoardId);
  if (connection.connected.length !== SOAK_CLIENTS) {
    connection.connected.forEach((item) => item.close());
    return {
      passed: false,
      requestedClients: SOAK_CLIENTS,
      connectedClients: connection.connected.length,
      failures: connection.failures.slice(0, 10),
    };
  }

  await delay(6000);
  const admin = selected[0];
  const assignee = selected[1];
  const pulseResults = [];
  const started = performance.now();
  const pulseCount = Math.max(2, Math.floor(SOAK_SECONDS / 10));

  for (let pulse = 0; pulse < pulseCount; pulse++) {
    const title = "SOAK-" + SOAK_CLIENTS + "-" + pulse + "-" + Date.now();
    connection.connected[0].starts.set(title, performance.now());
    connection.connected[1].starts.set(title, performance.now());
    const response = await requestJson("/api/tasks", {
      user: admin, method: "POST",
      body: { title, listId: admin.denseListId, assignedUserId: assignee.userId },
    });
    await delay(1000);
    pulseResults.push({
      status: response.status,
      adminReceived: connection.connected[0].received.has(title),
      assigneeReceived: connection.connected[1].received.has(title),
    });
    if (pulse < pulseCount - 1) await delay(9000);
  }

  const elapsedSeconds = (performance.now() - started) / 1000;
  await delay(Math.max(0, SOAK_SECONDS * 1000 - (performance.now() - started)));
  const unexpectedDisconnects = connection.connected.reduce((sum, item) => sum + item.disconnects.length, 0);

  const report = {
    clientsHeldOpen: connection.connected.length,
    boardCount: 1,
    requestedSoakSeconds: SOAK_SECONDS,
    actualSoakSeconds: Number(((performance.now() - started) / 1000).toFixed(2)),
    unexpectedDisconnects,
    eventPulses: pulseResults.length,
    successfulPulses: pulseResults.filter((pulse) => pulse.status === 201 && pulse.adminReceived && pulse.assigneeReceived).length,
    pulseResults,
    connectionFailures: connection.failures.length,
    passed: unexpectedDisconnects === 0 && connection.failures.length === 0 &&
      pulseResults.every((pulse) => pulse.status === 201 && pulse.adminReceived && pulse.assigneeReceived),
  };

  connection.connected.forEach((item) => item.close());
  return report;
}

async function main() {
  const maxNeeded = Math.max(...LOAD_LEVELS, ...DENSE_LEVELS, SOAK_CLIENTS, 2);
  if (users.length < maxNeeded) throw new Error("Fixture does not contain enough synthetic users: need " + maxNeeded);

  const report = {
    benchmark: "Lumora comprehensive isolated test suite",
    syntheticUsersSeeded: users.length,
    separateBoardsSeeded: fixture.boardCount,
    usersPerBoard: USERS_PER_BOARD,
    denseBoardMembersSeeded: fixture.denseBoardMembers,
    startedAt: new Date().toISOString(),
  };

  console.log("=== FUNCTIONAL / AUTHORIZATION / VALIDATION ===");
  report.functionalSecurity = await functionalSecurityTests();
  console.log(JSON.stringify(report.functionalSecurity, null, 2));

  console.log("=== SOCKET ROOM ISOLATION ===");
  report.socketIsolation = await socketRoomIsolationTest();
  console.log(JSON.stringify(report.socketIsolation, null, 2));

  console.log("=== RECONNECT ===");
  report.reconnect = await reconnectTest();
  console.log(JSON.stringify(report.reconnect, null, 2));

  console.log("=== LEAVE BOARD ===");
  report.leaveBoard = await leaveBoardTest();
  console.log(JSON.stringify(report.leaveBoard, null, 2));

  console.log("=== DATABASE CONSISTENCY ===");
  report.consistency = await consistencyTests();
  console.log(JSON.stringify(report.consistency, null, 2));

  console.log("=== HTTP BURST / READ API LOAD ===");
  report.httpBurst = await httpBurstTests();
  console.log(JSON.stringify(report.httpBurst, null, 2));

  console.log("=== DISTRIBUTED BOARD SOCKET STRESS ===");
  report.distributedLoad = [];
  for (const level of LOAD_LEVELS) {
    const result = await runDistributedSocketLevel(level);
    report.distributedLoad.push({ level, ...result });
    console.log(JSON.stringify({ level, ...result }, null, 2));
    if (!result.passed) break;
  }

  console.log("=== DENSE SINGLE-BOARD SOCKET STRESS ===");
  report.denseBoardLoad = [];
  for (const level of DENSE_LEVELS) {
    const result = await runDenseBoardLevel(level);
    report.denseBoardLoad.push({ level, ...result });
    console.log(JSON.stringify({ level, ...result }, null, 2));
    if (!result.passed) break;
  }

  console.log("=== LONG-LIVED SOCKET SOAK ===");
  report.soak = await soakTest();
  console.log(JSON.stringify(report.soak, null, 2));

  report.finishedAt = new Date().toISOString();
  const passedDistributed = report.distributedLoad.filter((item) => item.passed);
  const passedDense = report.denseBoardLoad.filter((item) => item.passed);
  report.maxDistributedClientsPassed = passedDistributed.length
    ? Math.max(...passedDistributed.map((item) => item.level)) : 0;
  report.boardsAtMaxDistributed = report.maxDistributedClientsPassed / USERS_PER_BOARD;
  report.maxSingleBoardMembersPassed = passedDense.length
    ? Math.max(...passedDense.map((item) => item.level)) : 0;
  report.overallPass =
    report.functionalSecurity.passed &&
    report.socketIsolation.passed &&
    report.reconnect.passed &&
    report.leaveBoard.passed &&
    report.consistency.passed &&
    report.httpBurst.passed &&
    report.soak.passed &&
    report.distributedLoad.length === LOAD_LEVELS.length &&
    report.distributedLoad.every((item) => item.passed) &&
    report.denseBoardLoad.length === DENSE_LEVELS.length &&
    report.denseBoardLoad.every((item) => item.passed);

  fs.writeFileSync("/tmp/lumora-comprehensive-summary.json", JSON.stringify(report, null, 2));
  console.log("LUMORA_COMPREHENSIVE_SUMMARY=" + JSON.stringify(report));
  if (!report.overallPass) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
