# Deploy the Nestora API on EC2

This deploys the NestJS backend and its PostgreSQL database onto one EC2 server, all in Docker. You don't need an AWS database service.

```
internet ─► Caddy :80 / :443 ─► Nestora API :3000 ─► PostgreSQL 18 :5432
            (HTTPS)              (internal)           (internal; also 127.0.0.1 on the server)
```

| File | What it is |
|---|---|
| `../Dockerfile` | The API image. It also builds a "tools" image used for migrations and seeding. |
| `docker-compose.yml` | Four services. `db` is PostgreSQL, `migrate` applies migrations and then exits, `api` runs the API, and `caddy` adds HTTPS. |
| `Caddyfile` | Settings for Caddy, which proxies requests to the API. It handles HTTPS certificates and Socket.IO. |
| `deploy.sh` | The one command you run on the server. |

## 1. AWS setup (once)

**EC2 instance**
- **AMI:** Amazon Linux 2023 (you log in as `ec2-user`) or Ubuntu 24.04 (you log in as `ubuntu`).
- **Instance type:** `t3.small` or `t4g.small` (2 GB of memory). A 1 GB instance also works; `setup-server` adds swap so it doesn't run out of memory.
- **Disk:** 20 GB or more. The database lives on this disk.
- **Elastic IP:** attach one, so the address doesn't change when the server restarts.

**Security group (inbound):**
- SSH (22) from *My IP*.
- HTTP (80) and HTTPS (443) from anywhere.
- **Don't open 5432.** The database is only reachable from inside the server.

**Domain (optional).** For HTTPS, point a DNS A record, such as `api.yourdomain.com`, at the Elastic IP before deploying. Without a domain, the API is served over plain HTTP at the Elastic IP. The current APK allows that.

## 2. The code on GitHub

The `api` folder is its own repository: https://github.com/k1h1a1n/resident_api. `.gitignore` keeps out `.env` files, `node_modules`, `dist`, uploads and backups. To publish changes, run this from the `api` folder:

```bash
git add -A && git commit -m "Describe the change" && git push
```

## 3. First deploy (on the EC2 server)

These commands are for Amazon Linux. On Ubuntu, log in as `ubuntu@` and install git with `sudo apt-get install -y git`.

```bash
ssh -i <your-key>.pem ec2-user@<elastic-ip>

sudo dnf install -y git
git clone https://github.com/k1h1a1n/resident_api.git
cd resident_api/deploy
./deploy.sh setup-server   # installs Docker, Compose and Buildx; adds swap on small instances
exit                       # log out and back in so Docker works without sudo

ssh -i <your-key>.pem ec2-user@<elastic-ip>
cd resident_api/deploy
./deploy.sh                # first run: asks only for an optional domain, then builds and starts
./deploy.sh seed           # optional: load the demo society (type "erase")
```

On the first run, `deploy.sh` creates `deploy/.env` with a random database password and fresh secrets; only your user can read that file. The first build takes about 5 minutes. At the end, the script prints the API's address.

**Check it.**
1. On your phone's browser, open `http://<elastic-ip>/api/v1/health` (or `https://<domain>/api/v1/health`). You should see `"status":"ok","db":"up"`.
2. In the app's sign-in screen, tap **Server → Change** and enter the same address.

## 4. Updating

Push your changes from the laptop, then run this on the server:

```bash
cd ~/resident_api/deploy && ./deploy.sh
```

The script pulls the code, rebuilds the images, applies any new migrations and restarts the API. The database, uploaded files and certificates are kept.

## Everyday commands

| Command | What it does |
|---|---|
| `./deploy.sh` | Deploys or updates. Use `--no-pull` to deploy the code that's already on the server. |
| `./deploy.sh status` | Shows the containers and the API's health. |
| `./deploy.sh logs` | Follows the API log. Logs are JSON and rotate at 5 × 10 MB. |
| `./deploy.sh restart` | Restarts the API. |
| `./deploy.sh backup` | Saves the database (`db-<date>.dump`) and uploaded files (`uploads-<date>.tgz`) to `deploy/backups/`. |
| `./deploy.sh restore backups/db-<date>.dump` | Replaces the database with a backup, in one transaction. |
| `./deploy.sh seed` | Loads the demo data. **It erases the database first.** |
| `./deploy.sh check-db` | Checks that the database answers, and reports its version. |
| `./deploy.sh stop` | Stops everything. Data is kept. |

