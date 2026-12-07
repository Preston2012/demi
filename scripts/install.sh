#!/usr/bin/env bash
set -euo pipefail

# Demiurge install script.
# Single-command setup for a fresh Linux host with systemd.
#
# Supported images (Hetzner's three common ones): Ubuntu 22.04, Ubuntu 24.04,
# Debian 12. Other systemd distros are likely fine but untested.
#
# Idempotent: safe to re-run on an existing install (won't overwrite keys
# unless FORCE_REINSTALL=1 is passed).

# ===== Defaults (override via env) =====
SERVICE_USER="${DEMIURGE_SERVICE_USER:-demiurge}"
KEY_DIR="${DEMIURGE_KEY_DIR:-/etc/demiurge/keys}"
DATA_DIR="${DEMIURGE_DATA_DIR:-/var/lib/demiurge}"
LOG_DIR="${DEMIURGE_LOG_DIR:-/var/log/demiurge}"
INSTALL_DIR="${DEMIURGE_INSTALL_DIR:-/usr/local/lib/demiurge}"
ENV_FILE="${DEMIURGE_ENV_FILE:-/etc/demiurge/demiurge.env}"
NODE_BIN="$(command -v node || echo /usr/bin/node)"
ENGINE_PORT="${DEMIURGE_PORT:-3100}"
RECOVERY_BUNDLE_PATH="${DEMIURGE_RECOVERY_BUNDLE_PATH:-}"  # operator-supplied destination

# ===== Pre-flight checks =====
echo "[1/8] Pre-flight checks..."

if [[ $EUID -ne 0 ]]; then
  echo "ERROR: install.sh must be run as root (use sudo)." >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "ERROR: systemd not available. install.sh assumes systemd-managed host." >&2
  exit 1
fi

NODE_VERSION=$(node --version 2>/dev/null || echo "missing")
if [[ "$NODE_VERSION" == "missing" ]]; then
  echo "ERROR: Node.js not installed. Install Node 24.7+ first." >&2
  exit 1
fi
# Parse major.minor and verify >= 24.7
NODE_MAJOR=$(echo "$NODE_VERSION" | sed 's/^v//' | cut -d. -f1)
NODE_MINOR=$(echo "$NODE_VERSION" | sed 's/^v//' | cut -d. -f2)
if [[ "$NODE_MAJOR" -lt 24 ]] || { [[ "$NODE_MAJOR" -eq 24 ]] && [[ "$NODE_MINOR" -lt 7 ]]; }; then
  echo "ERROR: Node $NODE_VERSION is too old. Need 24.7+." >&2
  exit 1
fi

if ss -tlnp 2>/dev/null | grep -q ":$ENGINE_PORT "; then
  echo "ERROR: port $ENGINE_PORT already in use." >&2
  exit 1
fi

if [[ -d "$KEY_DIR" ]] && [[ -z "${FORCE_REINSTALL:-}" ]]; then
  echo "ERROR: $KEY_DIR already exists. Pass FORCE_REINSTALL=1 to overwrite (DESTRUCTIVE)." >&2
  exit 1
fi

DISK_FREE_MB=$(df -BM "${DATA_DIR%/*}" | awk 'NR==2 {gsub("M","",$4); print $4}')
if [[ "$DISK_FREE_MB" -lt 500 ]]; then
  echo "ERROR: less than 500MB free at ${DATA_DIR%/*}." >&2
  exit 1
fi

echo "  OK: Node $NODE_VERSION, systemd present, port $ENGINE_PORT free, disk OK."

# ===== Service user =====
echo "[2/8] Service user..."

if id "$SERVICE_USER" >/dev/null 2>&1; then
  echo "  OK: user $SERVICE_USER already exists, reusing."
else
  useradd --system --shell /usr/sbin/nologin --home-dir "$DATA_DIR" --create-home "$SERVICE_USER"
  echo "  OK: created $SERVICE_USER."
fi

# ===== Directories =====
echo "[3/8] Directories..."

mkdir -p "$KEY_DIR" "$DATA_DIR" "$LOG_DIR"
chown -R "$SERVICE_USER:$SERVICE_USER" "$KEY_DIR" "$DATA_DIR" "$LOG_DIR"
chmod 700 "$KEY_DIR"
chmod 750 "$DATA_DIR" "$LOG_DIR"

echo "  OK: $KEY_DIR (0700), $DATA_DIR (0750), $LOG_DIR (0750)."

