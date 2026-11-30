#!/usr/bin/env bash
# Installs the Steam proxy (steam-proxy.mjs, next to this file) on a fresh Debian or Ubuntu server and prints the
# three values for Vercel. Run as root from the folder copied to the server (README, "Fixed IP for Steam's allow-list"):
#
#   bash setup.sh [public IPv4]                    install or update; keeps the secret and certificate it made before
#   bash setup.sh [public IPv4] --rotate-secret    the same with a new secret; then update STEAM_PROXY_AUTH in Vercel
#
# Safe to run again. It installs Node 20 or newer, a system user, a self-signed certificate for the IP, a random
# secret and a sandboxed systemd service, opens the firewall for SSH and the proxy port only, and checks the proxy
# with a real call to Steam before printing anything.
set -euo pipefail

PORT=8443
SERVICE=steam-proxy
SERVICE_USER=steamproxy
PROXY_USER=truststeam
ETC=/etc/steam-proxy
APP=/opt/steam-proxy
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\nsetup.sh: %s\n' "$*" >&2; exit 1; }

addr="" rotate=0
for arg in "$@"; do
  case "$arg" in
    --rotate-secret) rotate=1 ;;
    -h | --help) sed -n '2,11p' "$0"; exit 0 ;;
    -*) die "unknown option $arg" ;;
    *) addr="$arg" ;;
  esac
done

[ "$(id -u)" = 0 ] || die "run as root"
[ -f /etc/debian_version ] || die "this script is for Debian or Ubuntu"
[ -f "$HERE/steam-proxy.mjs" ] || die "steam-proxy.mjs must be next to setup.sh"

# The address Steam will see. On Hetzner, OVH and most VPSs the public IPv4 sits on the network interface.
[ -n "$addr" ] || addr="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1) }')"
[[ "$addr" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "could not tell the public IPv4 address; pass it: bash setup.sh <ip>"
case "$addr" in
  10.* | 127.* | 169.254.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*)
    die "$addr is a private address; pass the server's public IPv4: bash setup.sh <ip>" ;;
esac
echo "Public IPv4: $addr"

say "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ca-certificates curl openssl ufw unattended-upgrades
# Security updates install themselves (already the default on Ubuntu).
[ -f /etc/apt/apt.conf.d/20auto-upgrades ] ||
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt 20 ]; then
  candidate="$(apt-cache policy nodejs | awk '/Candidate:/ { print $2 }')"
  candidate="${candidate#*:}"
  if [ "${candidate%%.*}" -ge 20 ] 2>/dev/null; then
    apt-get install -y -q nodejs
  else
    # The distribution's Node is older than 20 (Debian 12, Ubuntu 24.04): NodeSource's LTS packages, signed.
    apt-get install -y -q gnupg
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
    apt-get update -q
    apt-get install -y -q nodejs
  fi
fi
[ "$(node_major)" -ge 20 ] || die "Node 20 or newer could not be installed"
NODE="$(command -v node)"
echo "Node $("$NODE" --version) at $NODE"

say "Service user and program"
id -u "$SERVICE_USER" > /dev/null 2>&1 ||
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SERVICE_USER"
install -d -m 0755 "$APP"
install -m 0644 "$HERE/steam-proxy.mjs" "$APP/steam-proxy.mjs"

say "Secret and certificate"
# Root-only files; systemd hands the service private copies (LoadCredential), so the service user cannot read them here.
install -d -m 0700 "$ETC"
umask 077
if [ ! -s "$ETC/secret" ] || [ "$rotate" = 1 ]; then
  openssl rand -hex 32 > "$ETC/secret.new"
  mv "$ETC/secret.new" "$ETC/secret"
  echo "New secret."
else
  echo "Keeping the secret."
