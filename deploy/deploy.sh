#!/usr/bin/env bash
# Nestora API on EC2: PostgreSQL, the API and Caddy in Docker Compose. Run from anywhere; see README.md.
#
#   ./deploy.sh setup-server     once per server: install Docker (Amazon Linux or Ubuntu), add swap if small
#   ./deploy.sh                  deploy or update: create .env on the first run, git pull, build, migrate, start
#   ./deploy.sh seed             load the demo society (ERASES every table first)
#   ./deploy.sh backup           save the database and uploaded files to deploy/backups/
#   ./deploy.sh restore <file>   replace the database with a backup (backups/db-….dump)
#   ./deploy.sh status | logs | restart | stop | check-db
#
# Options: --no-pull (deploy the code as it is on disk)
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_DIR="$(dirname "$DEPLOY_DIR")"
ENV_FILE="$DEPLOY_DIR/.env"
cd "$DEPLOY_DIR"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '› %s\n' "$*"; }
ok() { printf '\033[32m✓\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

dc() { docker compose "$@"; }

# Compose needs Buildx 0.17 or newer to build images; distributions often ship an older one.
buildx_ok() {
  local v
  v="$(docker buildx version 2>/dev/null | grep -oE 'v?[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1 | tr -d v)"
  [ -n "$v" ] && [ "$(printf '%s\n' 0.17.0 "$v" | sort -V | head -1)" = 0.17.0 ]
}

need_docker() {
  command -v docker >/dev/null || die "Docker isn't installed. Run: ./deploy.sh setup-server"
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing. Run: ./deploy.sh setup-server"
  buildx_ok || die "Docker Buildx is missing or older than 0.17 (Compose needs it to build). Run: ./deploy.sh setup-server"
  if ! docker info >/dev/null 2>&1; then
    die "Can't talk to Docker. If you just ran setup-server, log out and back in (or run: newgrp docker)."
  fi
}

secret() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

write_env() {
  local domain="$1" db_password
  db_password="$(secret)"
  umask 077
  cat >"$ENV_FILE" <<EOF
# Nestora API settings for this server, created by deploy.sh on $(date -u +%Y-%m-%d).
# Private: never commit or share this file. After editing it, run ./deploy.sh again.

# Public address. A domain whose DNS A record points at this server's Elastic IP gets automatic
# HTTPS (Let's Encrypt). Empty: plain HTTP on port 80 of the server's IP.
DOMAIN=$domain

# The PostgreSQL container on this server. The password is set when the database is first created:
# changing it here later doesn't change it inside the database.
POSTGRES_PASSWORD=$db_password
DATABASE_URL=postgresql://nestora:$db_password@db:5432/nestora?schema=public

# Demo mode: every OTP is 123456 and the demo tools (simulated visitor, notice, SOS) are on.
# The API has no SMS sender yet, so production mode (NODE_ENV=production without the next two
# lines) would let nobody sign in. While these are on, anyone who knows a demo number can sign in.
NODE_ENV=development
OTP_DEV_CODE=123456
DEV_TOOLS=true
OTP_REQUESTS_PER_MIN=30
# Seeded neighbours vote, reply in chat and answer visitors on their own (the app can switch it).
SIMULATE_NEIGHBOURS=false

# Real testers with their own numbers; ./deploy.sh seed makes each the owner of a flat (A-103, A-202, …).
# SEED_TESTERS=Name:+919800000001,Other Name:9800000002

# Production mode only: browser origins allowed to call the API (comma-separated).
CORS_ORIGINS=http://localhost:8081

# Secrets generated for this server. Changing the JWT ones signs everybody out.
JWT_ACCESS_SECRET=$(secret)
JWT_REFRESH_PEPPER=$(secret)
UPLOAD_SIGNING_SECRET=$(secret)
JWT_ACCESS_TTL_SEC=900
REFRESH_TTL_DAYS=30

# Razorpay: leave the keys empty to use the built-in dev gateway (the only one the app supports today).
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=$(secret)
EOF
  chmod 600 "$ENV_FILE"
}

ensure_env() {
  if [ -f "$ENV_FILE" ] && grep -q '^POSTGRES_PASSWORD=' "$ENV_FILE"; then return; fi
  local domain="${DOMAIN:-}"
  if [ -f "$ENV_FILE" ]; then
    # Left over from the external-database (RDS/Aurora) setup: keep a copy, start fresh.
    domain="$(grep -E '^DOMAIN=' "$ENV_FILE" | cut -d= -f2- || true)"
    mv "$ENV_FILE" "$ENV_FILE.old"
    info "deploy/.env was for an external database: saved it as deploy/.env.old and made a new one"
  elif [ -t 0 ]; then
    bold "First run: settings for this server"
    read -r -p "Domain for HTTPS (press Enter for plain HTTP on the server's IP): " domain
  fi
  write_env "$domain"
  ok "Saved deploy/.env (database password and secrets generated, readable only by you)"
}

pull_code() {
  [ "${NO_PULL:-0}" = 1 ] && return
  if git -C "$API_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    info "Pulling the latest code"
    git -C "$API_DIR" pull --ff-only || die "git pull failed (local changes on the server?). Fix it, or run ./deploy.sh --no-pull."
  fi
}

public_address() {
  local domain token ip
  domain="$(grep -E '^DOMAIN=' "$ENV_FILE" | cut -d= -f2- || true)"
  if [ -n "$domain" ]; then printf 'https://%s' "$domain"; return; fi
  token="$(curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
  ip="$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || true)"
  printf 'http://%s' "${ip:-<server-public-ip>}"
}

wait_healthy() {
  local id state health
  id="$(dc ps -q api)"
  [ -n "$id" ] || return 1
  for _ in $(seq 1 60); do
    state="$(docker inspect -f '{{.State.Status}}' "$id" 2>/dev/null || echo missing)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null || true)"
    [ "$health" = healthy ] && return 0
    [ "$state" = exited ] || [ "$state" = missing ] && return 1
    sleep 3
  done
  return 1
}

cmd_up() {
  need_docker
  ensure_env
  pull_code
  info "Building images (the first build takes a few minutes)"
  dc build
  info "Checking the database and applying migrations, then starting"
  if ! dc up -d --remove-orphans; then
    echo
    dc logs --no-log-prefix --tail 40 migrate || true
    die "Start-up stopped (see the messages above). Check the database with: ./deploy.sh check-db"
  fi
  if wait_healthy; then
    docker image prune -f >/dev/null 2>&1 || true
    local addr
    addr="$(public_address)"
    ok "Nestora API is running"
    echo "   Health:  $addr/api/v1/health"
    echo "   In the app: Server → $addr"
    echo "   First time? Load the demo society with: ./deploy.sh seed"
  else
    dc logs --no-log-prefix --tail 60 api || true
    die "The API didn't become healthy (see the log above)."
  fi
}

cmd_seed() {
  need_docker
  [ -f "$ENV_FILE" ] || die "Run ./deploy.sh first."
  bold "This ERASES every table in the database and loads the demo society (Green Valley Residency)."
  local answer
  read -r -p "Type 'erase' to continue: " answer
  [ "$answer" = erase ] || die "Cancelled."
  dc run --rm migrate node scripts/with-db-auth.mjs npx prisma db seed
  dc restart api >/dev/null
  ok "Demo data loaded. Sign in with any demo number and OTP 123456 (see api/README.md)."
}

cmd_check_db() {
  need_docker
  ensure_env
  dc run --rm migrate node scripts/with-db-auth.mjs node scripts/db-check.mjs
}

cmd_status() {
  need_docker
  dc ps
  echo
  dc exec -T api node -e "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>r.text()).then(t=>console.log('Health:',t)).catch(e=>console.log('Health check failed:',e.message))" || true
}

cmd_backup() {
  need_docker
  [ -n "$(dc ps -q db)" ] || die "The database isn't running. Start it with ./deploy.sh"
  mkdir -p "$DEPLOY_DIR/backups"
  local stamp
  stamp="$(date +%Y%m%d-%H%M%S)"
  dc exec -T db pg_dump -U nestora -d nestora -Fc >"$DEPLOY_DIR/backups/db-$stamp.dump"
  docker run --rm -v nestora_uploads:/data:ro -v "$DEPLOY_DIR/backups:/backup" alpine tar czf "/backup/uploads-$stamp.tgz" -C /data .
  ok "Saved deploy/backups/db-$stamp.dump ($(du -h "$DEPLOY_DIR/backups/db-$stamp.dump" | cut -f1)) and uploads-$stamp.tgz"
  echo "   Copy them off the server too, e.g. from your laptop:"
  echo "   scp -i <your-key>.pem '$(whoami)@<elastic-ip>:$DEPLOY_DIR/backups/*$stamp*' ."
}

cmd_restore() {
  need_docker
  local file="${args[1]:-}"
  [ -n "$file" ] && [ -f "$file" ] || die "Usage: ./deploy.sh restore backups/db-<date>.dump"
  [ -n "$(dc ps -q db)" ] || die "The database isn't running. Start it with ./deploy.sh"
  bold "This REPLACES everything in the database with $file."
  local answer
  read -r -p "Type 'replace' to continue: " answer
  [ "$answer" = replace ] || die "Cancelled."
  dc stop api >/dev/null
  if dc exec -T db pg_restore -U nestora -d nestora --clean --if-exists --no-owner --single-transaction <"$file"; then
    dc start api >/dev/null
    wait_healthy && ok "Database restored from $file"
  else
    dc start api >/dev/null
    die "The restore failed and nothing was changed (it runs as one transaction)."
  fi
}

# Amazon Linux packages Docker without Compose and with an old Buildx: fetch current ones from Docker's
# releases into /usr/local/lib/docker/cli-plugins, which takes precedence over the system's copies.
install_docker_plugins() {
  local dir=/usr/local/lib/docker/cli-plugins arch tag
  sudo mkdir -p "$dir"
  if ! docker compose version >/dev/null 2>&1; then
    info "Installing the Docker Compose plugin"
    sudo curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o "$dir/docker-compose"
    sudo chmod +x "$dir/docker-compose"
  fi
  if ! buildx_ok; then
    info "Installing a current Docker Buildx plugin"
    arch="$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')"
    tag="$(curl -fsSL https://api.github.com/repos/docker/buildx/releases/latest | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4)"
    [ -n "$tag" ] || die "Couldn't look up the latest Docker Buildx release. Try again in a minute."
    sudo curl -fsSL "https://github.com/docker/buildx/releases/download/$tag/buildx-$tag.linux-$arch" -o "$dir/docker-buildx"
    sudo chmod +x "$dir/docker-buildx"
  fi
}

cmd_setup_server() {
  if command -v apt-get >/dev/null; then
    info "Installing Docker, Compose and git (Ubuntu/Debian)"
    sudo apt-get update -y
    sudo apt-get install -y docker.io docker-compose-v2 docker-buildx git curl openssl
  elif command -v dnf >/dev/null || command -v yum >/dev/null; then
    local pm
    pm="$(command -v dnf >/dev/null && echo dnf || echo yum)"
    info "Installing Docker and git (Amazon Linux)"
    sudo "$pm" install -y docker git openssl
  else
    die "setup-server supports Ubuntu, Debian and Amazon Linux. Install Docker with the Compose plugin yourself."
  fi
  install_docker_plugins
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER"
  docker compose version >/dev/null 2>&1 || die "Docker Compose didn't install correctly."
  local mem_mb
  mem_mb="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
  if [ "$mem_mb" -lt 1900 ] && ! swapon --show | grep -q .; then
    info "Only ${mem_mb} MB of memory: adding a 2 GB swap file so the build doesn't run out"
    sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  fi
  ok "Server ready. Log out and back in (or run: newgrp docker), then run ./deploy.sh"
}

args=()
for a in "$@"; do
  case "$a" in
    --no-pull) NO_PULL=1 ;;
    *) args+=("$a") ;;
  esac
done

case "${args[0]:-up}" in
  up | deploy) cmd_up ;;
  seed) cmd_seed ;;
  check-db) cmd_check_db ;;
  status) cmd_status ;;
  logs) need_docker; dc logs -f --tail 200 api ;;
  restart) need_docker; dc restart api; wait_healthy && ok "Restarted" ;;
  stop) need_docker; dc down; ok "Stopped. The database, uploads and certificates are kept." ;;
  backup) cmd_backup ;;
  restore) cmd_restore ;;
  setup-server) cmd_setup_server ;;
  -h | --help | help) sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) die "Unknown command: ${args[0]}. Try ./deploy.sh help" ;;
esac
