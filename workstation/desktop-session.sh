#!/bin/sh
# Xvfb + openbox + AT-SPI をコンテナの中で動かし続ける。制御は docker exec の agent.mjs。
set -u
export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-pwuser}"
mkdir -p "$XDG_RUNTIME_DIR" /tmp/worldsim-desktop
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true

Xvfb "$DISPLAY" -screen 0 1280x800x24 >/tmp/worldsim-desktop/xvfb.log 2>&1 &
XVFB_PID=$!
openbox >/tmp/worldsim-desktop/openbox.log 2>&1 &
OPENBOX_PID=$!

if command -v dbus-launch >/dev/null 2>&1; then
  eval "$(dbus-launch --sh-syntax)"
  export DBUS_SESSION_BUS_ADDRESS DBUS_SESSION_BUS_PID
  printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" > /tmp/worldsim-desktop/dbus-address
fi
at-spi-bus-launcher --launch-immediately >/tmp/worldsim-desktop/atspi.log 2>&1 &
ATSPI_PID=$!

cleanup() {
  kill "$ATSPI_PID" "$OPENBOX_PID" "$XVFB_PID" 2>/dev/null || true
  [ -n "${DBUS_SESSION_BUS_PID:-}" ] && kill "$DBUS_SESSION_BUS_PID" 2>/dev/null || true
}
trap cleanup TERM INT
printf 'ready\n' > /tmp/worldsim-desktop/ready
wait
