#!/usr/bin/env bash
# Dockbase installer for Ubuntu (16.04 and newer) and Debian (9 and newer).
# Older, end-of-life releases are supported on a best-effort basis: the
# installer falls back to old-releases.ubuntu.com and to Docker's APT
# repository when get.docker.com no longer supports the release.
set -Eeuo pipefail

REPO_TARBALL="https://codeload.github.com/sarakmacbook/mysql_vps/tar.gz/refs/heads/main"
INSTALL_DIR="${DOCKBASE_INSTALL_DIR:-/opt/dockbase}"
# The panel uses current Node images and requires an Engine with modern OCI
# image/runtime support. Older Engines can build the image but repeatedly fail
# to start the container (often shown as exit code 255).
MIN_DOCKER_VERSION="20.10"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
info() { printf '%s\n' "$*"; }

usage() {
  cat <<'EOF'
Dockbase installer for Ubuntu (16.04+) and Debian (9+).

Usage: install.sh [options]

Options:
  --port PORT           Web panel port (default: 3000, or the existing
                        PANEL_PORT when re-installing).
  --install-dir DIR     Installation directory (default: /opt/dockbase).
  --replace-existing-panel
                        Replace a container named dockbase-panel even if its
                        Dockbase ownership cannot be verified. Its Docker
                        volumes and all other containers are left untouched.
  -h, --help            Show this help.

Environment:
  PANEL_PORT            Same as --port.
  DOCKBASE_INSTALL_DIR  Same as --install-dir.

Examples:
  curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps/main/install.sh | sudo bash
  curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps/main/install.sh | sudo bash -s -- --port 8080
  sudo bash install.sh --port 8080 --install-dir /opt/dockbase
EOF
}

# Command-line options override the environment; the environment overrides
# the defaults. Re-running the installer keeps the existing .env port
# unless --port / PANEL_PORT says otherwise.
port_provided=0
replace_existing_panel=0
PANEL_PORT="${PANEL_PORT:-}"
while (( $# )); do
  case "$1" in
    --port)
      (( $# >= 2 )) || fail '--port requires a value.'
      PANEL_PORT="$2"; port_provided=1; shift ;;
    --port=*) PANEL_PORT="${1#*=}"; port_provided=1 ;;
    --install-dir)
      (( $# >= 2 )) || fail '--install-dir requires a value.'
      INSTALL_DIR="$2"; shift ;;
    --install-dir=*) INSTALL_DIR="${1#*=}" ;;
    --replace-existing-panel) replace_existing_panel=1 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1 (use --help)" ;;
  esac
  shift
done
if (( ! port_provided )); then
  if [[ -n "${PANEL_PORT:-}" ]]; then
    port_provided=1
  elif [[ -n "${PORT:-}" ]]; then
    PANEL_PORT="$PORT"
    port_provided=1
  fi
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

[[ ${EUID:-$(id -u)} -eq 0 ]] || fail "Run as root, for example: curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps/main/install.sh | sudo bash"
[[ -r /etc/os-release ]] || fail 'Cannot identify this Linux distribution.'
. /etc/os-release
case "${ID:-}" in
  ubuntu|debian) ;;
  *) fail "This one-command installer currently supports Ubuntu (16.04 and newer) and Debian (9 and newer), detected: ${PRETTY_NAME:-unknown}." ;;
esac
export DEBIAN_FRONTEND=noninteractive

codename="${VERSION_CODENAME:-${UBUNTU_CODENAME:-}}"
if [[ -z "$codename" && -r /etc/lsb-release ]]; then
  codename="$(sed -n 's/^DISTRIB_CODENAME=//p' /etc/lsb-release 2>/dev/null | head -n1)"
fi
if [[ -z "$codename" ]] && command -v lsb_release >/dev/null 2>&1; then
  codename="$(lsb_release -sc 2>/dev/null || true)"
fi

# --- APT helpers (with end-of-life release fallback) --------------------------
apt_update() { apt-get update -qq >/dev/null 2>&1; }
apt_install() { apt-get install -y -qq "$@" >/dev/null 2>&1; }

