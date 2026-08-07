import { PrismaClient } from "@prisma/client";

const TOTAL = Number(process.env.SEED_WIDGETS || 512);
const prisma = new PrismaClient();

await prisma.widget.createMany({
  data: Array.from({ length: TOTAL }, (_, i) => ({ id: i + 1, label: `label-${i % 8}`, counter: 0 })),
  skipDuplicates: true,
});
await prisma.$executeRawUnsafe(
  `SELECT setval(pg_get_serial_sequence('"Widget"', 'id'), (SELECT max(id) FROM "Widget"))`
);
await prisma.ledger.createMany({
  data: Array.from({ length: TOTAL * 4 }, (_, i) => ({
    widgetId: (i % TOTAL) + 1,
    delta: (i % 41) - 20,
    note: ["alpha", "beta", "gamma", "delta"][i % 4],
  })),
});

console.log(JSON.stringify({ widgets: await prisma.widget.count(), ledgers: await prisma.ledger.count() }));
await prisma.$disconnect();
