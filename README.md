# Postgres protocol desync behind two chained PgBouncers

A self-contained reproduction of a Postgres wire-protocol desynchronisation that occurs when a Prisma
client with OpenTelemetry tracing enabled talks to Postgres through **two chained PgBouncer instances**.

Everything runs locally in Docker. No managed database, no cloud account, no credentials.

```
client (Prisma 6.14 + OTel) ──► PgBouncer 1.24.1 ──► PgBouncer 1.24.1 ──► Postgres 18
                                  "dedicated"           "local"
                             max_prepared_statements=200   =2000
                             default_pool_size=5           =20
```

## The symptom

Queries fail with one of two messages, depending on whether the call was a model operation or a raw query:

```
ConnectorError(... kind: QueryError(Error { kind: UnexpectedMessage, cause: None }), transient: false)
Raw query failed. Code: `N/A`. Message: `unexpected message from server`
```

Three properties make this unpleasant in production:

1. **The connection is not closed.** The client keeps using it, so it keeps failing.
2. **The corruption lives on the pooler's server connection, not the client's.** It survives a full
   restart of every client process and is then handed to fresh, unrelated clients.
3. **Nothing appears in `SHOW POOLS`.** Waiting clients, `maxwait` and cancel counts stay at zero
   throughout, because pool state genuinely is fine. It is the stream that is misaligned.

## Quick start

```bash
docker compose up -d postgres bouncer_local bouncer_dedicated
pnpm install
DATABASE_URL="postgresql://app_user:apppw@localhost:54320/appdb?sslmode=disable" pnpm run seed
./scripts/run.sh
```

`scripts/run.sh` starts 8 client processes against the dedicated bouncer for 180 seconds and prints a
summary. Seeding goes to port 54320 (Postgres directly); the load goes to 54322 (the dedicated bouncer).

Expected, and what we measure on this exact configuration:

```
=== 8 processes | queries 147215 | desyncs 489 | connection stayed open 457
=== rate: 1 per 301 queries
```

First desyncs usually appear within 30 seconds.

## The two conditions, both necessary

### 1. Prisma tracing enabled

```bash
TRACING=0 ./scripts/run.sh      # 178,591 queries, 0 desyncs
TRACING=1 ./scripts/run.sh      # 147,215 queries, 489 desyncs
```

Tracing matters because of what it changes on the wire. With `@prisma/instrumentation` registered,
Prisma stops using named prepared statements and issues everything **unnamed**. With Postgres
`log_statement=all`:

| | statements logged |
|---|---|
| tracing off | `execute s4:` / `s5:` / `s6:` — named, and reused: 6 distinct statements served 153 queries |
| tracing on | `execute <unnamed>:` — 151 of 153 queries unnamed, no reuse |

### 2. A low `max_prepared_statements` on the *dedicated* (client-facing) bouncer

```bash
./scripts/set-limits.sh 200     # 1 desync per ~300 queries
./scripts/set-limits.sh 2000    # roughly 20x fewer
```

**This is the part we cannot explain.** Per the PgBouncer documentation, `max_prepared_statements`
tracks *named* protocol-level prepared statements. The client here is sending **unnamed** statements,
which should not be tracked at all — yet the value clearly governs the failure rate.

## What we measured

All figures from this configuration unless stated. Each row is a separate run with the bouncer pods
restarted in between, since a poisoned server connection otherwise persists into the next run.

### `max_prepared_statements` on the dedicated bouncer

Measured against a managed PgBouncer of the same version; the local rig reproduces the same shape.

| limit | queries | desyncs | rate |
|---|---|---|---|
| 200 | 33,856 | 94 | 1 per 360 |
| 200 (repeat) | 35,519 | 130 | 1 per 273 |
| 750 | 37,487 | 24 | 1 per 1,561 |
| 1000 | 37,408 | 12 | 1 per 3,117 |
| 1250 | 37,659 | 6 | 1 per 6,276 |
| 1500 | 35,914 | 7 | 1 per 5,130 |
| 1750 | 37,731 | 1 | 1 per 37,731 |
| 2000 | 37,871 | 5 | 1 per 7,574 |