# S291 / F-007: rotate the engine's log stream. Before this the unit appended
# to engine.log forever with no size cap and no rotation, and nothing in an
# erasure reaches a log file. See systemd/demiurge.logrotate for what the
# stream may contain and what stays the operator's.
LOGROTATE_SRC="$(dirname "$0")/../systemd/demiurge.logrotate"
if [ -f "$LOGROTATE_SRC" ] && [ -d /etc/logrotate.d ]; then
  sed -e "s|__LOG_DIR__|$LOG_DIR|g" -e "s|__SERVICE_USER__|$SERVICE_USER|g" \
    "$LOGROTATE_SRC" > /etc/logrotate.d/demiurge
  chmod 644 /etc/logrotate.d/demiurge
  echo "  OK: /etc/logrotate.d/demiurge (daily, 14 kept)."
else
  # Named rather than skipped in silence. An absent rotation reads exactly like
  # one that is installed and working until the disk fills.
  echo "  WARN: logrotate config NOT installed (no /etc/logrotate.d or missing $LOGROTATE_SRC)."
  echo "        $LOG_DIR/engine.log will grow without bound. Install rotation by hand."
fi

# ===== Key generation (calls install-vault.sh from W4.5) =====
echo "[4/8] Generate master keys..."

if [[ -x "$(dirname "$0")/install-vault.sh" ]] || [[ -f "$(dirname "$0")/install-vault.sh" ]]; then
  DEMIURGE_KEY_DIR="$KEY_DIR" \
    bash "$(dirname "$0")/install-vault.sh"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$KEY_DIR"
else
  # Inline fallback if install-vault.sh not adjacent.
  for keyname in db vault audit; do
    openssl rand 32 > "$KEY_DIR/$keyname.key"
    chown "$SERVICE_USER:$SERVICE_USER" "$KEY_DIR/$keyname.key"
    chmod 600 "$KEY_DIR/$keyname.key"
  done
fi

echo "  OK: db.key, vault.key, audit.key generated and owned by $SERVICE_USER."

# ===== Recovery bundle (the one prompt) =====
echo "[5/8] Recovery bundle..."

if [[ -z "$RECOVERY_BUNDLE_PATH" ]]; then
  echo ""
  echo "  You will now be prompted for a recovery passphrase."
  echo "  This passphrase encrypts a bundle containing your master keys."
  echo "  If you lose both your server AND this passphrase, your data is unrecoverable."
  echo "  Recommended: use a password manager. 4+ random words from EFF wordlist is strong enough."
  echo ""
  read -rp "  Where should the recovery bundle be written? (e.g. /mnt/usb/host.demiurge-recovery): " RECOVERY_BUNDLE_PATH
fi

# Call the Node CLI to write the bundle (TS impl in src/cli/rebundle.ts handles
# scrypt + AES-GCM + bundle format).
sudo -u "$SERVICE_USER" "$NODE_BIN" "$INSTALL_DIR/dist/cli/rebundle.js" \
  --bundle-path "$RECOVERY_BUNDLE_PATH" \
  --key-dir "$KEY_DIR" \
  --mode initial-install

echo "  OK: recovery bundle written to $RECOVERY_BUNDLE_PATH."

# ===== Engine binary install =====
echo "[6/8] Engine binary..."

# S93 (A27): this used to run `npm install -g demiurge@latest`, as root, from
# the public registry. The package is not published under that name, so the
# command either failed or executed whoever owned it. Install from the source
# tree the operator supplied instead. SOURCE_DIR defaults to the checkout this
# script is running from.
SOURCE_DIR="${DEMIURGE_SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

if [[ ! -f "$SOURCE_DIR/package.json" ]]; then
  echo "ERROR: no package.json at $SOURCE_DIR. Set DEMIURGE_SOURCE_DIR to the Demiurge checkout." >&2
  exit 1
fi

echo "  Building from $SOURCE_DIR ..."
( cd "$SOURCE_DIR" && npm ci --ignore-scripts && npm rebuild better-sqlite3-multiple-ciphers && npm run build ) 2>&1 | tail -3

mkdir -p "$INSTALL_DIR"
cp -a "$SOURCE_DIR/dist" "$SOURCE_DIR/node_modules" "$SOURCE_DIR/package.json" "$INSTALL_DIR/"
chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"

if [[ ! -f "$INSTALL_DIR/dist/index.js" ]]; then
  echo "ERROR: build produced no $INSTALL_DIR/dist/index.js." >&2
  exit 1
fi

