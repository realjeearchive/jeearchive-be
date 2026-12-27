# Running the backend on one VM (GO_LIVE.md S2)

Everything except the database runs on one Linux server with Docker
Compose. The database is **Azure Database for MySQL 8.4** on Azure's private
network; images on Backblaze B2 + Cloudflare; email on Brevo.

```
internet ──443──▶ caddy (HTTPS) ──▶ api1 ┐
                                 └─▶ api2 ┤──▶ valkey (Redis, saved to disk)
                                          ├──▶ rabbitmq ──▶ worker
                                          └──▶ Azure MySQL (private, TLS)
```

| File | What it is |
|---|---|
| `azure/provision.sh` | Creates the Azure side (network, VM, MySQL). Run on the Mac. |
| `docker-compose.yml` | The stack. Only ports 80/443 are open to the internet. |
| `Caddyfile` | HTTPS (free Let's Encrypt certificate, renewed automatically) and the load balancer. |
| `rabbitmq.conf` | RabbitMQ memory/disk limits. |
| `.env.example` | → copy to `.env`: domain and the Redis/RabbitMQ passwords. |
| `.env.app` | (you create it) the app's settings, same names as `../.env.example`. |
| `setup-vm.sh` | One-time server setup (SSH lock-down, firewall, Docker, swap). |
| `deploy.sh` | Every deploy, no downtime. |
| `set-secret.sh` | Types one secret into `.env.app` / `.env.backup` with a hidden prompt. |
| `backup-db.sh` | Nightly database backup to the VM and to Backblaze B2. |
| `restore-db.sh` | Proves a backup restores (scratch database, compares every table). |
| `docker-compose.local.yml` | Try the whole stack on a laptop. |

## 1. Create the server (once, on the Mac)

Azure for Students allows only a few regions; Hyderabad (`indiasouthcentral`)
is the Indian one.

```bash
az login                                     # the Azure for Students account
bash deploy/azure/provision.sh --plan        # what it will create, and the cost
bash deploy/azure/provision.sh               # asks, then creates (~15 minutes)
bash deploy/azure/provision.sh --check       # what exists now
```

It needs `~/.ssh/jeearchive_vps.pub` (the server login key) and
`~/jeearchive-move/azure.env` (chmod 600) with `MYSQL_ADMIN_USER` /
`MYSQL_ADMIN_PASSWORD`. It creates, in resource group `jeearchive`:

| Resource | What | ~ per month |
|---|---|---|
| `jeearchive-vm` | B2als_v2 (2 vCPU, 4 GB), Ubuntu 24.04, 32 GB Standard SSD, user `deploy`, SSH key only | ~$31 + $2.64 disk |
| `jeearchive-ip` | fixed public IPv4 | $3.65 |
| `jeearchive-vm-nsg` | firewall: in 22, 80, 443 only | free |
| `jeearchive-net` | private network; subnet `db` belongs to MySQL and has no internet | free |
| `jeearchive-db` | MySQL 8.4, Burstable B1ms, 32 GB, 7-day backups, **private access only** | $0 (free offer, 12 months) |

The database can't be reached from the internet at all, only from the VM.
To reach it from the Mac (seeding, a one-off look), tunnel through the VM:
`ssh -L 33090:jeearchive-db.mysql.database.azure.com:3306 deploy@vps.jeearchive.com`.

Then Cloudflare DNS: an **A record** `vps` (later `api`) → the VM's IP, **DNS only (grey cloud)**.
(Orange cloud works too, but then set `TRUSTED_PROXIES` in `.env` to Cloudflare's ranges from
<https://www.cloudflare.com/ips/>, or every student shares a few IPs in the rate limits.)

**Cost check:** Azure portal → Cost Management → cost by resource, weekly. MySQL must show $0.
The $100 credit lasts ~2.5 months; after that the plan is E2E Networks (section 6).

## 2. Prepare it (once)

```bash
ssh -i ~/.ssh/jeearchive_vps deploy@<ip>
git clone -b release/go-live https://github.com/realjeearchive/jeearchive-be.git && cd jeearchive-be
sudo bash deploy/setup-vm.sh
exit   # log in again so the docker group applies (test a new session BEFORE closing the old one)
```

The app's MySQL user (once, with the admin login from `azure.env`, through a
`mysql:8.4` client container):
`CREATE USER 'jeearchive'@'%' IDENTIFIED BY '…' REQUIRE SSL; GRANT ALL ON jeearchive.* TO 'jeearchive'@'%';`

```bash
cd jeearchive-be
cp deploy/.env.example deploy/.env
nano deploy/.env          # API_DOMAIN, and passwords from: openssl rand -hex 24
nano deploy/.env.app      # the non-secret settings (same names as ../.env.example;
                          # not REDIS_*/RABBITMQ_*/NODE_ENV), and
                          # DATABASE_URL=mysql://jeearchive:<pw>@jeearchive-db.mysql.database.azure.com:3306/jeearchive?sslaccept=strict
                          #   (?sslaccept=strict: Prisma's migrations connect without TLS otherwise, and
                          #   MySQL 8.4's default password method then fails as "P1000 authentication failed")
                          # DB_DRIVER=tcp  DB_POOL_SIZE=10
deploy/set-secret.sh BREVO_KEY_1        # each key the owner gives, hidden prompt
chmod 600 deploy/.env deploy/.env.app
```

Backups (Backblaze key that can only add files, bucket `jeearchive-db-backups`):

```bash
deploy/set-secret.sh B2_BACKUP_KEY_ID .env.backup
deploy/set-secret.sh B2_BACKUP_APP_KEY .env.backup
echo B2_BACKUP_BUCKET=jeearchive-db-backups >> deploy/.env.backup
deploy/backup-db.sh                     # first one by hand: prints the B2 file id
sudo deploy/backup-db.sh --install      # then nightly, 21:00 UTC (02:30 IST)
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

## 5. Backups and restore

| Copy | Where | Kept | Restores |
|---|---|---|---|
| Azure's own | inside Azure | 7 days, to any second | portal → `jeearchive-db` → Backups → Restore (creates a new server) |
| `backup-db.sh` | `/var/backups/jeearchive` on the VM | newest 7 | `restore-db.sh` / `mysql` |
| `backup-db.sh` | Backblaze B2 `jeearchive-db-backups` | 30 days (bucket lifecycle) | download, then as above |

The B2 copy is outside Azure, so it survives the subscription being disabled; it is
also what the move to E2E starts from. The key on the VM can only add files: someone
with the VM can't read or delete earlier backups.

Check a backup restores (monthly, and after any schema change):

```bash
ls -t /var/backups/jeearchive/*.sql.gz | head -1          # newest
deploy/restore-db.sh <that file>    # needs deploy/.env.restore with an admin login; delete it after
```

It loads into a scratch database `jeearchive_restore`, compares each table's row
count and checksum with the live database, and drops the scratch database.
Tested on the 26 Dec copy of live data (35 tables, 556k rows): 47 MB backup in 8 s,
restore and compare in 20 s.

Last night's run: `tail /var/backups/jeearchive/backup.log` and
`systemctl list-timers jeearchive-backup.timer`.

## 6. Moving to E2E Networks (S9, around 1 March)

Same kit, with the database on the VM instead of Azure's:

1. E2E VM in Mumbai or Delhi, Ubuntu 24.04, the same SSH key. 8 GB, or 4 GB with `MYSQL_MEM=1024m` and `MYSQL_BUFFER_POOL=512M` in `.env`. `setup-vm.sh` creates `deploy`.
2. Copy `.env`, `.env.app`, `.env.backup` from the Azure VM over ssh (never printed). In `.env` add
   `MYSQL_ROOT_PASSWORD` and `MYSQL_APP_PASSWORD` (`openssl rand -hex 24`).
3. `docker compose --profile e2e up -d mysql` (MySQL 8.4, same settings as the S0.3 rehearsal).
4. Read-only window on Azure → `backup-db.sh` → load that file into the new `mysql` →
   compare counts (as `restore-db.sh` does).
5. In `.env.app`: `DATABASE_URL=mysql://jeearchive:<pw>@mysql:3306/jeearchive?ssl=false`
   (the private Docker network; no TLS needed). Deploy, move DNS, check.
6. Delete the Azure resource group only after a week on E2E with good backups.

## Size

Memory limits on the 4 GB VM: api1/api2 600 MB each, worker 400 MB, Valkey 512 MB
(384 MB of data), RabbitMQ 384 MB, Caddy 128 MB: ~2.6 GB, leaving ~1.4 GB for
Ubuntu, Docker and builds (plus 2 GB swap). These are limits, not reservations.

Measured on a laptop with the 300-student load test (autosave every 20 s, 6× the real rate), peak per container: API 92 MB (×2), worker 79 MB, RabbitMQ 230 MB, Caddy 33 MB, Valkey 16 MB: **~0.55 GB** in all. GO_LIVE 2.14 repeats the test on the VM at 1,000 and 2,000 students.

B-series VMs and the B1ms database are *burstable*: they run at full speed on saved
CPU credits and slow down when the credits run out. Watch "CPU Credits Remaining"
for both in Azure metrics after busy days.

## Data safety

- **Valkey** writes every change to disk once a second (AOF) on the `valkey_data` volume, so a restart or reboot keeps autosaved answers. That's the condition for turning on autosave write-behind (`AUTOSAVE_DB_INTERVAL_SEC`, step 3.2) and practice write-behind (`PRACTICE_DB_INTERVAL_SEC`, step 3.4).
- **RabbitMQ** queues are durable on the `rabbitmq_data` volume.
- **The database**: section 5.
