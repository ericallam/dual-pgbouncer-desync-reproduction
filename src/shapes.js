const NOTES = ["alpha", "beta", "gamma", "delta"];

export function makeShapes({ ownWidgetIds, sharedWidgetIds }) {
  const own = (rng) => ownWidgetIds[Math.floor(rng() * ownWidgetIds.length)];
  const shared = (rng) => sharedWidgetIds[Math.floor(rng() * sharedWidgetIds.length)];
  const note = (rng) => NOTES[Math.floor(rng() * NOTES.length)];

  return [
    { name: "widget.findUnique", run: (db, rng) => db.widget.findUnique({ where: { id: shared(rng) } }) },
    { name: "widget.findFirst", run: (db, rng) => db.widget.findFirst({ where: { label: `label-${Math.floor(rng() * 8)}` } }) },
    { name: "widget.findMany", run: (db, rng) => db.widget.findMany({ take: 1 + Math.floor(rng() * 5) }) },
    { name: "widget.count", run: (db) => db.widget.count() },
    { name: "widget.findMany.orderBy", run: (db) => db.widget.findMany({ orderBy: { createdAt: "desc" }, take: 5 }) },
    { name: "ledger.findMany", run: (db, rng) => db.ledger.findMany({ where: { widgetId: shared(rng) }, take: 10 }) },
    { name: "ledger.count", run: (db) => db.ledger.count() },
    { name: "ledger.aggregate", run: (db, rng) => db.ledger.aggregate({ where: { widgetId: shared(rng) }, _sum: { delta: true } }) },
    { name: "ledger.groupBy", run: (db) => db.ledger.groupBy({ by: ["widgetId"], _count: { _all: true }, orderBy: { widgetId: "asc" }, take: 5 }) },
    { name: "widget.update", run: (db, rng) => db.widget.update({ where: { id: own(rng) }, data: { counter: { increment: 1 } } }) },
    { name: "widget.updateMany", run: (db, rng) => db.widget.updateMany({ where: { id: own(rng) }, data: { label: `label-${Math.floor(rng() * 8)}` } }) },
    { name: "ledger.create", run: (db, rng) => db.ledger.create({ data: { widgetId: own(rng), delta: Math.floor(rng() * 100) - 50, note: note(rng) } }) },
    { name: "ledger.deleteMany", run: (db, rng) => db.ledger.deleteMany({ where: { widgetId: own(rng), delta: { lt: -45 } } }) },
    { name: "queryRaw.count", run: (db, rng) => db.$queryRaw`SELECT count(*)::int AS n FROM "Ledger" WHERE note = ${note(rng)}` },
    { name: "queryRaw.backendPid", run: (db) => db.$queryRaw`SELECT pg_backend_pid()::int AS pid` },
    {
      name: "transaction.readWrite",
      run: (db, rng) =>
        db.$transaction(async (tx) => {
          const id = own(rng);
          await tx.widget.update({ where: { id }, data: { counter: { increment: 1 } } });
          await tx.ledger.create({ data: { widgetId: id, delta: 1, note: "txn" } });
          return tx.ledger.count({ where: { widgetId: id } });
        }),
    },
    {
      name: "transaction.multiRead",
      run: (db, rng) =>
        db.$transaction(async (tx) => {
          await tx.widget.findUnique({ where: { id: shared(rng) } });
          await tx.ledger.findMany({ take: 3 });
          return tx.widget.count();
        }),
    },
    {
      name: "transaction.raw",
      run: (db, rng) =>
        db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1::int AS one`;
          return tx.$queryRaw`SELECT count(*)::int AS n FROM "Widget" WHERE label = ${`label-${Math.floor(rng() * 8)}`}`;
        }),
    },
  ];
}
