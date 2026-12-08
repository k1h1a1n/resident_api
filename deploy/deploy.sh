#!/usr/bin/env bash
# Nestora API on EC2 (Docker Compose, Amazon RDS PostgreSQL). Run from anywhere; see README.md.
#
#   ./deploy.sh setup-server   once per server: install Docker (Amazon Linux or Ubuntu), add swap if small
#   ./deploy.sh                deploy or update: create .env on the first run, git pull, build, migrate, start
#   ./deploy.sh seed           load the demo society (ERASES every table first)
#   ./deploy.sh check-db       test the database connection (network, sign-in, SSL, PostgreSQL version)
#   ./deploy.sh status | logs | restart | stop | backup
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

need_docker() {
  command -v docker >/dev/null || die "Docker isn't installed. Run: ./deploy.sh setup-server"
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing. Run: ./deploy.sh setup-server"
  if ! docker info >/dev/null 2>&1; then
    die "Can't talk to Docker. If you just ran setup-server, log out and back in (or run: newgrp docker)."
  fi
}

secret() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# Percent-encodes a value for use inside a URL (RDS passwords may contain ! # $ % & …).
urlencode() {
  local LC_ALL=C s="$1" out="" c i hex
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in
      [a-zA-Z0-9.~_-]) out+="$c" ;;
      *) printf -v hex '%%%02X' "'$c"; out+="$hex" ;;
    esac
  done
  printf '%s' "$out"
}

write_env() {
  local database_url="$1" domain="$2" iam="${3:-false}"
  umask 077
  cat >"$ENV_FILE" <<EOF
# Nestora API settings for this server, created by deploy.sh on $(date -u +%Y-%m-%d).
# Private: never commit or share this file. After editing it, run ./deploy.sh again.

# Public address. A domain whose DNS A record points at this server's Elastic IP gets automatic
# HTTPS (Let's Encrypt). Empty: plain HTTP on port 80 of the server's IP.
DOMAIN=$domain

# Amazon RDS / Aurora PostgreSQL. AWS only accepts encrypted connections: keep sslmode=require.
DATABASE_URL=$database_url
# true: sign in with AWS IAM tokens instead of a password (required by Aurora "express configuration").
# The EC2 instance then needs an IAM role allowing rds-db:connect (see README.md).
DB_IAM_AUTH=$iam

# Demo mode: every OTP is 123456 and the demo tools (simulated visitor, notice, SOS) are on.
# The API has no SMS sender yet, so production mode (NODE_ENV=production without the next two
# lines) would let nobody sign in. While these are on, anyone who knows a demo number can sign in.
NODE_ENV=development
OTP_DEV_CODE=123456
DEV_TOOLS=true
OTP_REQUESTS_PER_MIN=30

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
  [ -f "$ENV_FILE" ] && return
  bold "First run: settings for this server"
  local url="${DATABASE_URL:-}" domain="${DOMAIN:-}" iam="${DB_IAM_AUTH:-false}"
  if [ -z "$url" ]; then
    if [ ! -t 0 ]; then
      write_env "postgresql://USER:PASSWORD@YOUR-RDS-ENDPOINT:5432/nestora?sslmode=require&schema=public" ""
      die "Created $ENV_FILE. Put your RDS details in DATABASE_URL, then run ./deploy.sh again."
    fi
    local host port user pass db
    read -r -p "RDS endpoint (e.g. nestora.abc123.ap-south-1.rds.amazonaws.com): " host
    [ -n "$host" ] || die "The RDS endpoint is required."
    read -r -p "Port [5432]: " port
    read -r -p "Username [postgres]: " user
    read -r -s -p "Password (leave empty to sign in with IAM, e.g. Aurora express): " pass
    echo
    read -r -p "Database name (created if missing) [nestora]: " db
    if [ -n "$pass" ]; then
      url="postgresql://$(urlencode "${user:-postgres}"):$(urlencode "$pass")@${host}:${port:-5432}/$(urlencode "${db:-nestora}")?sslmode=require&schema=public"
    else
      iam=true
      url="postgresql://$(urlencode "${user:-postgres}")@${host}:${port:-5432}/$(urlencode "${db:-nestora}")?sslmode=require&schema=public"
      info "IAM sign-in: this EC2 instance needs an IAM role that allows rds-db:connect (see README.md)"
    fi
    read -r -p "Domain for HTTPS (empty: plain HTTP on the server IP): " domain
  fi
  write_env "$url" "$domain" "$iam"
  ok "Saved $ENV_FILE (secrets generated, file readable only by you)"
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
    die "Start-up stopped (see the database messages above). Test the connection with: ./deploy.sh check-db"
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
  mkdir -p "$DEPLOY_DIR/backups"
  local file="uploads-$(date +%Y%m%d-%H%M%S).tgz"
  docker run --rm -v nestora_uploads:/data:ro -v "$DEPLOY_DIR/backups:/backup" alpine tar czf "/backup/$file" -C /data .
  ok "Uploaded files saved to deploy/backups/$file (the database is backed up by RDS snapshots)"
}

# Amazon Linux packages Docker without the Compose and Buildx plugins: fetch them from Docker's releases.
install_docker_plugins() {
  local dir=/usr/local/lib/docker/cli-plugins arch tag
  sudo mkdir -p "$dir"
  if ! docker compose version >/dev/null 2>&1; then
    info "Installing the Docker Compose plugin"
    sudo curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o "$dir/docker-compose"
    sudo chmod +x "$dir/docker-compose"
  fi
  if ! docker buildx version >/dev/null 2>&1; then
    info "Installing the Docker Buildx plugin"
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
  stop) need_docker; dc down; ok "Stopped (uploads and certificates are kept)" ;;
  backup) cmd_backup ;;
  setup-server) cmd_setup_server ;;
  -h | --help | help) sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' ;;
  *) die "Unknown command: ${args[0]}. Try ./deploy.sh help" ;;
esac
