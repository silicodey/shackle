#!/usr/bin/env bash
# Sets up your own Shackle server on Ubuntu or Debian: server, automatic HTTPS and relay.
#
#   sudo ./install.sh                                 asks for what it needs
#   sudo ./install.sh --domain remote.example.com --yes     asks nothing
#   ./install.sh --check --domain remote.example.com        only checks, changes nothing
#
# Safe to run again: it keeps an existing .env file (and its secret) and all data.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

DOMAIN=''; PUBLIC_IP=''; YES=0; CHECK=0; SKIP_DNS=0
usage() { sed -n '2,8s/^# \{0,1\}//p' "$0"; echo; echo "Options: --domain NAME  --ip ADDRESS  --yes  --check  --skip-dns-check  --help"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --domain|--ip) [ $# -ge 2 ] || { echo "$1 needs a value." >&2; exit 2; }
      if [ "$1" = --domain ]; then DOMAIN=$2; else PUBLIC_IP=$2; fi; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --check) CHECK=1; shift ;;
    --skip-dns-check) SKIP_DNS=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
warn() { printf '  note  %s\n' "$*"; }
die() { printf '\nStopped: %s\n' "$1" >&2; shift; for l in "$@"; do printf '  %s\n' "$l" >&2; done; exit 1; }
confirm() {
  [ $YES -eq 1 ] && return 0
  [ -t 0 ] || die "this step needs a yes: $1" "Run again with --yes to agree to it."
  local a; read -r -p "$1 [y/N] " a; [[ $a =~ ^[Yy] ]]
}
from_env() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1 || true; }
is_ipv4() {
  local IFS=. o; [[ $1 =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  for o in $1; do [ "$((10#$o))" -le 255 ] || return 1; done
}
is_private() { [[ $1 =~ ^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]; }

port_used() {
  if command -v ss >/dev/null; then [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]
  else (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; fi
}

say "Shackle server setup"; say ""
[ "$(uname -s)" = Linux ] || die "this installer is for a Linux server." "On another system, see SELF-HOSTING.md."
[ -f docker-compose.yml ] && [ -d server ] || die "docker-compose.yml is missing." "Run this from a full copy of the Shackle repository."
[ $CHECK -eq 1 ] || [ "$(id -u)" -eq 0 ] || die "administrator rights are needed." "Run: sudo ./install.sh"

# ---- settings: from the options, an earlier installation, or a question ----
OLD_DOMAIN=$(from_env DOMAIN); OLD_IP=$(from_env PUBLIC_IP); SECRET=$(from_env TURN_SECRET)
[ "$OLD_DOMAIN" = remote.example.com ] && OLD_DOMAIN=''
[ "$OLD_IP" = 203.0.113.10 ] && OLD_IP=''
DOMAIN=${DOMAIN:-$OLD_DOMAIN}
if [ -z "$DOMAIN" ]; then
  [ -t 0 ] || die "no web address given." "Add --domain remote.example.com with your own address."
  read -r -p "Web address for the server (for example remote.example.com): " DOMAIN
fi
DOMAIN=$(printf %s "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed -E 's#^https?://##; s#/.*$##')
[[ $DOMAIN =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*$ ]] || die "\"$DOMAIN\" is not a web address." "Use a name such as remote.example.com, not a number."

PUBLIC_IP=${PUBLIC_IP:-$OLD_IP}
if [ -z "$PUBLIC_IP" ]; then
  PUBLIC_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1)
  # Many cloud servers only know their private address: ask a public service what others see.
  if [ -z "$PUBLIC_IP" ] || is_private "$PUBLIC_IP"; then
    PUBLIC_IP=$(curl -4 -fsS -m 10 https://api.ipify.org 2>/dev/null || true)
  fi
fi
is_ipv4 "$PUBLIC_IP" || die "could not find this server's public IPv4 address." "Add it yourself: --ip 203.0.113.10"
say "  Web address:  $DOMAIN"; say "  Public IP:    $PUBLIC_IP"; say ""

# ---- checks ----
say "Checking"
if [ $SKIP_DNS -eq 0 ]; then
  FOUND=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' || true)
  if [[ " $FOUND" != *" $PUBLIC_IP "* ]]; then
    die "$DOMAIN does not point to this server yet." \
      "It points to: ${FOUND:-nothing}" \
      "At your domain provider, add an A record: $DOMAIN -> $PUBLIC_IP" \
      "On Cloudflare, set it to \"DNS only\" (grey cloud). Then wait a few minutes and run this again."
  fi
  ok "$DOMAIN points to this server"
else warn "skipped checking where $DOMAIN points"; fi

RUNNING=0
if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
  [ -f .env ] && [ -n "$(docker compose ps -q 2>/dev/null || true)" ] && RUNNING=1
  ok "Docker is installed"; HAVE_DOCKER=1
else HAVE_DOCKER=0; warn "Docker with the compose plugin is not installed yet"; fi

if [ $RUNNING -eq 0 ]; then
  for p in 80 443 3478; do
    ! port_used "$p" || die "port $p is already used by another program." \
      "Shackle needs ports 80, 443 and 3478 for itself." "See which program it is: sudo ss -ltnp 'sport = :$p'"
  done
  ok "ports 80, 443 and 3478 are free"
fi
if [ $CHECK -eq 1 ]; then say ""; say "All checks passed. Nothing was changed."; exit 0; fi

# ---- install ----
say ""; say "Installing"
if [ $HAVE_DOCKER -eq 0 ]; then
  confirm "Install Docker with its official script (get.docker.com)?" || die "Docker is needed to run Shackle."
  command -v curl >/dev/null || { apt-get update -qq && apt-get install -y -qq curl ca-certificates; }
  T=$(mktemp); curl -fsSL https://get.docker.com -o "$T"; sh "$T"; rm -f "$T"
  docker compose version >/dev/null 2>&1 || die "Docker was installed, but its compose plugin is missing."
fi

if [ ${#SECRET} -lt 16 ]; then SECRET=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n'); fi
umask 077
printf 'DOMAIN=%s\nPUBLIC_IP=%s\nTURN_SECRET=%s\n' "$DOMAIN" "$PUBLIC_IP" "$SECRET" > .env.new
chmod 600 .env.new; mv .env.new .env
umask 022
ok "settings saved in .env (the relay secret stays there, do not share it)"

if command -v ufw >/dev/null && [[ $(ufw status 2>/dev/null || true) == *'Status: active'* ]]; then
  if confirm "Open the ports Shackle needs in this server's firewall (ufw)?"; then
    for r in 80/tcp 443/tcp 3478 49160:49200/udp; do ufw allow "$r" >/dev/null; done
    ok "firewall ports opened"
  else warn "firewall left alone: open 80/tcp, 443/tcp, 3478 and 49160-49200/udp yourself"; fi
fi

say "  Starting. The first time takes a few minutes."
docker compose up -d --build

for _ in $(seq 1 60); do
  STATE=$(docker compose exec -T shackle wget -qO- http://127.0.0.1:8080/api/state 2>/dev/null || true)
  [ -n "$STATE" ] && break; sleep 1
done
[ -n "${STATE:-}" ] || die "the server did not start." "See why: sudo docker compose logs shackle"
ok "the server is running"

HTTPS=0
for _ in $(seq 1 45); do
  if curl -fsS -m 5 "https://$DOMAIN/healthz" >/dev/null 2>&1; then HTTPS=1; break; fi; sleep 2
done

say ""
if [ $HTTPS -eq 1 ]; then say "Done. Your server is at https://$DOMAIN"
else
  say "The server runs, but https://$DOMAIN does not answer yet."
  say "  Usually the hosting company's own firewall is still closed. In its control panel, open:"
  say "  80 and 443 (TCP), 3478 (TCP and UDP), 49160 to 49200 (UDP). Then open the address in a browser."
  say "  Certificate messages: sudo docker compose logs caddy"
fi
say ""
if [[ $STATE == *'"needsSetup":true'* ]]; then
  CODE=$(docker compose logs --no-log-prefix shackle 2>/dev/null | sed -n 's/.*setup code: *\([A-Za-z0-9_-]*\).*/\1/p' | tail -1)
  say "Next: open the address and create your account with this one-time setup code:"
  say ""; say "    $CODE"; say ""
  say "Do it now. Until then, anyone who has this code can claim the server."
else say "Your account and data were kept."; fi
say "Then, in the Shackle app on every computer: Settings > Connection server > https://$DOMAIN"
[ $HTTPS -eq 1 ] || exit 3