To open `psql` on the server, run `docker compose exec db psql -U nestora`.

To reach the database from your laptop, open an SSH tunnel with `ssh -i <key>.pem -L 5432:127.0.0.1:5432 ec2-user@<elastic-ip>`. Then connect to `localhost:5432` as user `nestora`; the password is `POSTGRES_PASSWORD` in `deploy/.env`.

## Where things live, and backups

| What | Where |
|---|---|
| Settings and secrets | `deploy/.env`. After editing it, run `./deploy.sh` again. If you change `JWT_*`, everybody is signed out. |
| Database | The Docker volume `nestora_pgdata`. |
| Chat photos and documents | The Docker volume `nestora_uploads`. |
| HTTPS certificates | The Docker volume `nestora_caddy_data`. |

The database and the uploaded files both live **only on this server's disk**. Two rules follow:

- **Never run `docker compose down -v`.** The `-v` deletes the volumes, and the database with them. `./deploy.sh stop` is safe.
- **Back up regularly.**
  1. Run `./deploy.sh backup`.
  2. Copy the files off the server; the command prints an `scp` line for this.
  3. Also consider scheduled **EBS snapshots** of the server's disk (EC2 → Lifecycle Manager).

## When something fails

| What you see | Fix |
|---|---|
| The build is "Killed" | It ran out of memory. Run `./deploy.sh setup-server` (adds swap), or use a 2 GB instance. |
| "Start-up stopped" | Read the database messages printed above it, and run `./deploy.sh check-db`. Run `docker compose logs db` for PostgreSQL's own log. |
| No HTTPS certificate | The domain's A record must point at the Elastic IP, and ports 80 and 443 must be open. Run `docker compose logs caddy`. |
| The app can't connect | Open the health address in the phone's browser first. If that fails, check the security group's port 80 rule. |

## Testers with their own numbers

To let real people sign in with their own phone numbers, add one line to `deploy/.env` on the server:

```bash
nano ~/nestora/resident_api/deploy/.env
# add:  SEED_TESTERS=Name:+919800000001,Other Name:9800000002
./deploy.sh seed
```

`seed` makes each tester the owner of a flat (A-103, A-202, A-203, …) and erases everything else, so it's best done before testing starts. Everyone signs in with OTP `123456`. The numbers stay on the server: `deploy/.env` isn't in git.

Seeded neighbours voting, replying in chat or answering visitors on their own is the demo simulation. It's off unless `SIMULATE_NEIGHBOURS=true` is set, or someone turns on **Simulated neighbours** in the app's Demo Controls.

## Demo mode, and what production needs

The generated settings run in **demo mode**:
- every OTP is `123456`
- the demo tools (simulated visitor, notice, SOS) are on
- anyone who knows a demo number can sign in

That's fine for testing with the seeded, fictional society. Before real residents use it:

1. **Add an SMS sender for OTPs** (MSG91, Twilio or Amazon SNS). Indian numbers need DLT registration first.
2. **Switch to production mode.** In `deploy/.env`, set `NODE_ENV=production`, delete the `OTP_DEV_CODE` and `DEV_TOOLS` lines, and set `CORS_ORIGINS`. Until step 1 is done, production mode lets **nobody** sign in.
3. **Set up automatic, off-server backups** of the database and uploads.
4. **Build Razorpay checkout into the app.** Only then set the live Razorpay keys.

The API can also use a managed database, either Amazon RDS or Aurora, including Aurora's IAM-only sign-in (`DB_IAM_AUTH=true`). Moving to one later only needs a change to `docker-compose.yml` and `deploy/.env`.
