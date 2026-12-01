#!/usr/bin/env bash
# Installs or updates the server on a Debian/Ubuntu VPS behind Caddy.
# Run from a checkout of this repo:  sudo ./deploy/install.sh mcp.example.com
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR=/opt/mcp-demo
ENV_FILE=/etc/mcp-demo.env
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

if [[ $EUID -ne 0 ]]; then echo "Run as root (sudo)." >&2; exit 1; fi
if [[ -z "$DOMAIN" ]]; then echo "Usage: sudo $0 <domain>" >&2; exit 1; fi

echo "==> Node.js 22"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
    apt-get update
    apt-get install -y ca-certificates curl gnupg
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
fi

echo "==> Caddy"
if ! command -v caddy >/dev/null; then
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update
    apt-get install -y caddy
fi

echo "==> Service user"
id mcp-demo >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin mcp-demo

echo "==> Build in $APP_DIR"
mkdir -p "$APP_DIR"
cp -r "$SRC_DIR"/{package.json,package-lock.json,tsconfig.json,src} "$APP_DIR"/
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build
npm prune --omit=dev

echo "==> Config"
if [[ ! -f "$ENV_FILE" ]]; then
    sed "s/mcp.example.com/$DOMAIN/" "$SRC_DIR/deploy/mcp-demo.env.example" > "$ENV_FILE"
    chmod 640 "$ENV_FILE"
    chgrp mcp-demo "$ENV_FILE"
fi

cat > /usr/local/bin/mcp-demo-keys <<WRAPPER
#!/usr/bin/env bash
# Key admin as the service user, so the database files keep the right owner.
exec sudo -u mcp-demo env MCP_DB_PATH=/var/lib/mcp-demo/demo.db node $APP_DIR/dist/cli.js "\$@"
WRAPPER
chmod 755 /usr/local/bin/mcp-demo-keys

echo "==> systemd"
cp "$SRC_DIR/deploy/mcp-demo.service" /etc/systemd/system/mcp-demo.service
systemctl daemon-reload
systemctl enable mcp-demo
systemctl restart mcp-demo

echo "==> Caddy site"
mkdir -p /etc/caddy/sites /var/log/caddy
sed "s/mcp.example.com/$DOMAIN/" "$SRC_DIR/deploy/Caddyfile" > /etc/caddy/sites/mcp-demo.caddy
grep -q '^import sites/\*' /etc/caddy/Caddyfile || echo 'import sites/*.caddy' >> /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy

echo "==> Health check"
for _ in $(seq 1 10); do
    if curl -fs -H "Host: $DOMAIN" http://127.0.0.1:3000/healthz; then
        echo
        echo "Done. Create a key with: sudo mcp-demo-keys create --name <name>"
        echo "Endpoint: https://$DOMAIN/mcp"
        exit 0
    fi
    sleep 1
done
echo "Service did not answer /healthz. Check: journalctl -u mcp-demo -n 50" >&2
exit 1
