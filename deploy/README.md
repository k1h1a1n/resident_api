# Deploy the Nestora API on EC2

This guide deploys the NestJS backend only, using Docker on one EC2 server and your Amazon RDS PostgreSQL database.

```
internet ─► Caddy :80 / :443 ─► Nestora API :3000 (internal) ─► Amazon RDS PostgreSQL (SSL)
```

| File | What it is |
|---|---|
| `../Dockerfile` | The API image. It also builds a "tools" image used for migrations and seeding. |
| `docker-compose.yml` | Three services. `migrate` checks the database and applies migrations, `api` runs the API, and `caddy` adds HTTPS. |
| `Caddyfile` | Settings for Caddy, which proxies requests to the API. It handles HTTPS certificates and Socket.IO. |
| `deploy.sh` | The one command you run on the server. |

## 1. AWS setup (once)

**RDS.** The engine version must be **PostgreSQL 18.x**, because the migrations use `uuidv7()`. Check the version in the database's Configuration tab. You'll need the endpoint, the master username and the password. The database can stay "not publicly accessible" as long as it's in the same VPC as the EC2 server.

**EC2.**
- **AMI:** Amazon Linux 2023 (you log in as `ec2-user`) or Ubuntu 24.04 (you log in as `ubuntu`).
- **Instance type:** `t3.small` or `t4g.small` (2 GB of memory). A 1 GB instance works too; `setup-server` adds swap so the build doesn't run out of memory.
- **Disk:** 20 GB.
- **VPC:** the same one as RDS.
- **Address:** attach an **Elastic IP**, so the address doesn't change when the server restarts.

**Security groups.**
- **EC2:** allow inbound SSH (22) from *My IP*, and HTTP (80) and HTTPS (443) from anywhere.
- **RDS:** allow inbound PostgreSQL (5432) with the source set to **the EC2 instance's security group**.

**Domain (optional).** For HTTPS, point a DNS A record, such as `api.yourdomain.com`, at the Elastic IP before the first deploy. Without a domain, the API is served over plain HTTP at the Elastic IP. The current APK allows that.

## 2. The code on GitHub

The `api` folder is its own repository: https://github.com/k1h1a1n/resident_api. `.gitignore` keeps out `.env`, `node_modules`, `dist`, uploads and backups. To publish changes, run this from the `api` folder:

```bash
git add -A && git commit -m "Describe the change" && git push
```

## 3. First deploy (on the EC2 server)

The commands below are for Amazon Linux. On Ubuntu, log in as `ubuntu@` and install git with `sudo apt-get install -y git`.

```bash
ssh -i <your-key>.pem ec2-user@<elastic-ip>

sudo dnf install -y git
git clone https://github.com/k1h1a1n/resident_api.git
cd resident_api/deploy
./deploy.sh setup-server   # installs Docker; adds swap on small instances
exit                       # log out and back in so Docker works without sudo

ssh -i <your-key>.pem ec2-user@<elastic-ip>
cd resident_api/deploy
./deploy.sh                # asks for the RDS details once, then builds and starts
./deploy.sh seed           # optional: load the demo society (erases every table first)
```

If you make the repository private, the server needs read access. Create a deploy key on the server (`ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519`), add `~/.ssh/id_ed25519.pub` under the repo's Settings → Deploy keys, and clone `git@github.com:k1h1a1n/resident_api.git` instead.

On the first run, `deploy.sh` asks for these details:
- the RDS endpoint and port
- the username and password
- the database name (default `nestora`; created automatically if it doesn't exist)
- an optional domain

It saves them to `deploy/.env`, together with freshly generated secrets; only your user can read that file. The first build takes about 5 minutes. At the end, the script prints the API's address.

Check it from your phone's browser: `http://<elastic-ip>/api/v1/health`, or `https://<domain>/api/v1/health` if you set a domain. Then open the app's sign-in screen, tap **Server → Change**, and enter that same address.

## 4. Updating

Push your changes from the laptop, then run this on the server:

```bash
cd resident_api/deploy && ./deploy.sh
```

The script pulls the code, rebuilds the images, applies any new migrations and restarts the API. Uploaded files and HTTPS certificates are kept.

## Everyday commands

| Command | What it does |
|---|---|
| `./deploy.sh` | Deploys or updates. Use `--no-pull` to deploy the code that's already on the server. |
| `./deploy.sh status` | Shows the containers and the API's health. |
| `./deploy.sh logs` | Follows the API log. Logs are JSON and rotate at 5 × 10 MB. |
| `./deploy.sh restart` | Restarts the API. |
| `./deploy.sh check-db` | Tests the RDS connection: network, password, SSL and PostgreSQL version. |
| `./deploy.sh seed` | Loads the demo data. **It erases the database first.** |
| `./deploy.sh backup` | Saves uploaded files to `deploy/backups/`. |
| `./deploy.sh stop` | Stops everything. Data is kept. |

## Where things live

- **Settings and secrets:** `deploy/.env`. After editing it, run `./deploy.sh` again. If you change `JWT_*`, everybody is signed out.
- **Database:** RDS. Set the automated-backup retention in the RDS console.
- **Chat photos and documents:** the Docker volume `nestora_uploads`. They are **not** in the database, so back them up with `./deploy.sh backup`.
- **HTTPS certificates:** the Docker volume `nestora_caddy_data`.

## When something fails

`./deploy.sh check-db` explains the common RDS errors:

| Message | Fix |
|---|---|
| "No answer" | Check the RDS security group rule from section 1. |
| "Wrong username or password" | Correct `DATABASE_URL` in `deploy/.env`. Special characters in the password must be URL-encoded; `deploy.sh` does this for you on the first run. |
| "PostgreSQL … is too old" | The RDS database must be version 18.x. |
| "Certificate not trusted" | Rebuild. The image downloads Amazon's RDS certificate bundle during the build. |

Other problems:
- **The build is "Killed"** because it ran out of memory: run `./deploy.sh setup-server` to add swap, or use an instance with 2 GB.
- **No HTTPS certificate:** the domain's A record must point at the Elastic IP, and ports 80 and 443 must be open. Run `docker compose logs caddy` to see the details.

## Demo mode, and what production needs

The generated settings run in **demo mode**:
- every OTP is `123456`
- the demo tools (simulated visitor, notice, SOS) are on
- anyone who knows a demo number can sign in

That's fine for testing with the seeded, fictional society. Before real residents use it:

1. **Add an SMS sender for OTPs** (MSG91, Twilio or Amazon SNS). Indian numbers need DLT registration first.
2. **Switch to production mode.** In `deploy/.env`, set `NODE_ENV=production`, delete the `OTP_DEV_CODE` and `DEV_TOOLS` lines, and set `CORS_ORIGINS` to the browser origins that call the API. Until step 1 is done, production mode lets **nobody** sign in.
3. **Store uploads on S3, and require a login to fetch files.**
4. **Build Razorpay checkout into the app.** Only then set the live Razorpay keys.
