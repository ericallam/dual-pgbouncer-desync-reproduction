import { withSpan, tracingEnabled, counters } from "./tracing.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { makeShapes } from "./shapes.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, "..", "results");
fs.mkdirSync(RESULTS, { recursive: true });

const LABEL = process.env.LABEL || "run";
const WORKER = Number(process.env.WORKER || 1);
const DURATION_S = Number(process.env.DURATION_S || 240);
const BASE_CONC = Number(process.env.BASE_CONC || 6);
const BASE_QPS = Number(process.env.BASE_QPS || 4);
const BURST_CONC = Number(process.env.BURST_CONC || 20);
const BURST_MS = Number(process.env.BURST_MS || 20000);
const QUIET_MIN_MS = Number(process.env.QUIET_MIN_MS || 25000);
const QUIET_MAX_MS = Number(process.env.QUIET_MAX_MS || 35000);
const CONNECTION_LIMIT = Number(process.env.CONNECTION_LIMIT || 20);
const SEED = Number(process.env.SEED || 1);
const SHARED_WIDGETS = 32;
const WIDGETS_PER_WORKER = 4;

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const dsn = new URL(url);
dsn.searchParams.set("connection_limit", String(CONNECTION_LIMIT));
dsn.searchParams.set("pool_timeout", "0");
dsn.searchParams.set("application_name", LABEL);

const out = fs.createWriteStream(path.join(RESULTS, `${LABEL}.jsonl`), { flags: "a" });
const record = (row) => out.write(JSON.stringify({ label: LABEL, ts: new Date().toISOString(), ...row }) + "\n");

const stats = { ok: 0, err: 0, desync: 0, connectionClosed: 0, byKind: {} };
let inFlight = 0;

const isDesync = (m) => /UnexpectedMessage|unexpected message from server/.test(m);

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function onDesync(db, ctx, message) {
  stats.desync++;
  const probes = [];
  for (let i = 0; i < 3; i++) {
    try {
      await db.$queryRaw`SELECT 1::int AS one`;
      probes.push({ i, ok: true });
    } catch (error) {
      const m = String(error?.message ?? error);
      probes.push({ i, ok: false, closed: /closed the connection/i.test(m), message: m.slice(0, 200) });
    }
  }
  const closed = probes.some((p) => p.closed);
  if (closed) stats.connectionClosed++;
  console.error(`*** DESYNC ${new Date().toISOString()} shape=${ctx.shape} connectionClosed=${closed}`);
  console.error(`    ${message.split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 240)}`);
  record({ event: "desync", ...ctx, connectionClosed: closed, probes, message: message.slice(0, 2000) });
}

async function fire(db, shapes, rng, worker) {
  const shape = shapes[Math.floor(rng() * shapes.length)];
  inFlight++;
  try {
    await withSpan(`op.${shape.name}`, () => shape.run(db, rng));
    stats.ok++;
  } catch (error) {
    const message = String(error?.message ?? error);
    stats.err++;
    const code = error?.code ?? "unknown";
    stats.byKind[code] = (stats.byKind[code] || 0) + 1;
    if (isDesync(message)) await onDesync(db, { shape: shape.name, worker, inFlight }, message);
  } finally {
    inFlight--;
  }
}

async function main() {
  const ownWidgetIds = Array.from({ length: WIDGETS_PER_WORKER }, (_, i) => SHARED_WIDGETS + (WORKER - 1) * WIDGETS_PER_WORKER + i + 1);
  const sharedWidgetIds = Array.from({ length: SHARED_WIDGETS }, (_, i) => i + 1);
  const shapes = makeShapes({ ownWidgetIds, sharedWidgetIds });

  console.log(`${LABEL}: tracing=${tracingEnabled} shapes=${shapes.length} duration=${DURATION_S}s connection_limit=${CONNECTION_LIMIT}`);

  const prisma = new PrismaClient({ datasources: { db: { url: dsn.toString() } } });
  await prisma.$queryRaw`SELECT 1::int AS one`;

  const startedAt = Date.now();
  const deadline = startedAt + DURATION_S * 1000;
  const rng = makeRng(SEED);

  const ticker = setInterval(() => {
    const mins = ((Date.now() - startedAt) / 60000).toFixed(1);
    console.log(`[${mins}m] ok=${stats.ok} desync=${stats.desync} spans=${counters.spans} kinds=${JSON.stringify(stats.byKind)}`);
  }, 30000);

  const baseline = Array.from({ length: BASE_CONC }, (_, i) =>
    (async () => {
      const brng = makeRng(SEED * 7919 + i * 13);
      const interval = 1000 / BASE_QPS;
      while (Date.now() < deadline) {
        const t = Date.now();
        await fire(prisma, shapes, brng, `base-${i}`);
        const elapsed = Date.now() - t;
        if (elapsed < interval) await new Promise((r) => setTimeout(r, interval - elapsed));
      }
    })()
  );

  const bursts = (async () => {
    let n = 0;
    while (Date.now() < deadline) {
      const quiet = QUIET_MIN_MS + Math.floor(rng() * (QUIET_MAX_MS - QUIET_MIN_MS));
      const wake = Math.min(Date.now() + quiet, deadline);
      while (Date.now() < wake) await new Promise((r) => setTimeout(r, 500));
      if (Date.now() >= deadline) break;

      n++;
      const burstEnd = Math.min(Date.now() + BURST_MS, deadline);
      console.log(`[burst #${n}] ${BURST_CONC} concurrent for ${BURST_MS / 1000}s`);
      await Promise.all(
        Array.from({ length: BURST_CONC }, (_, i) =>
          (async () => {
            const brng = makeRng(SEED * 104729 + n * 31 + i);
            while (Date.now() < burstEnd) await fire(prisma, shapes, brng, `burst${n}-${i}`);
          })()
        )
      );
    }
  })();

  await Promise.all([...baseline, bursts]);
  clearInterval(ticker);

  const summary = { label: LABEL, tracing: tracingEnabled, ...stats, spans: counters.spans };
  console.log(`\nSUMMARY ${JSON.stringify(summary, null, 2)}`);
  record({ event: "summary", summary });
  await prisma.$disconnect();
  await new Promise((resolve) => out.end(resolve));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