The rate falls roughly in proportion to the limit and then flattens onto a **non-zero floor**. We did
not find a value that eliminates it.

### `default_pool_size` on the dedicated bouncer

Limit fixed at 750; only the pool size varies. 160 client connections throughout.

| `default_pool_size` | server conns | clients per server conn | queries | desyncs | rate |
|---|---|---|---|---|---|
| 5 | 15 | 10.7 | 37,538 | 19 | 1 per 1,975 |
| 20 | 60 | 2.7 | 38,990 | 6 | 1 per 6,498 |
| 60 | 180 | 0.9 | 39,358 | 1 | 1 per 39,358 |

A 20x swing from pool size alone, at a fixed limit. The prepared-statement LRU is per server
connection, so the more clients share one, the more statement churn passes through it.

### One pooler never fails

Through a single PgBouncer straight to Postgres, with everything else identical: **0 desyncs in
217,014 queries**. The second pooler is required.

## What is ruled out

Each of these was tested and made no difference:

| | |
|---|---|
| TCP fragmentation | reproduces with and without a packet slicer on the client hop |
| TLS | reproduces with `sslmode=require` and with `sslmode=disable` |
| Client statement cache | `statement_cache_size=0` does not help; it is marginally worse |
| Postgres version | reproduces on 17 and 18 |
| Network latency | reproduces at sub-millisecond and at 82ms round trip |
| `max_prepared_statements` on the **local** (downstream) bouncer | 200, 600 and 2000 all give the same rate |
| Queueing | `maxwait` and waiting clients are flat zero throughout |
| Another client using **named** statements on the same pool | a concurrent `postgres-js` client at 45% of total load, 500 distinct statements, changed nothing and took no errors itself |

## A lead worth chasing

**node-postgres also sends unnamed statements and does not trigger this.** Swapping Prisma's Rust
driver for `@prisma/adapter-pg` (node-postgres underneath), with tracing still enabled and the same
limits, gives **0 desyncs in 262,306 queries** across six runs.

So it is not "unnamed statements" as such. The candidate difference we noticed: Prisma's driver uses
`tokio-postgres`'s `query_typed`, which sends `Parse` with **explicit parameter type OIDs**, whereas
node-postgres leaves parameter types unspecified and lets the server infer them.

## Packet captures

`captures/` holds two 4-second pcap slices spanning several desyncs, taken from a run on this
configuration:

- `ded-desync-slice.pcap` — the client-facing side of the dedicated bouncer
- `loc-desync-slice.pcap` — the local bouncer, both its client side and its connection to Postgres

Both are plaintext and decode with Wireshark's `pgsql` dissector. Four desyncs occurred inside the
window, at `22:13:59.157`, `22:14:00.041`, `22:14:00.356` and `22:14:00.639` UTC.

To capture your own:

```bash
docker compose --profile capture up -d tap_dedicated tap_local
./scripts/run.sh
docker compose stop tap_dedicated tap_local
```

Captures land in the `pcap` Docker volume.

## Knobs

| variable | default | meaning |
|---|---|---|
| `TRACING` | `1` | register `PrismaInstrumentation`; `0` disables it |
| `PROCESSES` | `8` | client processes |
| `DURATION_S` | `180` | run length |
| `CONNECTION_LIMIT` | `20` | Prisma pool size per process |
| `DATABASE_URL` | dedicated bouncer | point at port 54321 for the single-pooler comparison |

`scripts/set-limits.sh <max_prepared_statements> [default_pool_size]` edits the dedicated bouncer's
config and restarts it. The restart also recycles server connections, which clears any poisoning from
a previous run — do this between runs, or results carry over.

## Versions

| | |
|---|---|
| PgBouncer | 1.24.1 (`edoburu/pgbouncer:v1.24.1-p1`) |
| Postgres | 18 (`postgres:18-bookworm`) |
| Prisma | 6.14.0 |
| `@prisma/instrumentation` | 6.14.0 |
| OpenTelemetry SDK | 2.7.1, API 1.9.1, instrumentation 0.218.0 |
| Node | 24 |