printf '#!/usr/bin/env bash\nexec %s %s/dist/cli/index.js "$@"\n' "$NODE_BIN" "$INSTALL_DIR" > /usr/local/bin/demiurge
chmod 755 /usr/local/bin/demiurge
echo "  OK: engine at $INSTALL_DIR, CLI shim at /usr/local/bin/demiurge."

# ===== Engine secrets =====
# Both are required for a production boot and neither can live in the unit as
# an Environment= line, because `systemctl show` prints those to any local user.
if [[ -f "$ENV_FILE" ]] && [[ -z "${FORCE_REINSTALL:-}" ]]; then
  echo "  OK: $ENV_FILE already exists, reusing."
else
  mkdir -p "$(dirname "$ENV_FILE")"
  install -m 600 -o "$SERVICE_USER" -g "$SERVICE_USER" /dev/null "$ENV_FILE"
  {
    echo "DEMIURGE_API_KEY=$(openssl rand -hex 32)"
    # od, not xxd: xxd ships with vim-common and is absent on minimal images.
    echo "DEMIURGE_DB_KEY=$(od -An -v -tx1 "$KEY_DIR/db.key" | tr -d ' \n')"
    echo "DEMIURGE_PORT=$ENGINE_PORT"
  } > "$ENV_FILE"
  echo "  OK: $ENV_FILE written (0600, $SERVICE_USER)."
fi

# ===== Initialize DBs =====
echo "[7/8] Initialize encrypted databases..."

sudo -u "$SERVICE_USER" \
  DEMIURGE_KEY_DIR="$KEY_DIR" \
  DEMIURGE_DATA_DIR="$DATA_DIR" \
  VAULT_ENABLED=true \
  VAULT_DB_ENCRYPTION_ENABLED=true \
  demiurge --init

echo "  OK: encrypted DBs initialized at $DATA_DIR."

# ===== systemd unit =====
echo "[8/8] systemd unit..."

cat > /etc/systemd/system/demiurge.service <<EOF
[Unit]
Description=Demiurge memory engine
After=network.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
Environment=DEMIURGE_KEY_DIR=$KEY_DIR
Environment=DEMIURGE_DATA_DIR=$DATA_DIR
Environment=DEMIURGE_LOG_DIR=$LOG_DIR
Environment=VAULT_ENABLED=true
Environment=VAULT_DB_ENCRYPTION_ENABLED=true
Environment=VAULT_EXTRACTION_DETECTION_ENABLED=true
Environment=VAULT_INJECTION_DETECTION_ENABLED=true
Environment=NODE_ENV=production
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $INSTALL_DIR/dist/index.js
Restart=on-failure
RestartSec=5
StandardOutput=append:$LOG_DIR/engine.log
StandardError=append:$LOG_DIR/engine.err.log

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable demiurge.service
systemctl start demiurge.service

# S93: is-active alone reads true during a Restart=on-failure loop, so it
# cannot tell a running engine from one crashing every 5 seconds. Ask the
# engine. /api/v1/health is the auth-exempt probe (src/rest/routes.ts).
HEALTHY=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 2
  # node, not curl: node is already a hard requirement checked above, curl is
  # not. Same probe the Dockerfile HEALTHCHECK uses.
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:$ENGINE_PORT/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
done

if [[ -z "$HEALTHY" ]]; then
  echo "  ERROR: demiurge.service never answered /api/v1/health on port $ENGINE_PORT." >&2
  echo "         systemctl status: $(systemctl is-active demiurge.service)" >&2
  echo "         Logs: $LOG_DIR/engine.err.log" >&2
  exit 1
fi
echo "  OK: demiurge.service active and answering /api/v1/health."


echo ""
echo "==========================================="
echo "  Demiurge install complete."
echo "==========================================="
echo ""
echo "  Service user:          $SERVICE_USER"
echo "  Keys:                  $KEY_DIR (root-readable, $SERVICE_USER-owned, 0600)"
echo "  Data:                  $DATA_DIR"
echo "  Logs:                  $LOG_DIR"
echo "  Recovery bundle:       $RECOVERY_BUNDLE_PATH"
echo "  systemd unit:          demiurge.service (enabled, started)"
echo ""
echo "  WRITE DOWN THE RECOVERY PASSPHRASE NOW IF YOU HAVEN'T."
echo "  Lost passphrase + lost keys = lost data. By design."
echo ""
echo "  Next steps:"
echo "    - Verify the engine is healthy:  curl http://localhost:$ENGINE_PORT/api/v1/health"
echo "    - Configure backups:             demiurge-restore --help"
echo "    - Generate handover document:    demiurge-handover --help"
echo ""
