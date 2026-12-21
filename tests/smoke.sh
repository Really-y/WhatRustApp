#!/usr/bin/env bash
# Runs the real apps headless against web.whatsapp.com (login page, no account
# needed) and checks what unit tests can't: hidden start, tray, call window, screen
# sharing, zoom, downloads, crash recovery. All scenarios run at the same time.
# Not part of CI, because it needs WhatsApp's site.
#
# Usage: ELECTRON=<binary> LITE_BIN=<binary> tests/smoke.sh [SCENARIO...]
#        walite: visible hidden latetray crash       (default when ELECTRON is set)
#        walite-lite: lite-latetray lite-close       (default when LITE_BIN is set)
# Env:   PROFILE=<dir>   profile directory copied into walite's HOME (optional)
#        PY_GI=python3   a Python with PyGObject, for the tray watcher
# Needs: xvfb-run, openbox, xdotool, dbus-run-session, gdbus, Node 22+.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "${HERE}")"
PY_GI="${PY_GI:-python3}"

if [ -z "${SMOKE_SCENARIO:-}" ]; then
    WORK="$(mktemp -d)"
    trap 'rm -rf "${WORK}"' EXIT
    if [ $# -eq 0 ]; then
        [ -z "${ELECTRON:-}" ] || set -- visible hidden latetray crash
        [ -z "${LITE_BIN:-}" ] || set -- "$@" lite-latetray lite-close
        [ $# -gt 0 ] || { echo "set ELECTRON and/or LITE_BIN" >&2; exit 1; }
    fi
    PORT=9222
    PIDS=()
    for s in "$@"; do
        PORT=$((PORT + 1))
        mkdir -p "${WORK}/${s}"
        [ -z "${PROFILE:-}" ] || [[ "${s}" == lite-* ]] || cp -r "${PROFILE}/." "${WORK}/${s}/"
        SMOKE_SCENARIO="${s}" SMOKE_PORT="${PORT}" SMOKE_HOME="${WORK}/${s}" \
            xvfb-run -a -s "-screen 0 1280x900x24" dbus-run-session -- "$0" >"${WORK}/${s}.log" 2>&1 &
        PIDS+=($!)
    done
    FAILED=0
    i=0
    for s in "$@"; do
        if wait "${PIDS[${i}]}"; then echo "PASS ${s}"; else echo "FAIL ${s}"; FAILED=1; cat "${WORK}/${s}.log"; fi
        grep '^  ' "${WORK}/${s}.log" || true
        i=$((i + 1))
    done
    exit "${FAILED}"
fi

# One scenario, on its own display, D-Bus session and HOME.
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT
openbox >/dev/null 2>&1 &
watcher() { "${PY_GI}" "${ROOT}/bench/sni-watcher.py" "${SMOKE_HOME}/items" >/dev/null 2>&1 & }
late_watcher() { (sleep 8; exec "${PY_GI}" "${ROOT}/bench/sni-watcher.py" "${SMOKE_HOME}/items") >/dev/null 2>&1 & }

if [[ "${SMOKE_SCENARIO}" == lite-* ]]; then
    [ "${SMOKE_SCENARIO}" = lite-close ] || late_watcher
    HOME="${SMOKE_HOME}" XDG_DATA_HOME="${SMOKE_HOME}/data" XDG_CACHE_HOME="${SMOKE_HOME}/cache" \
        "${LITE_BIN:?set LITE_BIN to a walite-lite binary}" >"${SMOKE_HOME}/app.log" 2>&1 &
    PID=$!
    sleep 4
    if [ "${SMOKE_SCENARIO}" = lite-close ]; then
        # Without a tray nothing could bring a hidden window back, so closing quits.
        xdotool search --sync --onlyvisible --name WhatsApp windowactivate --sync
        xdotool key alt+F4 # sent as real key press, so the window manager handles it
        for _ in $(seq 20); do
            kill -0 "${PID}" 2>/dev/null || { echo "  ok closing the window without a tray quits"; exit 0; }
            sleep 0.5
        done
    else
        for _ in $(seq 40); do
            [ ! -s "${SMOKE_HOME}/items" ] || { echo "  ok the tray icon registers when the panel starts later"; exit 0; }
            sleep 0.5
        done
    fi
    echo "failed; app log:"; cat "${SMOKE_HOME}/app.log"; exit 1
fi

APP="${ROOT}/chromium-proto"
case "${SMOKE_SCENARIO}" in
    hidden) export WALITE_HIDDEN=1; watcher ;;
    latetray) late_watcher ;;
    crash) APP="${HERE}/smoke-crash"; watcher ;;
    *) watcher ;;
esac
sleep 1
HOME="${SMOKE_HOME}" "${ELECTRON:?set ELECTRON to an Electron binary}" --no-sandbox --remote-debugging-port="${SMOKE_PORT}" "${APP}" >"${SMOKE_HOME}/app.log" 2>&1 &
SMOKE_APP_PID=$!
export SMOKE_APP_PID
RC=0
node "${HERE}/smoke.mjs" || RC=$?
kill "${SMOKE_APP_PID}" 2>/dev/null || true
[ "${RC}" = 0 ] || { echo "--- app log"; cat "${SMOKE_HOME}/app.log"; }
exit "${RC}"
