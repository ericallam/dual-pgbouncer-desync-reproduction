#!/usr/bin/env bash
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

PROCESSES="${PROCESSES:-8}"
DURATION_S="${DURATION_S:-180}"
TRACING="${TRACING:-1}"
LABEL_PREFIX="${LABEL_PREFIX:-run}"
DEDICATED_HOST_PORT="${DEDICATED_HOST_PORT:-54322}"
export DATABASE_URL="${DATABASE_URL:-postgresql://app_user:apppw@localhost:${DEDICATED_HOST_PORT}/appdb?sslmode=disable}"

echo "target:    $DATABASE_URL"
echo "processes: $PROCESSES   duration: ${DURATION_S}s   tracing: $TRACING"
echo

mkdir -p results
rm -f results/${LABEL_PREFIX}-p*.jsonl results/${LABEL_PREFIX}-p*.log

for i in $(seq 1 "$PROCESSES"); do
  LABEL="${LABEL_PREFIX}-p${i}" WORKER="$i" SEED=$(( 1000003 * i + 7 )) \
  DURATION_S="$DURATION_S" TRACING="$TRACING" \
  node src/load.js > "results/${LABEL_PREFIX}-p${i}.log" 2>&1 &
done

wait

node --input-type=module - <<'NODE'
import { readdirSync, readFileSync } from "node:fs";
const prefix = process.env.LABEL_PREFIX || "run";
let ok = 0, desync = 0, closed = 0, procs = 0;
for (const f of readdirSync("results").filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl"))) {
  for (const line of readFileSync(`results/${f}`, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    if (row.event === "summary") { ok += row.summary.ok; desync += row.summary.desync; closed += row.summary.connectionClosed; procs++; }
  }
}
console.log(`\n=== ${procs} processes | queries ${ok} | desyncs ${desync} | connection stayed open ${desync - closed}`);
console.log(desync ? `=== rate: 1 per ${Math.floor(ok / desync)} queries` : "=== rate: none observed");
NODE
