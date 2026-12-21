#!/usr/bin/env bash
set -Eeuo pipefail

# One-command deployment for cdk-portal.
#
# Examples:
#   REPO_URL=https://github.com/OWNER/REPO.git ./deploy.sh
#   ./deploy.sh --repo https://github.com/OWNER/REPO.git --branch main --dir /opt/cdk-portal
#
# The script never overwrites .env, data/, or docker-compose.override.yml when
# updating an existing installation. A non-git installation is replaced
# transactionally after the new source has been cloned successfully.
# Business settings (upstream API, GPT, Telegram, site branding, proxy and
# policies) are configured from the admin web UI and stored in data/.

DEFAULT_BRANCH="${BRANCH:-main}"
APP_DIR="${DEPLOY_DIR:-${APP_DIR:-$PWD}}"
DEFAULT_REPO_URL="https://github.com/yukaijun2001/gemini-recharge.git"
REPO_URL_INPUT="${REPO_URL:-}"
REPO_URL="${REPO_URL_INPUT:-$DEFAULT_REPO_URL}"
REPO_EXPLICIT="$([[ -n "$REPO_URL_INPUT" ]] && printf 1 || printf 0)"
BRANCH="$DEFAULT_BRANCH"
KEEP_BACKUP="${KEEP_BACKUP:-0}"
HEALTHCHECK_ATTEMPTS="${HEALTHCHECK_ATTEMPTS:-30}"
HEALTHCHECK_INTERVAL_SECONDS="${HEALTHCHECK_INTERVAL_SECONDS:-2}"

log() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage:
  ./deploy.sh [--repo <git-url>] [options]

Options:
  --repo <url>       Git repository URL (default: $DEFAULT_REPO_URL)
  --branch <name>    Branch to deploy (default: main; falls back to master)
  --dir <path>       Installation directory (default: current directory)
  --keep-backup      Keep the pre-update source backup
  --no-backup        Remove the pre-update backup after a fresh replacement
  -h, --help         Show this help

Environment variables:
  REPO_URL           Same as --repo
  BRANCH             Same as --branch
  DEPLOY_DIR         Same as --dir
  KEEP_BACKUP=1      Keep the pre-update source backup
  HEALTHCHECK_ATTEMPTS=30              Number of health probes
  HEALTHCHECK_INTERVAL_SECONDS=2       Seconds between health probes
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || die "--repo requires a value"
      REPO_URL="$2"
      REPO_EXPLICIT=1
      shift 2
      ;;
    --branch)
      [[ $# -ge 2 ]] || die "--branch requires a value"
      BRANCH="$2"
      shift 2
      ;;
    --dir)
      [[ $# -ge 2 ]] || die "--dir requires a value"
      APP_DIR="$2"
      shift 2
      ;;
    --keep-backup)
      KEEP_BACKUP=1
      shift
      ;;
    --no-backup)
      KEEP_BACKUP=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1 (use --help for usage)"
      ;;
  esac
done

if [[ -e "$APP_DIR" && ! -d "$APP_DIR" ]]; then
  die "deployment path exists but is not a directory: $APP_DIR"
fi
PARENT_DIR="$(dirname "$APP_DIR")"
mkdir -p "$PARENT_DIR"
if [[ -d "$APP_DIR" ]]; then
  APP_DIR="$(cd "$APP_DIR" && pwd -P)"
else
  APP_DIR="$PARENT_DIR/$(basename "$APP_DIR")"
fi
PARENT_DIR="$(dirname "$APP_DIR")"

command -v git >/dev/null 2>&1 || die "git is required"
command -v docker >/dev/null 2>&1 || die "docker is required"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose)"

# If this is already a checkout with a different origin, respect that origin
# only when the caller did not explicitly choose a repository.
if [[ "$REPO_EXPLICIT" == "0" && -d "$APP_DIR/.git" ]]; then
  REPO_URL="$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || true)"
fi
[[ -n "$REPO_URL" ]] || die "repository URL is empty; pass --repo URL or set REPO_URL"

# Verify the requested branch before changing anything. If the default branch
# is named master, transparently use it when main is not present.
remote_has_branch() {
  git ls-remote --exit-code --heads "$REPO_URL" "$1" >/dev/null 2>&1
}
if ! remote_has_branch "$BRANCH"; then
  if [[ "$BRANCH" == "main" ]] && remote_has_branch master; then
    BRANCH=master
  else
    die "branch '$BRANCH' was not found in $REPO_URL"
  fi
fi

# Adjacent mkdir lock prevents two deploys from replacing the same checkout.
LOCK_DIR="${APP_DIR}.deploy.lock"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  die "another deployment appears to be running (lock: $LOCK_DIR)"
fi
cleanup_lock() { rmdir "$LOCK_DIR" 2>/dev/null || true; }
trap cleanup_lock EXIT

PRESERVE_ITEMS=(.env data docker-compose.override.yml)

