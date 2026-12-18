const fs = require("node:fs");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");

const prisma = new PrismaClient();
const COUNT = 100;
const PER_BOARD = 10;
const prefix = "lumora-load-" + Date.now() + "-";
const secret = process.env.JWT_SECRET;
const fixturePath = process.env.LOADTEST_FIXTURE || "/tmp/lumora-loadtest-fixture.json";

if (!secret) throw new Error("JWT_SECRET is required");

async function main() {
  const now = new Date();
  const rows = Array.from({ length: COUNT }, (_, i) => ({
    name: "Load User " + String(i + 1).padStart(3, "0"),
    email: prefix + String(i + 1).padStart(3, "0") + "@example.test",
    password: "load-test-only-not-a-real-password",
    updatedAt: now,
  }));

  await prisma.user.createMany({ data: rows });
  const users = await prisma.user.findMany({
    where: { email: { startsWith: prefix } },
    orderBy: { email: "asc" },
    select: { id: true, name: true, email: true },
  });

  const fixtures = [];
  const boardIds = [];

  for (let offset = 0; offset < users.length; offset += PER_BOARD) {
    const group = users.slice(offset, offset + PER_BOARD);
    const owner = group[0];

    const board = await prisma.board.create({
      data: {
        title: "Load Test Board " + (boardIds.length + 1),
        ownerId: owner.id,
      },
    });
    boardIds.push(board.id);

    await prisma.boardMember.createMany({
      data: group.map((user, index) => ({
        boardId: board.id,
        userId: user.id,
        role: index === 0 ? "admin" : "member",
      })),
    });

    const list = await prisma.list.create({
      data: {
        title: "Load Test Backlog",
        boardId: board.id,
        position: 1,
        creatorId: owner.id,
      },
    });

    for (let index = 0; index < group.length; index++) {
      const user = group[index];
      fixtures.push({
        userId: user.id,
        token: jwt.sign({ userId: user.id }, secret, { expiresIn: "1h" }),
        boardId: board.id,
        listId: list.id,
        role: index === 0 ? "admin" : "member",
      });
    }
  }

  fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
  fs.writeFileSync(
    fixturePath,
    JSON.stringify({ users: fixtures, boardCount: boardIds.length }, null, 2),
    { mode: 0o600 }
  );

  console.log(JSON.stringify({
    seededUsers: fixtures.length,
    seededBoards: boardIds.length,
    usersPerBoard: PER_BOARD,
    fixturePath,
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
