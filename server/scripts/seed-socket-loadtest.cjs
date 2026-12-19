const fs = require("node:fs");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");

const prisma = new PrismaClient();
const COUNT = Number(process.env.LOADTEST_USERS || 2000);
const BOARD_COUNT = Number(process.env.LOADTEST_BOARD_COUNT || 100);
if (!Number.isInteger(COUNT) || COUNT < 20) throw new Error("LOADTEST_USERS must be an integer >= 20");
if (!Number.isInteger(BOARD_COUNT) || BOARD_COUNT < 1 || COUNT % BOARD_COUNT !== 0) {
  throw new Error("LOADTEST_BOARD_COUNT must be a positive divisor of LOADTEST_USERS");
}
const PER_BOARD = COUNT / BOARD_COUNT;
const prefix = "lumora-load-" + Date.now() + "-";
const secret = process.env.JWT_SECRET;
const fixturePath = process.env.LOADTEST_FIXTURE || "/tmp/lumora-loadtest-fixture.json";

if (!secret) throw new Error("JWT_SECRET is required");
if (PER_BOARD < 2) throw new Error("Each benchmark board needs at least two users");

async function main() {
  const now = new Date();
  const rows = Array.from({ length: COUNT }, (_, i) => ({
    name: "Load User " + String(i + 1).padStart(4, "0"),
    email: prefix + String(i + 1).padStart(4, "0") + "@example.test",
    password: "load-test-only-not-a-real-password",
    updatedAt: now,
  }));

  await prisma.user.createMany({ data: rows });
  const users = await prisma.user.findMany({
    where: { email: { startsWith: prefix } },
    orderBy: { email: "asc" },
    select: { id: true, name: true, email: true },
  });
  if (users.length !== COUNT) throw new Error("Seeded user count mismatch");

  const fixtures = [];
  const boardCount = COUNT / PER_BOARD;
  for (let boardIndex = 0; boardIndex < boardCount; boardIndex++) {
    const group = users.slice(boardIndex * PER_BOARD, (boardIndex + 1) * PER_BOARD);
    const owner = group[0];
    const board = await prisma.board.create({
      data: { title: "Load Test Board " + (boardIndex + 1), ownerId: owner.id },
    });
    await prisma.boardMember.createMany({
      data: group.map((user, index) => ({
        boardId: board.id, userId: user.id, role: index === 0 ? "admin" : "member",
      })),
    });
    const list = await prisma.list.create({
      data: { title: "Load Test Backlog", boardId: board.id, position: 1, creatorId: owner.id },
    });
    group.forEach((user, index) => fixtures.push({
      userId: user.id,
      token: jwt.sign({ userId: user.id }, secret, { expiresIn: "2h" }),
      boardId: board.id,
      listId: list.id,
      role: index === 0 ? "admin" : "member",
      boardIndex,
      memberIndex: index,
    }));
  }

  // Separate dense collaboration board: every synthetic user is a member.
  const denseBoard = await prisma.board.create({
    data: { title: "Load Test Dense Board", ownerId: users[0].id },
  });
  await prisma.boardMember.createMany({
    data: users.map((user, index) => ({
      boardId: denseBoard.id,
      userId: user.id,
      role: index === 0 ? "admin" : "member",
    })),
  });
  const denseList = await prisma.list.create({
    data: {
      title: "Dense Board Backlog",
      boardId: denseBoard.id,
      position: 1,
      creatorId: users[0].id,
    },
  });

  fixtures.forEach((fixture) => {
    fixture.denseBoardId = denseBoard.id;
    fixture.denseListId = denseList.id;
  });

  fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
  fs.writeFileSync(fixturePath, JSON.stringify({
    users: fixtures,
    boardCount,
    usersPerBoard: PER_BOARD,
    denseBoardId: denseBoard.id,
    denseListId: denseList.id,
    denseBoardMembers: users.length,
  }, null, 2), { mode: 0o600 });

  console.log(JSON.stringify({
    seededUsers: fixtures.length,
    regularBoards: boardCount,
    usersPerRegularBoard: PER_BOARD,
    denseBoardMembers: users.length,
    syntheticOnly: true,
    fixturePath,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
});