deploy_existing_checkout() {
  local current_remote current_branch preserve_dir env_saved=0 deploy_saved=0 override_saved=0
  preserve_dir="$(mktemp -d "${TMPDIR:-/tmp}/cdk-portal-preserve.XXXXXX")"

  # .env is tracked by this repository, while data/ and local overrides are
  # runtime state. Keep them out of the fast-forward update and restore them
  # afterwards. The local deploy.sh is also preserved when it is not tracked
  # yet (useful while bootstrapping a checkout with this script).
  if [[ -f "$APP_DIR/.env" ]]; then
    cp -p "$APP_DIR/.env" "$preserve_dir/.env"
    env_saved=1
  fi
  if [[ -d "$APP_DIR/data" ]]; then
    cp -a "$APP_DIR/data" "$preserve_dir/data"
  fi
  if [[ -e "$APP_DIR/docker-compose.override.yml" ]]; then
    cp -a "$APP_DIR/docker-compose.override.yml" "$preserve_dir/docker-compose.override.yml"
    override_saved=1
  fi
  if [[ -e "$APP_DIR/deploy.sh" ]] && ! git -C "$APP_DIR" ls-files --error-unmatch deploy.sh >/dev/null 2>&1; then
    cp -p "$APP_DIR/deploy.sh" "$preserve_dir/deploy.sh"
    deploy_saved=1
  fi

  # Reject source edits, but allow deployment state and this bootstrap script.
  # Check tracked and untracked paths separately so a tracked .env is allowed.
  local changed_path
  while IFS= read -r changed_path; do
    case "$changed_path" in
      .env|data|data/*|docker-compose.override.yml|deploy.sh) ;;
      *)
        rm -rf "$preserve_dir"
        die "working tree has local source changes: $changed_path"
        ;;
    esac
  done < <(git -C "$APP_DIR" diff --name-only && git -C "$APP_DIR" diff --cached --name-only && git -C "$APP_DIR" ls-files --others --exclude-standard)

  current_remote="$(git -C "$APP_DIR" remote get-url origin 2>/dev/null || true)"
  current_branch="$(git -C "$APP_DIR" symbolic-ref --quiet --short HEAD || true)"

  # Restore HEAD's copy of a tracked .env before merging; otherwise git pull
  # refuses to update when upstream also changes the packaged example config.
  if git -C "$APP_DIR" ls-files --error-unmatch .env >/dev/null 2>&1; then
    git -C "$APP_DIR" restore --source=HEAD --staged --worktree -- .env
  else
    rm -f "$APP_DIR/.env"
  fi
  # An untracked override can conflict if the upstream starts tracking it.
  if ! git -C "$APP_DIR" ls-files --error-unmatch docker-compose.override.yml >/dev/null 2>&1; then
    rm -f "$APP_DIR/docker-compose.override.yml"
  else
    git -C "$APP_DIR" restore --source=HEAD --staged --worktree -- docker-compose.override.yml
  fi
  if [[ "$deploy_saved" == "1" ]]; then
    rm -f "$APP_DIR/deploy.sh"
  fi

  if [[ -z "$current_remote" ]]; then
    git -C "$APP_DIR" remote add origin "$REPO_URL"
  elif [[ "$current_remote" != "$REPO_URL" ]]; then
    log "updating origin URL"
    git -C "$APP_DIR" remote set-url origin "$REPO_URL"
  fi

  if ! git -C "$APP_DIR" fetch --prune origin "$BRANCH"; then
    restore_existing_runtime "$preserve_dir" "$env_saved" "$override_saved" "$deploy_saved"
    rm -rf "$preserve_dir"
    die "failed to fetch the latest source"
  fi
  if [[ "$current_branch" != "$BRANCH" ]]; then
    if ! git -C "$APP_DIR" switch --track -c "$BRANCH" "origin/$BRANCH" 2>/dev/null; then
      if ! git -C "$APP_DIR" switch "$BRANCH"; then
        restore_existing_runtime "$preserve_dir" "$env_saved" "$override_saved" "$deploy_saved"
        rm -rf "$preserve_dir"
        die "could not switch to branch $BRANCH"
      fi
    fi
  fi
  if ! git -C "$APP_DIR" merge --ff-only "origin/$BRANCH"; then
    restore_existing_runtime "$preserve_dir" "$env_saved" "$override_saved" "$deploy_saved"
    rm -rf "$preserve_dir"
    die "local branch cannot be fast-forwarded to origin/$BRANCH"
  fi

  restore_existing_runtime "$preserve_dir" "$env_saved" "$override_saved" "$deploy_saved"
  rm -rf "$preserve_dir"
}

restore_existing_runtime() {
  local preserve_dir="$1" env_saved="$2" override_saved="$3" deploy_saved="$4"
  if [[ "$env_saved" == "1" ]]; then
    cp -p "$preserve_dir/.env" "$APP_DIR/.env"
  fi
  if [[ -d "$preserve_dir/data" ]]; then
    rm -rf "$APP_DIR/data"
    cp -a "$preserve_dir/data" "$APP_DIR/data"
  fi
  if [[ "$override_saved" == "1" ]]; then
    rm -rf "$APP_DIR/docker-compose.override.yml"
    cp -a "$preserve_dir/docker-compose.override.yml" "$APP_DIR/docker-compose.override.yml"
  fi
  if [[ "$deploy_saved" == "1" ]] && ! git -C "$APP_DIR" ls-files --error-unmatch deploy.sh >/dev/null 2>&1; then
    cp -p "$preserve_dir/deploy.sh" "$APP_DIR/deploy.sh"
    chmod +x "$APP_DIR/deploy.sh"
  fi
}

deploy_fresh_checkout() {
  local staging backup item timestamp preserve_deploy=0
  staging="$(mktemp -d "$PARENT_DIR/.${APP_DIR##*/}.staging.XXXXXX")"
  backup=""
  timestamp="$(date +%Y%m%d-%H%M%S)"

  log "cloning $REPO_URL ($BRANCH)"
  if ! git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$staging"; then
    rm -rf "$staging"
    die "failed to clone the latest source"
  fi

  if [[ -d "$APP_DIR" ]] && [[ -n "$(find "$APP_DIR" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    backup="$APP_DIR.backup.$timestamp"
    log "moving current installation to $backup"
    mv "$APP_DIR" "$backup"
    if [[ -e "$backup/deploy.sh" && ! -e "$staging/deploy.sh" ]]; then
      preserve_deploy=1
    fi
  elif [[ -d "$APP_DIR" ]]; then
    rmdir "$APP_DIR"
  fi
  mv "$staging" "$APP_DIR"
  staging=""

  if [[ -n "$backup" ]]; then
    for item in "${PRESERVE_ITEMS[@]}"; do
      if [[ -e "$backup/$item" ]]; then
        rm -rf "$APP_DIR/$item"
        mv "$backup/$item" "$APP_DIR/$item"
      fi
    done
    if [[ "$preserve_deploy" == "1" ]]; then
      mv "$backup/deploy.sh" "$APP_DIR/deploy.sh"
      chmod +x "$APP_DIR/deploy.sh"
    fi
    if [[ "$KEEP_BACKUP" == "1" ]]; then
      log "backup retained at $backup"
    else
      rm -rf "$backup"
    fi
  fi
}

if [[ -d "$APP_DIR/.git" ]]; then
  log "updating existing checkout in $APP_DIR"
  deploy_existing_checkout
else
  deploy_fresh_checkout
fi

cd "$APP_DIR"

if [[ ! -f .env ]]; then
  [[ -f .env.example ]] || die ".env and .env.example are both missing"
  cp .env.example .env
  chmod 600 .env
  log "created .env from .env.example"
fi

mkdir -p data
chmod 700 data
chmod 600 .env

log "building and starting containers"
docker compose --project-directory "$APP_DIR" -f "$APP_DIR/docker-compose.yml" up -d --build --remove-orphans

REV="$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || printf 'source-archive')"
HOST_PORT="$(awk -F= '$1 == "HOST_PORT" { value=$2 } END { print value }' .env 2>/dev/null || true)"
PORT="${HOST_PORT:-10007}"

HEALTHY=0
if command -v curl >/dev/null 2>&1; then
  [[ "$HEALTHCHECK_ATTEMPTS" =~ ^[1-9][0-9]*$ ]] || die "HEALTHCHECK_ATTEMPTS must be a positive integer"
  [[ "$HEALTHCHECK_INTERVAL_SECONDS" =~ ^[0-9]+([.][0-9]+)?$ ]] || die "HEALTHCHECK_INTERVAL_SECONDS must be a non-negative number"
  for ((probe = 1; probe <= HEALTHCHECK_ATTEMPTS; probe++)); do
    if curl --fail --silent --show-error "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
      log "health check passed"
      HEALTHY=1
      break
    fi
    if (( probe < HEALTHCHECK_ATTEMPTS )); then
      sleep "$HEALTHCHECK_INTERVAL_SECONDS"
    fi
  done
else
  log "curl not found; skipped HTTP health check"
  HEALTHY=1
fi

if [[ "$HEALTHY" != "1" ]]; then
  log "container started but health check did not pass within 60 seconds"
  docker compose --project-directory "$APP_DIR" -f "$APP_DIR/docker-compose.yml" ps
  die "deployment is not healthy; inspect logs with: docker compose -f $APP_DIR/docker-compose.yml logs --tail=200 cdk-portal"
fi

log "deployment complete: revision=$REV, http://127.0.0.1:${PORT}/gemini"
log "admin setup & config UI: http://127.0.0.1:${PORT}/admin"
log "view logs: docker compose -f $APP_DIR/docker-compose.yml logs -f cdk-portal"
