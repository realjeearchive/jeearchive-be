# Staging environment and baseline numbers

Every optimisation in the fix plan has to prove it helped. This page explains how to set up a staging copy and how to record "before" numbers.

## 1. Staging environment (one-time)

Staging must **never** share data with production. Create one of each:

| Piece | How (free/cheap) | Env var |
|---|---|---|
| Database | TiDB Cloud → same cluster → `CREATE DATABASE jeearchive_staging;` then `npx prisma migrate deploy` with `DATABASE_URL` pointing at it. Or a separate free Starter cluster. | `DATABASE_URL` (leave `DATABASE_URL_PRODUCTION` empty) |
| Redis | A second free Redis database (Aiven/Redis Cloud), or a local `docker run -p 6379:6379 redis:7`. **Do not** use another DB index on the prod instance: `FLUSHALL` and `KEYS *` exist in the code. | `REDIS_HOST`, `QUESTION_STORE_REDIS_URL` |
| RabbitMQ | CloudAMQP → new free instance, or a local `docker run -p 5672:5672 rabbitmq:3-management` | `RABBITMQ_CONNECTION` |
| API + workers | Railway → new environment "staging" (duplicates the services), or run locally with `npm start` | everything in `.env.example` |
| Email | Use a single Brevo key, and only test addresses | `BREVO_KEY_1`, `EMAIL_ID_1` |

Seed data: copy a few papers and their questions from prod (read-only export), so test flows work.

## 2. Turn on metrics (prod and staging)

The API and every worker now expose `GET /internal/metrics`. It is **off** (404) until you set `METRICS_TOKEN`.

1. Generate a token: `openssl rand -hex 24`
2. Set `METRICS_TOKEN` (and optionally `METRICS_LOG_INTERVAL_SEC`, default 900) on **every** service and redeploy.
3. Each process also prints one `[metrics] {...}` line to its logs every 15 minutes. That's how you read numbers from workers that have no public URL.

```bash
curl -s -H "Authorization: Bearer $METRICS_TOKEN" "https://API_HOST/internal/metrics?deep=1" | jq
```

### What the numbers mean

| Field | Meaning | Why we care |
|---|---|---|
| `total.db.calls` | HTTP round trips to TiDB (each Prisma query, BEGIN, COMMIT is one) | Latency and RU cost. Target: ↓ 10–30× after Phase 3 |
| `total.db.rowsWritten` | Sum of `rowsAffected` for INSERT/UPDATE/DELETE | DB write load. Target: ↓ ~60% |
| `total.db.byKind.*` | Count, avg/p95 latency per statement type | Shows where time goes |
| `total.db.networkRetries` | Fetch failures retried | TiDB connectivity health |
| `total.http[]` | Per route: count, p50/p95/max ms, 2xx/4xx/429/5xx | 429 on `/testStatus/update` = lost autosaves (plan 1.2) |
| `total.http[] "MQ <routingKey>"` | Worker processing time per message, `s5xx` = nacked (dropped) | Lost messages (plan 1.3) |
| `total.counters["mq.publish.*"]` | Messages published per routing key | Queue volume |
| `total.counters["mq.nack.*"]` | Messages **dropped** (no retry today) | Should be 0 |
| `total.counters["watchdog.testsPaused"]` | Rows the watchdog flipped to PAUSED | Wasted writes (plan 3.1) |
| `process.rssMb`, `eventLoopDelayMs` | Memory and CPU pressure per process | Sizing for hosting |
| `redis.*` (deep) | Memory used/max, evicted keys, total commands, keys per DB | Free-tier limits (plan 5.1) |
| `queues.*` (deep) | Messages waiting / consumers per queue | Backlog, dead workers |

`?reset=1` zeroes the `total` section after reading.

## 3. Record the baseline (before Phase 1 changes)

Do this in **production** on a normal day, with the code from this step deployed, before any later step ships.

1. Run at T0: `METRICS_TOKEN=… METRICS_URLS="api=https://… watchdog=https://… update=https://… eval=https://…" scripts/baseline-snapshot.sh`
2. Run again 24 h later (T1). The difference between the two `total` sections is one day of traffic. A restart in between resets counters; then use the `[metrics]` log lines.
3. Also copy these from the provider dashboards for the same 24 h:
   - **TiDB Cloud** → Cluster → Monitoring: Request Units used/day, storage, slow queries.
   - **Redis provider**: memory used/max, ops/sec, connected clients.
   - **CloudAMQP**: message rate, connections, queue lengths.
   - **Railway**: CPU/RAM per service, monthly cost so far.
4. Fill in the table below and commit it (no secrets in it).

### Baseline table

| Metric | Baseline (date: ____ ) | After Phase 1 | After Phase 3 | After Phase 5 |
|---|---|---|---|---|
| Daily active students | | | | |
| Tests submitted / day | | | | |
| TiDB RU / day | | | | |
| DB round trips / day (all services) | | | | |
| DB rows written / day | | | | |
| DB round trips per submitted test | | | | |
| `/testStatus/update` requests / day | | | | |
| `/testStatus/update` 429s / day | | | | |
| p95 ms: `/testStatus/update` | | | | |
| p95 ms: `/testStatus/getPaper` | | | | |
| p95 ms: `/analytics/*` dashboard | | | | |
| Messages nacked (dropped) / day | | | | |
| Watchdog rows paused / day | | | | |
| Redis memory used / max | | | | |
| Redis evicted keys / day | | | | |
| Total RAM across services (MB) | | | | |
| Monthly hosting cost (₹) | | | | |

"DB round trips per submitted test" ≈ round trips of update worker + eval worker + watchdog for a day ÷ tests submitted that day.