point_apt_at_old_releases() {
  [[ "${ID:-}" == ubuntu ]] || return 1
  info 'Package lists could not be updated. If this Ubuntu release is past end of life, retrying with old-releases.ubuntu.com...'
  local file
  for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.list; do
    [[ -f "$file" ]] || continue
    [[ -f "$file.dockbase-backup" ]] || cp -a "$file" "$file.dockbase-backup"
    sed -i -E 's#https?://(archive|security)\.ubuntu\.com(/ubuntu)?#http://old-releases.ubuntu.com/ubuntu#g' "$file" 2>/dev/null || true
  done
  apt_update
}

ensure_apt_works() {
  apt_update && return 0
  point_apt_at_old_releases && return 0
  return 1
}

ensure_tools() {
  local tool missing=()
  for tool in curl tar; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
  (( ${#missing[@]} )) || return 0
  info "Installing required tools: ${missing[*]}..."
  ensure_apt_works || true
  apt_install ca-certificates "${missing[@]}" || true
  for tool in "${missing[@]}"; do
    command -v "$tool" >/dev/null 2>&1 || fail "Could not install $tool with apt. On end-of-life releases, check /etc/apt/sources.list or install $tool manually and retry."
  done
}

# --- Docker helpers -----------------------------------------------------------
systemd_running() {
  [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1
}

start_docker_service() {
  if [[ -n "${DOCKER_HOST:-}" && "${DOCKER_HOST}" != "unix:///var/run/docker.sock" ]]; then
    return 0
  fi
  if systemd_running; then
    if ! systemctl enable --now docker >/dev/null 2>&1; then
      systemctl start containerd >/dev/null 2>&1 || true
      systemctl enable --now docker.socket >/dev/null 2>&1 || true
      systemctl start docker >/dev/null 2>&1 || true
    fi
  elif command -v service >/dev/null 2>&1; then
    service docker start >/dev/null 2>&1 || true
  fi
}

docker_ready() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }
docker_server_version() { docker version --format '{{.Server.Version}}' 2>/dev/null || true; }

wait_for_docker() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    docker_ready && return 0
    sleep 2
    if (( attempt == 3 )); then
      start_docker_service
    fi
  done
  docker_ready
}

diagnose_docker_failure() {
  local info_err="" error_lines="" load_state="" socket_state=""
  info_err="$(docker info 2>&1 || true)"
  if [[ -n "$info_err" ]]; then
    error_lines="$(printf '%s\n' "$info_err" | grep -iE 'cannot connect|failed to connect|error|permission denied|no such file|is the docker daemon running' | head -n 2 || true)"
    [[ -n "$error_lines" ]] || error_lines="$(printf '%s\n' "$info_err" | tail -n 3 || true)"
    warn "Docker error: $(printf '%s' "$error_lines" | tr '\n' ' ' | sed 's/  */ /g')"
  fi
  if [[ -n "${DOCKER_HOST:-}" ]]; then
    warn "DOCKER_HOST is set to ${DOCKER_HOST}. Ensure that daemon is running, or unset DOCKER_HOST to use the local Docker Engine."
  elif [[ -e /var/run/docker.sock && ! -S /var/run/docker.sock ]]; then
    warn '/var/run/docker.sock exists but is not a Unix socket. Remove the stray file or directory, then restart Docker.'
  elif [[ ! -S /var/run/docker.sock ]]; then
    if [[ -S /run/docker.sock ]]; then
      warn '/run/docker.sock exists, but /var/run/docker.sock is missing. Create the symlink or set DOCKER_HOST=unix:///run/docker.sock.'
    else
      warn '/var/run/docker.sock was not found. The Docker daemon is not listening on the default socket.'
    fi
  fi
  if ! command -v dockerd >/dev/null 2>&1 && [[ -z "${DOCKER_HOST:-}" ]]; then
    warn 'dockerd was not found on PATH; only the Docker CLI may be installed. Install Docker Engine (docker-ce or docker.io) and retry.'
  fi
  if systemd_running; then
    load_state="$(systemctl show -p LoadState --value docker.service 2>/dev/null || true)"
    socket_state="$(systemctl show -p LoadState --value docker.socket 2>/dev/null || true)"
    if [[ "$load_state" == masked || "$socket_state" == masked ]]; then
      warn 'Docker systemd unit is masked. Run: sudo systemctl unmask docker.service docker.socket && sudo systemctl enable --now docker'
    else
      warn 'Check the service status with: sudo systemctl status docker --no-pager && sudo journalctl -u docker -n 50 --no-pager'
    fi
  else
    warn 'systemd is not running in this environment. Start Docker manually (for example: sudo service docker start), or run this installer on a standard Ubuntu/Debian VPS (not inside an unprivileged container, Render, or Railway).'
  fi
}

ensure_panel_owned() {
  local panel_owner panel_mounts
  if docker inspect --type container dockbase-panel >/dev/null 2>&1; then
    if (( replace_existing_panel )); then
      return 0
    fi
    panel_owner="$(docker inspect --type container --format '{{index .Config.Labels "dockbase.managed"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{.Config.Image}}' dockbase-panel)"
    panel_mounts="$(docker inspect --type container --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' dockbase-panel 2>/dev/null || true)"
    # A `dockbase-panel` container is ours when it carries our managed label, was
    # started by Docker Compose (service name `panel`), runs our own
    # `dockbase-panel:latest` image, or mounts our dedicated panel-state volume
    # (`dockbase-panel-config`). The image and volume matches keep re-installing
    # idempotent even for containers that lost their label or whose image name
    # Docker no longer reports, without needing the explicit
    # --replace-existing-panel opt-in (which stays required for an unrelated
    # container that merely shares the reserved name).
    case "$panel_owner" in
      true\|*|*\|panel\|*|*\|dockbase-panel:latest) return 0 ;;
    esac
    case "$panel_mounts" in
      *dockbase-panel-config*) return 0 ;;
    esac
    fail 'A container named dockbase-panel already exists but does not appear to be managed by Dockbase. If it is an old Dockbase panel, rerun with --replace-existing-panel (this removes only that container and preserves Docker volumes). Otherwise inspect it with: sudo docker inspect --type container dockbase-panel. Rename or remove it yourself before continuing.'
  fi
}

