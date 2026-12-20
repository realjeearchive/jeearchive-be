# Running the backend on one VM (plan step 9.1)

Everything except the database runs on one Linux server with Docker
Compose. The database stays on TiDB Cloud; images on Backblaze B2 +
Cloudflare; email on Brevo.

```
internet ──443──▶ caddy (HTTPS) ──▶ api1 ┐
                                 └─▶ api2 ┤──▶ valkey (Redis, saved to disk)
                                          ├──▶ rabbitmq ──▶ worker
                                          └──▶ TiDB Cloud
```

| File | What it is |
|---|---|
| `docker-compose.yml` | The stack. Only ports 80/443 are open to the internet. |
| `Caddyfile` | HTTPS (free Let's Encrypt certificate, renewed automatically) and the load balancer. |
| `rabbitmq.conf` | RabbitMQ memory/disk limits. |
| `.env.example` | → copy to `.env`: domain and the Redis/RabbitMQ passwords. |
| `.env.app` | (you create it) the app's settings, same names as `../.env.example`. |
| `setup-vm.sh` | One-time server setup. |
| `deploy.sh` | Every deploy, no downtime. |
| `docker-compose.local.yml` | Try the whole stack on a laptop. |

## 1. Create the server (once)

1. **Lightsail** → Create instance → **Mumbai (ap-south-1)**, Linux, **Ubuntu 24.04 LTS**, the **2 GB** plan (see "Size" below).
2. Networking tab: attach a **static IP**; in the IPv4 firewall add **HTTPS (443)** next to SSH and HTTP.
3. Snapshots tab: turn on **automatic daily snapshots** (a few dollars a month; a whole-server backup).
4. Cloudflare DNS: an **A record** `api` → the static IP, **DNS only (grey cloud)**. (Orange cloud works too, but then set `TRUSTED_PROXIES` in `.env` to Cloudflare's ranges from <https://www.cloudflare.com/ips/>, or every student shares a few IPs in the rate limits.)

## 2. Prepare it (once)

SSH in (Lightsail's "Connect" button works), then:

```bash
git clone https://github.com/<org>/jeearchive-be.git && cd jeearchive-be
sudo bash deploy/setup-vm.sh
exit   # log in again so the docker group applies
```

```bash
cd jeearchive-be
cp deploy/.env.example deploy/.env
nano deploy/.env          # API_DOMAIN, and passwords from: openssl rand -hex 24
nano deploy/.env.app      # DATABASE_URL (TiDB), JWT_*, ENCRYPTION_KEY, BREVO/B2/Google keys,
                          # SENTRY_DSN, METRICS_TOKEN ... (not REDIS_*/RABBITMQ_*/NODE_ENV)
chmod 600 deploy/.env deploy/.env.app
```

## 3. Deploy (first time and every time)

```bash
cd jeearchive-be && git pull && ./deploy/deploy.sh
```

It builds the image, runs the database migrations, restarts `api1`, waits until it is ready, then `api2`, then the worker. Students keep being served by the other copy the whole time. If a new version doesn't become ready, the script stops and the old copy keeps serving.

**Roll back:** `./deploy/deploy.sh --rollback` lists the last 3 images; then `TAG=<tag> ./deploy/deploy.sh --no-build`. (Database migrations are not undone; ours are all additive.)

## 4. Day to day

| Task | Command (in `jeearchive-be/deploy`) |
|---|---|
| What's running | `docker compose ps` |
| Logs | `docker compose logs -f --tail 100 api1 api2 worker` |
| Memory/CPU now | `docker stats --no-stream` |
| Restart one thing | `docker compose restart worker` |
| Failed jobs | the worker alerts (Sentry, step 8.3); re-drive: `docker compose exec worker node dist/scripts/redriveDlq.js <queue>` |
| Disk | `df -h /` and `docker system df` |
| OS updates | automatic (security); reboot monthly: `sudo reboot`. Everything starts by itself. |

Monitoring: UptimeRobot on `https://api.<domain>/health` and Sentry (`SENTRY_DSN` in `.env.app`).

## Size

Measured on a laptop with the 300-student load test (autosave every 20 s, 6× the real rate), peak per container: API 92 MB (×2), worker 79 MB, RabbitMQ 230 MB, Caddy 33 MB, Valkey 16 MB: **~0.55 GB** in all, plus ~0.4 GB for Ubuntu and Docker. A **2 GB** server (Lightsail ~$12/month in Mumbai; check the current price) leaves room for builds (they use the 2 GB swap) and growth; 1 GB is too tight to build on. The defaults (`API_MEM`, `WORKER_MEM`, ... in `.env`) are memory *limits*, not reservations.

## When to use this

Plan step 9.1 decided to **stay on Railway** for now: at ~0.5 GB the stack costs about the same there (~$6–10/month) with no server to look after. Use this kit if the Railway bill stays above ~$15/month, or Railway becomes a problem. It was tested end to end (BACKEND_PLAN.md 9.1).

## Data safety

- **Valkey** writes every change to disk once a second (AOF) on the `valkey_data` volume, so a restart or reboot keeps autosaved answers. That's the condition for turning on autosave write-behind (`AUTOSAVE_DB_INTERVAL_SEC`, step 3.2) and practice write-behind (`PRACTICE_DB_INTERVAL_SEC`, step 3.4).
- **RabbitMQ** queues are durable on the `rabbitmq_data` volume.
- **The database** is TiDB Cloud (its own backups). The daily Lightsail snapshot covers the rest.
