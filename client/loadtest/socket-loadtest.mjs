import { io } from "socket.io-client";
import fs from "node:fs";
import { performance } from "node:perf_hooks";

const baseUrl = process.env.BASE_URL || "http://127.0.0.1:5000";
const fixturePath = process.env.LOADTEST_FIXTURE || "/tmp/lumora-loadtest-fixture.json";
const levels = (process.env.LOAD_LEVELS || "10,25,50,100")
  .split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);

const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const allUsers = fixture.users;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(values, pct) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(2));
}

function connectUser(user, starts, latencySamples) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const receivedTitles = new Set();
    const socket = io(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      timeout: 15000,
      extraHeaders: { Cookie: "token=" + user.token },
    });

    const timeout = setTimeout(() => {
      socket.disconnect();
      resolve({ ok: false, error: "connection timeout", socket: null, user });
    }, 16000);

    socket.on("task_created", (task) => {
      if (!task || !task.title || !starts.has(task.title)) return;
      latencySamples.push(performance.now() - starts.get(task.title));
      receivedTitles.add(task.title);
    });

    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.emit("join_board", { boardId: user.boardId });
      resolve({
        ok: true,
        socket,
        user,
        receivedTitles,
        connectMs: performance.now() - startedAt,
      });
    });

    socket.once("connect_error", (error) => {
      clearTimeout(timeout);
      socket.disconnect();
      resolve({ ok: false, error: error.message, socket: null, user });
    });
  });
}

async function runLevel(level) {
  const users = allUsers.slice(0, level);
  const starts = new Map();
  const eventLatencies = [];
  const phaseStarted = performance.now();

  const connectionResults = await Promise.all(
    users.map((user) => connectUser(user, starts, eventLatencies))
  );
  const connected = connectionResults.filter((item) => item.ok);
  const connectionMs = connected.map((item) => item.connectMs);
  const failedConnections = connectionResults
    .filter((item) => !item.ok)
    .map((item) => item.error);

  if (connected.length !== level) {
    for (const item of connected) item.socket.disconnect();
    return {
      level,
      passed: false,
      connected: connected.length,
      failedConnections,
      reason: "Not all Socket.IO clients connected",
    };
  }

  // join_board performs an asynchronous DB membership lookup and has no ACK event.
  // Authorized event receipt below verifies that the clients actually joined.
  await sleep(1500);

  const requests = await Promise.all(
    connected.map(async (item, index) => {
      const user = item.user;
      const title = "LT-" + level + "-" + user.userId + "-" + index;
      const startedAt = performance.now();
      starts.set(title, startedAt);

      try {
        const response = await fetch(baseUrl + "/api/tasks", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: "token=" + user.token,
          },
          body: JSON.stringify({
            title,
            listId: user.listId,
            assignedUserId: user.userId,
          }),
        });
        const body = await response.text();
        return {
          ok: response.status === 201,
          status: response.status,
          latencyMs: performance.now() - startedAt,
          title,
          boardId: user.boardId,
          userId: user.userId,
          body: response.status === 201 ? undefined : body.slice(0, 500),
        };
      } catch (error) {
        return {
          ok: false,
          status: 0,
          latencyMs: performance.now() - startedAt,
          title,
          boardId: user.boardId,
          userId: user.userId,
          body: String(error),
        };
      }
    })
  );

  const successfulRequests = requests.filter((request) => request.ok);
  const apiLatencies = requests.map((request) => request.latencyMs);

  // Admins should receive all events on their board; members receive only
  // events for tasks they created/are assigned to, matching canViewTask().
  const expectedByUser = new Map();
  for (const item of connected) {
    if (item.user.role === "admin") {
      expectedByUser.set(
        item.user.userId,
        new Set(
          requests
            .filter((request) => request.ok && request.boardId === item.user.boardId)
            .map((request) => request.title)
        )
      );
    } else {
      const own = requests.find(
        (request) => request.ok && request.userId === item.user.userId
      );
      expectedByUser.set(item.user.userId, new Set(own ? [own.title] : []));
    }
  }

  const expectedEvents = [...expectedByUser.values()].reduce(
    (total, titles) => total + titles.size,
    0
  );

  const eventDeadline = performance.now() + 12000;
  let receivedEvents = 0;
  while (performance.now() < eventDeadline) {
    receivedEvents = connected.reduce(
      (total, item) => total + item.receivedTitles.size,
      0
    );
    if (receivedEvents >= expectedEvents) break;
    await sleep(100);
  }

  const missing = [];
  for (const item of connected) {
    const expected = expectedByUser.get(item.user.userId) || new Set();
    for (const title of expected) {
      if (!item.receivedTitles.has(title)) {
        missing.push({ userId: item.user.userId, title });
      }
    }
  }

  const uniqueBoards = new Set(users.map((user) => user.boardId)).size;
  const durationSeconds = (performance.now() - phaseStarted) / 1000;
  const eventDeliveryPct = expectedEvents
    ? Number(((expectedEvents - missing.length) / expectedEvents * 100).toFixed(2))
    : 100;

  const result = {
    level,
    boards: uniqueBoards,
    connectedUsers: connected.length,
    connectionP95Ms: percentile(connectionMs, 95),
    apiRequests: requests.length,
    apiSuccesses: successfulRequests.length,
    apiP95Ms: percentile(apiLatencies, 95),
    endToEndRequestsPerSecond: Number((successfulRequests.length / durationSeconds).toFixed(2)),
    expectedAuthorizedEvents: expectedEvents,
    receivedUniqueEvents: receivedEvents,
    authorizedEventDeliveryPct: eventDeliveryPct,
    requestToEventP95Ms: percentile(eventLatencies, 95),
    missingAuthorizedEvents: missing.length,
    durationSeconds: Number(durationSeconds.toFixed(2)),
    failedConnections,
    apiFailures: requests.filter((request) => !request.ok),
    passed:
      connected.length === level &&
      successfulRequests.length === level &&
      missing.length === 0 &&
      receivedEvents === expectedEvents,
  };

  for (const item of connected) item.socket.disconnect();
  return result;
}

async function main() {
  if (!Array.isArray(allUsers) || allUsers.length < Math.max(...levels)) {
    throw new Error("Fixture does not contain enough seeded users for requested levels");
  }

  const results = [];
  for (const level of levels) {
    const result = await runLevel(level);
    results.push(result);
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) break;
    await sleep(750);
  }

  const passed = results.filter((result) => result.passed);
  const maxPassed = passed.length ? Math.max(...passed.map((result) => result.level)) : 0;
  const maxResult = passed.find((result) => result.level === maxPassed);

  const summary = {
    benchmark: "Lumora authenticated Socket.IO + task-created event fan-out",
    maxConcurrentUsersPassed: maxPassed,
    correspondingBoards: maxResult ? maxResult.boards : 0,
    allRequestedLevelsPassed: results.length === levels.length && results.every((result) => result.passed),
    results,
  };
  console.log("LUMORA_LOADTEST_SUMMARY=" + JSON.stringify(summary));

  if (!summary.allRequestedLevelsPassed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