version_ge() {
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]
}

# `signed-by` repository options need apt 1.4 or newer. Ubuntu 16.04 ships
# apt 1.2, which rejects the option, so its apt-get update fails and the
# Docker repository looks unavailable even though Docker's frozen xenial
# repo carries a 20.10-series engine. Detect the apt version instead of
# only checking whether gpg can dearmor the key.
apt_supports_signed_by() {
  local version=""
  version="$(apt-get --version 2>/dev/null | head -n1 | awk '{print $2}')"
  [[ "$version" =~ ^[0-9]+\.[0-9]+ ]] || return 1
  version_ge "$version" "1.4"
}

# AppArmor only exists on some hosts (Ubuntu yes, minimal Debian containers
# often no). Only pass an AppArmor profile option where it can be honored;
# passing it to a dockerd built without AppArmor can reject the container.
apparmor_available() {
  [[ -d /sys/kernel/security/apparmor ]] && return 0
  [[ -r /sys/module/apparmor/parameters/enabled ]] && return 0
  command -v apparmor_status >/dev/null 2>&1 && return 0
  return 1
}

try_convenience_script() {
  info 'Trying the official Docker install script (get.docker.com)...'
  if curl -fsSL --retry 2 --max-time 120 https://get.docker.com -o "$tmp_dir/get-docker.sh" 2>/dev/null \
    && sh "$tmp_dir/get-docker.sh"; then
    start_docker_service
    wait_for_docker && return 0
  fi
  warn 'get.docker.com could not install Docker on this release. Falling back to Docker'"'"'s APT repository.'
  return 1
}

