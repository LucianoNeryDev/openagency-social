#!/bin/sh
# Virtual display, VNC on loopback only (password required), noVNC on loopback,
# then the runner. A person reaches noVNC through
# an SSH forward; nothing here is exposed beyond the host.
set -eu
: "${RUNNER_VNC_PASSWORD:?RUNNER_VNC_PASSWORD is required}"
umask 077
vnc_dir=$(mktemp -d)
x11vnc -storepasswd "$RUNNER_VNC_PASSWORD" "$vnc_dir/passwd" >/dev/null 2>&1
unset RUNNER_VNC_PASSWORD
# Host networking shares X's abstract sockets with the host, so the display
# number must not collide with any display on the host.
export DISPLAY="${RUNNER_DISPLAY:-:47}"
start_display() {
  Xvfb "$DISPLAY" -screen 0 1280x860x24 -nolisten tcp &
  display_pid=$!
}
start_display
# On a busy disk the display takes many seconds, and right after a restart the
# previous container may still hold its number or the VNC port. Giving up at
# the first try ended the container without a word in its log.
# x11vnc walks every possible file descriptor; under the container's ~1e9
# open-file limit it spins at full CPU and never accepts a connection.
tries=0
until (ulimit -n 4096 && exec x11vnc -display "$DISPLAY" -localhost -rfbport "${RUNNER_VNC_PORT:-5930}" -rfbauth "$vnc_dir/passwd" -forever -shared -quiet -bg -o /dev/null); do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then
    echo "runner-entrypoint: the screen did not start: display $DISPLAY or VNC port ${RUNNER_VNC_PORT:-5930} is not available" >&2
    exit 1
  fi
  sleep 1
  kill -0 "$display_pid" 2>/dev/null || start_display
done
websockify --web /usr/share/novnc "127.0.0.1:${RUNNER_NOVNC_PORT:-6080}" "127.0.0.1:${RUNNER_VNC_PORT:-5930}" >/dev/null 2>&1 &
# One runner at a time on the data directory: the runner clears the locks a
# killed Chromium left in the profiles, which must never be a live one's. The
# lock is held by file descriptor 9, which the runner and its Chromium inherit,
# and ends with the last of them.
data_dir="${RUNNER_DATA_DIR:-/var/lib/openagency-social-runner}"
exec 9>"$data_dir/.runner.lock"
if ! flock --exclusive --wait 60 9; then
  echo "runner-entrypoint: another runner still uses $data_dir" >&2
  exit 1
fi
exec node dist/runner/main.js
