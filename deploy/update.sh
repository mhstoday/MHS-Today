#!/bin/bash
# Installs the newest MHS Today release (vX.Y.Z) from GitHub, restarts the service and checks
# /api/health; if the new release doesn't come up healthy, it goes back to the one before (and checks
# that one too). Run it from a timer or by hand, as root. See DOCS.md, "Hosting on your own server".
#
#   /etc/mhs-today/repo   owner/name of the GitHub repository (one line), so a moved repo is a one-line change
#   /etc/mhs-today/env    the app's settings (PORT is read from it for the health check)
#   /etc/mhs-today/hold   if this file exists, nothing is updated
#   /opt/mhs-today/releases/vX.Y.Z   each downloaded release; /opt/mhs-today/current points at the live one
#   /opt/mhs-today/good   the release that last passed the health check on this server
#   /opt/mhs-today/failed the release that failed it here: skipped until a newer one comes out (delete
#                         the file to try it again)
#
# A stopped service (a standby copy) only downloads the release and keeps running nothing new: its
# `current` stays where it was. Once it runs (it was promoted), the next run installs the release with
# the same health check and rollback as anywhere else, and a release it is already on but never saw pass
# is checked too. So a standby never starts a release no server has checked.
set -euo pipefail
ROOT=${MHS_ROOT:-/opt/mhs-today}
CONF=${MHS_CONF:-/etc/mhs-today}
SERVICE=${MHS_SERVICE:-mhs-today}
[ -e "$CONF/hold" ] && { echo "updates are on hold ($CONF/hold)"; exit 0; }
mkdir -p "$ROOT/releases"
# one run at a time (the timer and a run by hand would otherwise unpack into the same folder)
exec 9>"$ROOT/.update.lock"
flock -n 9 || { echo "another update is already running"; exit 0; }

REPO=$(tr -d '[:space:]' < "$CONF/repo")
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "bad repository name in $CONF/repo"; exit 1; }
PORT=$(sed -n 's/^PORT=//p' "$CONF/env" | tail -1); PORT=${PORT:-8080}
TAG_RE='^v[0-9]+\.[0-9]+\.[0-9]+$'

TAG=$(curl -fsS "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -1)
[[ "$TAG" =~ $TAG_RE ]] || { echo "unexpected release tag '$TAG'"; exit 1; }
CUR=none
[ -L "$ROOT/current" ] && CUR=$(basename "$(readlink -f "$ROOT/current")")
# a tag kept in $ROOT/good or $ROOT/failed (nothing if the file is missing or holds something else)
marker() {
  local v=
  [ -f "$ROOT/$1" ] && v=$(tr -d '[:space:]' < "$ROOT/$1")
  if [[ "$v" =~ $TAG_RE ]]; then echo "$v"; fi
}
# the releases folder's complete vX.Y.Z releases, oldest first, except $1
releases() {
  local d
  for d in "$ROOT"/releases/v*; do
    d=${d##*/}
    if [[ "$d" =~ $TAG_RE ]] && [ "$d" != "${1:-}" ] && [ -f "$ROOT/releases/$d/server.js" ]; then echo "$d"; fi
  done | sort -V
}
GOOD=$(marker good)
FAILED=$(marker failed)

# a stopped service is a standby copy; "activating" is a service that is (re)starting
RUNNING=no
if systemctl is-active --quiet "$SERVICE"; then RUNNING=yes
elif [ "$(systemctl is-active "$SERVICE" 2>/dev/null || true)" = activating ]; then RUNNING=yes; fi

# downloads a release into releases/vX.Y.Z (once: a folder there is always complete)
fetch() {
  local new="$ROOT/releases/$1"
  [ -f "$new/server.js" ] && return 0
  rm -rf "$new.tmp"; mkdir -p "$new.tmp"
  curl -fsSL "https://github.com/$REPO/archive/refs/tags/$1.tar.gz" | tar -xz --strip-components=1 -C "$new.tmp"
  [ -f "$new.tmp/server.js" ] || { echo "$1 has no server.js"; rm -rf "$new.tmp"; exit 1; }
  chmod -R u+rwX,go+rX "$new.tmp"
  rm -rf "$new"; mv "$new.tmp" "$new"
}
swap() { ln -sfn "$ROOT/releases/$1" "$ROOT/current.new" && mv -T "$ROOT/current.new" "$ROOT/current"; }
# up to a minute for /api/health to answer with this version
healthy() {
  local body
  for _ in $(seq 1 30); do
    sleep 2
    # not piped into grep -q: with pipefail, grep stopping early could fail curl and so the check
    if body=$(curl -fsS "http://127.0.0.1:$PORT/api/health") && grep -Eq "\"version\": *\"${1#v}\"" <<< "$body"; then return 0; fi
  done
  return 1
}
# keeps the three newest releases, plus the live one and the last good one
prune() {
  local keep d
  keep=$(releases | tail -3)
  keep=$(printf '%s\n%s\n%s\n' "$keep" "$(basename "$(readlink -f "$ROOT/current")")" "$(marker good)")
  for d in "$ROOT"/releases/v*; do
    [ -e "$d" ] || continue
    grep -qxF "${d##*/}" <<< "$keep" || rm -rf "$d"
  done
}
# $1 failed the health check: never again here, and back to the release that last passed (or the newest other one)
reject() {
  echo "$1" > "$ROOT/failed"
  local back=$GOOD
  if [ -z "$back" ] || [ "$back" = "$1" ] || [ ! -f "$ROOT/releases/$back/server.js" ]; then
    back=$(releases "$1" | tail -1)
  fi
  if [ -z "$back" ]; then echo "$1 did not come up healthy and there is no other release to go back to"; exit 1; fi
  echo "$1 did not come up healthy; going back to $back"
  swap "$back"
  systemctl restart "$SERVICE"
  if healthy "$back"; then echo "$back is running and healthy again"; echo "$back" > "$ROOT/good"
  else echo "$back did not come up healthy either: $SERVICE needs a look"; fi
  exit 1
}

if [ "$RUNNING" = no ]; then
  if [ "$CUR" = none ]; then # the first install: there is nothing else to start
    fetch "$TAG"; swap "$TAG"
    echo "installed $TAG ($SERVICE is not running)"; exit 0
  fi
  if [ "$CUR" = "$TAG" ] || [ "$FAILED" = "$TAG" ] || [ -f "$ROOT/releases/$TAG/server.js" ]; then exit 0; fi
  fetch "$TAG"; prune
  echo "downloaded $TAG; $SERVICE is not running, so it stays on $CUR until it runs and $TAG passes the health check"
  exit 0
fi

if [ "$CUR" = "$TAG" ]; then
  [ "$GOOD" = "$TAG" ] && exit 0
  # running a release this server never saw pass (a standby that was promoted, or the first run of this script)
  if healthy "$TAG"; then echo "$TAG" > "$ROOT/good"; rm -f "$ROOT/failed"; echo "$TAG is healthy"; exit 0; fi
  reject "$TAG"
fi
[ "$FAILED" = "$TAG" ] && { echo "$TAG failed its health check here; staying on $CUR until a newer release"; exit 0; }

fetch "$TAG"
swap "$TAG"
systemctl restart "$SERVICE"
if healthy "$TAG"; then
  echo "$TAG" > "$ROOT/good"; rm -f "$ROOT/failed"
  echo "updated $CUR -> $TAG"
  prune
  exit 0
fi
reject "$TAG"