try_docker_repository() {
  [[ -n "$codename" ]] || { warn 'Could not determine the release codename; skipping the Docker APT repository.'; return 1; }
  info "Installing Docker Engine from download.docker.com ($ID $codename)..."
  ensure_apt_works || { warn 'apt-get update failed; cannot use Docker'"'"'s APT repository.'; return 1; }
  apt_install ca-certificates curl gnupg || apt_install ca-certificates curl gnupg2 || true
  install -m 0755 -d /etc/apt/keyrings
  install -m 0755 -d /etc/apt/sources.list.d
  if ! curl -fsSL --retry 2 --max-time 60 "https://download.docker.com/linux/${ID}/gpg" -o "$tmp_dir/docker.gpg" 2>/dev/null; then
    warn 'Could not download the Docker repository signing key.'
    return 1
  fi
  # Trust the key the modern way (signed-by) only when this apt understands
  # it (1.4+) and gpg can dearmor it. Older releases (Ubuntu 16.04's apt 1.2,
  # Debian 9's apt 1.4 boundary included) use apt-key, which still works
  # there; choosing signed-by on apt 1.2 makes apt-get update fail outright.
  if apt_supports_signed_by && command -v gpg >/dev/null 2>&1 && gpg --batch --yes --dearmor < "$tmp_dir/docker.gpg" > "$tmp_dir/docker-keyring.gpg" 2>/dev/null; then
    install -m 0644 "$tmp_dir/docker-keyring.gpg" /etc/apt/keyrings/docker.gpg
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$ID" "$codename" > /etc/apt/sources.list.d/docker.list
  elif command -v apt-key >/dev/null 2>&1 && apt-key add "$tmp_dir/docker.gpg" >/dev/null 2>&1; then
    printf 'deb [arch=%s] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$ID" "$codename" > /etc/apt/sources.list.d/docker.list
  else
    warn 'Could not trust the Docker repository signing key (gpg/apt-key).'
    return 1
  fi
  if ! apt_update; then
    warn "Docker does not publish packages for $ID $codename anymore."
    rm -f /etc/apt/sources.list.d/docker.list
    return 1
  fi
  if ! apt_install docker-ce docker-ce-cli containerd.io; then
    warn 'Could not install docker-ce from the Docker repository.'
    return 1
  fi
  apt_install docker-buildx-plugin || true
  start_docker_service
  # On very old releases the daemon and CLI can start a few seconds apart.
  if wait_for_docker; then
    return 0
  fi
  warn 'Docker packages were installed but the daemon did not start. Check "systemctl status docker" or /var/log/upstart/docker.log.'
  return 1
}

try_distro_packages() {
  info 'Installing Docker from the distribution packages (docker.io)...'
  ensure_apt_works || return 1
  apt_install docker.io || return 1
  start_docker_service
  wait_for_docker && return 0
  warn 'The distribution Docker package installed but the daemon did not start.'
  return 1
}

install_docker() {
  try_convenience_script && return 0
  try_docker_repository && return 0
  try_distro_packages && return 0
  return 1
}

# --- Preflight ----------------------------------------------------------------
ensure_tools