fi
# A new certificate only when there is none, it names another IP or it ends within 30 days. Clients pin it, so a
# new one means a new STEAM_PROXY_CA in Vercel.
cert_ok() {
  openssl x509 -in "$ETC/tls.crt" -noout -checkend 2592000 > /dev/null 2>&1 &&
    openssl x509 -in "$ETC/tls.crt" -noout -ext subjectAltName 2> /dev/null | tr -d ' ' | grep -qxF "IPAddress:$addr"
}
if cert_ok; then
  echo "Keeping the certificate for $addr."
else
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
    -subj "/O=TrustSteam Steam proxy/CN=$addr" -addext "subjectAltName=IP:$addr" \
    -keyout "$ETC/tls.key.new" -out "$ETC/tls.crt.new" 2> /dev/null
  mv "$ETC/tls.key.new" "$ETC/tls.key"
  mv "$ETC/tls.crt.new" "$ETC/tls.crt"
  echo "New certificate for $addr, valid 10 years."
fi
umask 022

say "systemd service"
# MemoryDenyWriteExecute is left out on purpose: Node's JIT compiler needs writable code pages.
cat > "/etc/systemd/system/$SERVICE.service" << EOF
[Unit]
Description=TrustSteam proxy for Steam's partner API
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
Group=$SERVICE_USER
ExecStart=$NODE $APP/steam-proxy.mjs
Environment=PORT=$PORT
LoadCredential=tls.key:$ETC/tls.key
LoadCredential=tls.crt:$ETC/tls.crt
LoadCredential=secret:$ETC/secret
Restart=always
RestartSec=2

NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
UMask=0077
LimitNOFILE=4096
TasksMax=64
MemoryMax=256M

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE" > /dev/null 2>&1
systemctl restart "$SERVICE"

say "Firewall"
# SSH first, so turning the firewall on cannot lock you out.
ssh_port="$(sshd -T 2> /dev/null | awk '$1 == "port" { print $2; exit }')"
ufw allow "${ssh_port:-22}/tcp" > /dev/null
ufw allow "$PORT/tcp" > /dev/null
ufw default deny incoming > /dev/null
ufw default allow outgoing > /dev/null
ufw --force enable > /dev/null
ufw status | sed -n '1,20p'

say "Check"
for _ in $(seq 20); do
  ss -ltnH "sport = :$PORT" | grep -q . && break
  sleep 0.5
done
# Prints the proxy's answer to CONNECT and Steam's HTTP status. The credentials go through a file descriptor, not
# the command line, so other processes cannot read them.
through_proxy() {
  curl -sS -o /dev/null -w '%{http_connect} %{http_code}' --max-time 20 \
    --proxy "https://$addr:$PORT" --proxy-cacert "$ETC/tls.crt" -K <(printf 'proxy-user = "%s"\n' "$1") \
    https://partner.steam-api.com/ 2> /dev/null || true
}
secret="$(cat "$ETC/secret")"
read -r connect steam <<< "$(through_proxy "$PROXY_USER:$secret")"
[ "$connect" = 200 ] || die "the proxy did not open a tunnel (answer: ${connect:-none}). Logs: journalctl -u $SERVICE -n 50"
echo "Tunnel to Steam works (Steam answered HTTP $steam)."
read -r connect _ <<< "$(through_proxy "$PROXY_USER:wrong-secret")"
[ "$connect" = 407 ] || die "the proxy did not refuse a wrong secret (answer: ${connect:-none}). Stop it: systemctl stop $SERVICE"
echo "A wrong secret is refused (407)."

say "Done. Add these three in Vercel (project truststeam, Settings, Environment Variables, Production, Sensitive)"
cat << EOF

STEAM_PROXY_URL
https://$addr:$PORT

STEAM_PROXY_AUTH
$PROXY_USER:$secret

STEAM_PROXY_CA (every line, BEGIN and END included)
$(cat "$ETC/tls.crt")

Then redeploy, check that one sync works, and only then give developers the IP $addr for their key's allow-list.
Logs: journalctl -u $SERVICE -f
EOF
