#!/usr/bin/env bash
#
# Maintenance mode for ogawifi.online: nginx answers every request with the
# "back shortly" page and a 503, while the app behind it keeps running. Routers
# are unaffected: connected customers stay online and existing codes still log
# in, because routers check those themselves. Only buying and dashboards pause.
# Knomad Pay webhooks get the 503 and retry later; payment-reconcile catches
# anything still missed. See vps/maintenance/README.md.
#
# Usage (from the repo root):
#   npm run maintenance -- install   # once, and after changing vps/maintenance/*
#   npm run maintenance -- on
#   npm run maintenance -- off
#   npm run maintenance -- status
#
# on/off only create or delete a flag file: no reload, instant, and safe to
# repeat. install is the only step that changes nginx's configuration, and it
# backs the site file up and refuses to reload unless `nginx -t` passes.
#
set -euo pipefail

KEY="${SSH_KEY:-$HOME/.ssh/ssh-key-2026-06-06.key}"
HOST="${VPS_HOST:-ubuntu@193.123.183.184}"
DIR="/var/www/hotspot-maintenance"
SNIPPET="/etc/nginx/snippets/hotspot-maintenance.conf"
SITE="/etc/nginx/sites-available/hotspot-mgt-ssl"
INCLUDE="include snippets/hotspot-maintenance.conf;"

remote() { ssh -i "$KEY" -o ConnectTimeout=15 "$HOST" "$@"; }

# What the outside world sees, not what the box thinks.
public_status() { curl -s -o /dev/null -w "%{http_code}" --max-time 15 https://ogawifi.online/; }

case "${1:-}" in
  install)
    [ -f vps/maintenance/index.html ] || { echo "Run from the repo root." >&2; exit 1; }
    remote "sudo mkdir -p $DIR"
    remote "sudo tee $DIR/index.html >/dev/null" < vps/maintenance/index.html
    remote "sudo tee $SNIPPET >/dev/null" < vps/maintenance/hotspot-maintenance.conf
    remote bash -s <<EOF
set -euo pipefail
if ! sudo grep -qF '$INCLUDE' $SITE; then
  backup=$SITE.bak-\$(date +%Y%m%d%H%M%S)
  sudo cp $SITE \$backup
  # Once, straight after server_name, inside the 443 server block.
  sudo sed -i '0,/^\(\s*\)server_name .*;/s##&\n\1$INCLUDE#' $SITE
  if ! sudo nginx -t 2>/dev/null; then
    sudo cp \$backup $SITE
    echo "nginx -t failed: site file restored from \$backup, nothing reloaded." >&2
    sudo nginx -t || true
    exit 1
  fi
  echo "Include added (backup: \$backup)."
else
  sudo nginx -t 2>/dev/null || { echo "nginx -t fails: not reloading." >&2; sudo nginx -t; exit 1; }
  echo "Include already present."
fi
sudo systemctl reload nginx
EOF
    echo "Installed. Maintenance is $(remote "[ -f $DIR/ON ] && echo ON || echo off"); ogawifi.online answers $(public_status)."
    ;;
  on)
    remote "sudo test -f $SNIPPET && sudo grep -qF '$INCLUDE' $SITE" \
      || { echo "Not installed: run 'npm run maintenance -- install' first." >&2; exit 1; }
    remote "sudo touch $DIR/ON"
    code=$(public_status)
    echo "Maintenance ON. ogawifi.online answers $code."
    [ "$code" = "503" ] || { echo "Expected 503: check the include in $SITE." >&2; exit 1; }
    ;;
  off)
    remote "sudo rm -f $DIR/ON"
    echo "Maintenance off. ogawifi.online answers $(public_status)."
    ;;
  status)
    echo "Maintenance is $(remote "[ -f $DIR/ON ] && echo ON || echo off"); ogawifi.online answers $(public_status)."
    ;;
  *)
    echo "Usage: npm run maintenance -- install|on|off|status" >&2
    exit 1
    ;;
esac