is_valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && (( 10#$1 >= 1 && 10#$1 <= 65535 ))
}

select_panel_port() {
  local default_port="3000" existing_port="" input="" tty_fd=""
  if [[ -f "$INSTALL_DIR/.env" ]]; then
    existing_port="$(sed -n 's/^PANEL_PORT=//p' "$INSTALL_DIR/.env" 2>/dev/null | tail -n1 | tr -d '[:space:]')"
    if is_valid_port "$existing_port"; then
      default_port="$existing_port"
    fi
  fi

  if (( port_provided )); then
    is_valid_port "$PANEL_PORT" || fail 'PANEL_PORT must be a number between 1 and 65535.'
    PANEL_PORT="$(( 10#$PANEL_PORT ))"
    return 0
  fi

  if [[ -t 0 ]]; then
    tty_fd="/dev/stdin"
  elif [[ -r /dev/tty ]] && (: </dev/tty) 2>/dev/null; then
    tty_fd="/dev/tty"
  fi

  if [[ -n "$tty_fd" ]]; then
    while true; do
      printf 'Select the port for Dockbase web panel [%s]: ' "$default_port" > /dev/tty 2>/dev/null || printf 'Select the port for Dockbase web panel [%s]: ' "$default_port"
      if ! IFS= read -r input < "$tty_fd"; then
        PANEL_PORT="$default_port"
        break
      fi
      input="$(printf '%s' "$input" | tr -d '[:space:]')"
      if [[ -z "$input" ]]; then
        PANEL_PORT="$default_port"
        break
      fi
      if is_valid_port "$input"; then
        PANEL_PORT="$(( 10#$input ))"
        break
      fi
      warn 'Please enter a valid port number between 1 and 65535.'
    done
  else
    PANEL_PORT="$default_port"
  fi
}

detect_public_ip() {
  local ip="" service
  for service in "https://api.ipify.org" "https://ifconfig.me/ip" "https://icanhazip.com"; do
    ip="$(curl -fsSL --max-time 4 "$service" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
    if [[ "$ip" =~ ^[0-9a-fA-F:]+$ && "$ip" == *:* ]]; then
      printf '[%s]\n' "$ip"
      return 0
    fi
  done

  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  fi

  printf 'YOUR_SERVER_IP_OR_DOMAIN\n'
}

select_panel_port
info "Using panel port ${PANEL_PORT}."

docker_installed_by_dockbase=0
# Reinstalling must not forget that Dockbase originally installed Docker.
if [[ -r "$INSTALL_DIR/.dockbase-install-state" ]] && grep -q '^DOCKER_INSTALLED_BY_DOCKBASE=1$' "$INSTALL_DIR/.dockbase-install-state"; then
  docker_installed_by_dockbase=1
fi
if ! command -v docker >/dev/null 2>&1; then
  docker_installed_by_dockbase=1
  printf '\nInstalling Docker Engine...\n'
  if ! install_docker; then
    if command -v docker >/dev/null 2>&1; then
      diagnose_docker_failure
    fi
    fail "Could not install Docker Engine on ${PRETTY_NAME:-this system}. The distribution's own package (Docker 1.13) is too old for the panel. Install Docker Engine ${MIN_DOCKER_VERSION} or newer from download.docker.com, then run this installer again."
  fi
else
  start_docker_service
  wait_for_docker || true
fi
if ! docker_ready; then
  diagnose_docker_failure
  fail 'Docker is installed but the daemon is unavailable. Start Docker and run this installer again.'
fi

docker_version="$(docker_server_version)"
[[ -n "$docker_version" ]] || fail 'Could not determine the Docker Engine version. Check "sudo docker version" and ensure the Docker daemon is reachable.'
if ! version_ge "$docker_version" "$MIN_DOCKER_VERSION"; then
  warn "Docker ${docker_version} is older than the required ${MIN_DOCKER_VERSION}; trying to upgrade Docker Engine..."
  if ! try_convenience_script && ! try_docker_repository; then
    warn 'Automatic Docker Engine upgrade failed. The panel image may build successfully on old engines but fail to start (for example, Restarting (255)).'
  fi
  docker_version="$(docker_server_version)"
  if [[ -z "$docker_version" ]] || ! version_ge "$docker_version" "$MIN_DOCKER_VERSION"; then
    fail "Docker Engine ${docker_version:-unknown} is too old; Dockbase requires ${MIN_DOCKER_VERSION} or newer. Upgrade Docker Engine, or move this VPS to a supported Ubuntu/Debian release, then rerun the installer. No panel or database volumes were removed."
  fi
fi
info "Using Docker ${docker_version}."
ensure_panel_owned

# --- Install files ------------------------------------------------------------
mkdir -p "$INSTALL_DIR"
script_source="${BASH_SOURCE[0]:-}"
script_dir=""
if [[ -n "$script_source" && -f "$script_source" && -f "$(dirname "$script_source")/Dockerfile" ]]; then
  script_dir="$(cd "$(dirname "$script_source")" && pwd -P)"
fi

copy_panel_files() {
  local src="$1" file
  if [[ "$(cd "$src" && pwd -P)" == "$(cd "$INSTALL_DIR" && pwd -P)" ]]; then
    info 'Installer is running from the install directory; reusing files already there.'
    return 0
  fi
  cp -a "$src"/Dockerfile "$src"/compose.yaml "$src"/.dockerignore "$src"/package.json "$src"/server.js "$src"/webauthn.js "$src"/backups.js "$src"/install.sh "$src"/uninstall.sh "$src"/public "$INSTALL_DIR"/
  # install.py is the Python entry point; tolerate sources predating it.
  for file in install.py; do
    [[ -f "$src/$file" ]] && cp -a "$src/$file" "$INSTALL_DIR"/
  done
}

if [[ -n "$script_dir" ]]; then
  printf '\nInstalling Dockbase from %s...\n' "$script_dir"
  copy_panel_files "$script_dir"
else
  printf '\nDownloading Dockbase...\n'
  curl --fail --location --retry 3 --silent --show-error "$REPO_TARBALL" | tar -xz --strip-components=1 -C "$tmp_dir"
  copy_panel_files "$tmp_dir"
fi
chmod 755 "$INSTALL_DIR/install.sh" "$INSTALL_DIR/uninstall.sh"

if [[ ! -f "$INSTALL_DIR/.env" ]]; then
  umask 077
  printf 'PANEL_PORT=%s\n' "$PANEL_PORT" > "$INSTALL_DIR/.env"
else
  chmod 600 "$INSTALL_DIR/.env"
  if grep -q '^PANEL_PORT=' "$INSTALL_DIR/.env"; then
    sed -i -E "s/^PANEL_PORT=.*/PANEL_PORT=${PANEL_PORT}/" "$INSTALL_DIR/.env"
  else
    printf 'PANEL_PORT=%s\n' "$PANEL_PORT" >> "$INSTALL_DIR/.env"
  fi
fi
chmod 600 "$INSTALL_DIR/.env"

# --- Build and start ----------------------------------------------------------
# Use one deployment path regardless of whether Compose is installed. A
# previous Compose install uses the same container and named config volume.
printf '\nBuilding and starting the panel with Docker...\n'
docker build -t dockbase-panel:latest "$INSTALL_DIR"
docker volume create --label database-panel.managed=true dockbase-panel-config >/dev/null
if docker inspect --type container dockbase-panel >/dev/null 2>&1; then
  ensure_panel_owned
  if (( replace_existing_panel )); then
    warn 'Explicit replacement enabled: removing only the container named dockbase-panel. Docker volumes and other containers will be kept.'
  else
    info 'A Dockbase panel already exists; stopping it before rebuilding and starting the update (your panel key and Docker volumes are preserved).'
  fi
  if docker stop --time 10 dockbase-panel >/dev/null 2>&1; then
    docker rm dockbase-panel >/dev/null || fail 'Could not remove the stopped Dockbase panel container.'
  else
    warn 'Could not stop the existing panel gracefully; trying a forced container removal.'
    docker rm -f dockbase-panel >/dev/null || fail 'Could not replace the existing Dockbase panel container.'
  fi
fi
# A successful `docker run -d` only means the container was created, so
# probe inside the panel before reporting success, independently of
# host/cloud firewalls. On Ubuntu 16.04-20.04 hosts the stock
# seccomp/AppArmor profiles (old libseccomp/AppArmor) can kill the
# container before Node starts ("Restarting (255)"); a first start that
# never becomes healthy is therefore retried once with compatibility
# profiles instead of leaving a restart loop behind.
panel_compat_mode=0
run_panel_container() {
  local mode="${1:-default}"
  local -a security_opts=(--security-opt no-new-privileges:true)
  if [[ "$mode" == compat ]]; then
    panel_compat_mode=1
    # Last-resort compatibility for older Ubuntu/Docker hosts: unconfined
    # seccomp (and AppArmor where present) instead of the host's stock
    # profiles, which reject syscalls current images/runtimes use and make
    # executing the Node binary fail with "operation not permitted".
    # no-new-privileges is dropped too, as ancient runtimes handled it
    # inconsistently. The panel already mounts the host Docker socket
    # (root-equivalent), so these profiles add no real protection here;
    # modern hosts never reach this branch because the default start
    # already became healthy there.
    security_opts=(--security-opt seccomp=unconfined)
    if apparmor_available; then
      security_opts+=(--security-opt apparmor=unconfined)
    fi
  fi
  docker run -d --name dockbase-panel --restart unless-stopped \
    --env-file "$INSTALL_DIR/.env" --env PORT=3000 \
    --publish "${PANEL_PORT}:3000" \
    --volume /var/run/docker.sock:/var/run/docker.sock \
    --volume dockbase-panel-config:/app/state \
    "${security_opts[@]}" \
    --label dockbase.managed=true \
    dockbase-panel:latest >/dev/null
}

wait_for_panel_health() {
  local attempt
  for attempt in {1..30}; do
    if docker exec dockbase-panel node -e "fetch('http://127.0.0.1:3000/api/health', { signal: AbortSignal.timeout(2000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      return 0
    fi
    (( attempt == 30 )) || sleep 1
  done
  return 1
}

run_panel_container default

printf 'Waiting for the panel to start...\n'
panel_ready=0
if wait_for_panel_health; then
  panel_ready=1
else
  warn 'The panel did not become healthy on the first start; it may be stuck restarting. Retrying once with compatibility security profiles for older Ubuntu/Docker hosts (seccomp/AppArmor unconfined). Docker volumes are preserved.'
  docker rm -f dockbase-panel >/dev/null 2>&1 || true
  if run_panel_container compat && wait_for_panel_health; then
    panel_ready=1
    info 'The panel started with compatibility security profiles. Modern hosts do not need this retry; it exists for Ubuntu 16.04-20.04 Docker hosts whose stock seccomp/AppArmor profiles block current images.'
  fi
fi
if (( ! panel_ready )); then
  warn 'The panel did not become healthy; it may have exited or be restarting.'
  panel_state="$(docker inspect --type container --format 'Panel status: {{.State.Status}}, exit code: {{.State.ExitCode}}, OOM killed: {{.State.OOMKilled}}, runtime error: {{.State.Error}}' dockbase-panel 2>&1 || true)"
  printf '%s\n' "$panel_state" >&2
  # For failures such as exit code 255 the runtime error field is empty and the
  # only place the startup error appears is the container's own output, so show
  # it here instead of making the user run a second command to find it.
  warn 'Container output (docker logs --tail 100 dockbase-panel):'
  if ! docker logs --tail 100 dockbase-panel >&2; then
    warn 'Could not read the container logs.'
  fi
  if docker logs --tail 100 dockbase-panel 2>&1 | grep -qE 'exec /usr/local/bin/node: operation not permitted|exec /usr/local/bin/node: permission denied'; then
    warn 'Docker could not execute the Node binary inside the image; Dockbase has not started. This is a host Docker/container-runtime or filesystem issue, not a panel key/configuration issue. The installer already retried once with compatibility security profiles (seccomp/AppArmor unconfined). If Node still cannot exec, the host Docker/containerd/kernel is too old for current images: upgrade Docker Engine and containerd (the installer installs the newest engine this release offers), or preferably move to a supported Ubuntu LTS release, then rerun the installer.'
    warn 'Collect diagnostics with: sudo docker version; sudo docker info; uname -a; df -h; sudo journalctl -u docker -n 100 --no-pager; sudo journalctl -u containerd -n 100 --no-pager'
  fi
  if [[ "$panel_state" == *'exit code: 255'* ]]; then
    warn 'Exit code 255 means Docker lost track of how the container exited (a container runtime/shim failure), not an application error. Check host resources and runtime logs: df -h, free -m, sudo journalctl -u docker -n 50 --no-pager, sudo journalctl -u containerd -n 50 --no-pager.'
  fi
  warn 'Inspect the startup error with: sudo docker logs --tail 100 dockbase-panel'
  fail 'Panel startup failed. Existing database and panel volumes have not been removed.'
fi

# Record the install only once the panel is actually serving, so a failed
# startup does not overwrite the state of a previous working install.
umask 077
{
  printf 'DOCKER_INSTALLED_BY_DOCKBASE=%s\n' "$(( docker_installed_by_dockbase ))"
  printf 'PANEL_RUN_METHOD=docker\n'
  printf 'PANEL_COMPAT_MODE=%s\n' "${panel_compat_mode}"
  printf 'DOCKER_VERSION=%s\n' "${docker_version:-unknown}"
} > "$INSTALL_DIR/.dockbase-install-state"
if (( docker_installed_by_dockbase )); then
  printf 'Docker was installed by this installer. Use "uninstall.sh --purge-docker" to remove Docker as well.\n'
fi

public_ip="$(detect_public_ip)"
printf '\nDockbase is ready: http://%s:%s\n' "$public_ip" "$PANEL_PORT"
printf 'Open the panel URL and create your password during first-time setup.\n'
printf 'Keep your password private. The panel can control Docker on this server.\n'
printf 'Database ports are open to the public.\n'
printf 'Installed at %s\n' "$INSTALL_DIR"
printf 'Panel management: docker run\n'
printf 'Update with the same command you used to install, or restart with: sudo %s/install.sh\n' "$INSTALL_DIR"
printf 'Uninstall completely (removes all databases and their data) with: sudo %s/uninstall.sh\n' "$INSTALL_DIR"
