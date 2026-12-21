#!/usr/bin/env bash
# Headless memory scenario for one app run, on a private Xvfb display and D-Bus
# session with a window manager and a tray watcher, so hiding goes through the
# app's real tray-click path:
#   start visible -> wait -> sample "visible" -> click tray (hide) ->
#   sample at each hidden offset -> click tray (show) -> sample "shown".
# Appends one JSON line per sample to OUT.
#
# Usage: bench/scenario.sh electron|lite OUT.jsonl [LABEL]
# Env:   PROFILE=<dir>      HOME for the run (copy a warmed profile here first)
#        ELECTRON=<binary>  Electron runtime (electron flavour)
#        ELECTRON_ARGS      extra Electron/Chromium switches
#        APP_DIR            Electron app directory (default: chromium-proto)
#        LITE_BIN           walite-lite binary (default: target/release/walite)
#        VISIBLE_S=90  HIDDEN_AT="60 180"  SHOWN_S=20
#        PY_GI=python3      a Python with PyGObject, for the tray watcher
# Needs: xvfb-run, openbox, xdotool, gdbus, dbus-run-session.
set -euo pipefail

FLAVOUR="$1"; OUT="$2"; LABEL="${3:-run}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "${HERE}")"

if [ -z "${WALITE_BENCH_INNER:-}" ]; then
    export WALITE_BENCH_INNER=1
    exec xvfb-run -a -s "-screen 0 1280x900x24" dbus-run-session -- "$0" "$@"
fi

PROFILE="${PROFILE:?set PROFILE to a profile directory}"
VISIBLE_S="${VISIBLE_S:-90}"
HIDDEN_AT="${HIDDEN_AT:-60 180}"
SHOWN_S="${SHOWN_S:-20}"
PY_GI="${PY_GI:-python3}"
APP_DIR="${APP_DIR:-${ROOT}/chromium-proto}"
LITE_BIN="${LITE_BIN:-${ROOT}/target/release/walite}"
WORK="$(mktemp -d)"; echo "work dir: ${WORK}" >&2
trap 'kill $(jobs -p) 2>/dev/null; wait 2>/dev/null; [ -n "${KEEP_WORK:-}" ] || rm -rf "${WORK}"' EXIT

openbox >/dev/null 2>&1 &
"${PY_GI}" "${HERE}/sni-watcher.py" "${WORK}/items" >/dev/null 2>&1 &
sleep 2

case "${FLAVOUR}" in
    electron)
        # shellcheck disable=SC2086
        HOME="${PROFILE}" WALITE_METRICS="${WORK}/metrics.json" \
            "${ELECTRON:?set ELECTRON}" --no-sandbox ${ELECTRON_ARGS:-} "${APP_DIR}" \
            >"${WORK}/app.log" 2>&1 &
        MATCH="${APP_DIR}"
        ;;
    lite)
        HOME="${PROFILE}" XDG_DATA_HOME="${PROFILE}/.local/share" XDG_CACHE_HOME="${PROFILE}/.cache" \
            "${LITE_BIN}" >"${WORK}/app.log" 2>&1 &
        MATCH='walite'
        ;;
    *) echo "flavour must be electron or lite" >&2; exit 1 ;;
esac
APP_PID=$!
START=$(date +%s)

sample() {
    local phase="$1" snap visible
    snap="$(python3 "${HERE}/mem.py" --json --match "${MATCH}" --metrics "${WORK}/metrics.json")"
    visible="$( (xdotool search --onlyvisible --name 'WhatsApp' 2>/dev/null || true) | wc -l)"
    printf '{"flavour":"%s","label":"%s","phase":"%s","at":"%s","t":%d,"visible_windows":%d,"snap":%s}\n' \
        "${FLAVOUR}" "${LABEL}" "${phase}" "$(date -u +%FT%TZ)" "$(( $(date +%s) - START ))" "${visible}" "${snap}" >> "${OUT}"
    echo "  ${LABEL} ${phase}: $(echo "${snap}" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["total_pss"], "MB PSS,", d["total_anon"], "MB heap")') (windows visible: ${visible})"
}

click_tray() {
    local bus path
    read -r bus path < <(tail -1 "${WORK}/items")
    gdbus call --session --dest "${bus}" --object-path "${path}" \
        --method org.kde.StatusNotifierItem.Activate 0 0 >/dev/null
}

sleep "${VISIBLE_S}"
[ -s "${WORK}/items" ] || { echo "app registered no tray icon" >&2; cat "${WORK}/app.log" >&2; exit 1; }
sample visible
click_tray
prev=0
for at in ${HIDDEN_AT}; do
    sleep $(( at - prev )); prev=${at}
    sample "hidden+${at}s"
done
click_tray
sleep "${SHOWN_S}"
sample shown
kill "${APP_PID}" 2>/dev/null || true
