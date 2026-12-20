#!/usr/bin/env bash
# Installs (user-local):
#   walite       — main app: WhatsApp Web with calls on the system Electron/Chromium runtime
#   walite-lite  — WebKitGTK build, lighter but NO calls (WebKitGTK lacks WebRTC on Arch)
#
# Usage: ./install.sh [--main-only | --lite-only] [--autostart]
#        ./install.sh --uninstall
# Env:   ELECTRON=<binary>  Electron runtime for walite (default: electron41, else electron)
set -euo pipefail

BIN_DIR="${HOME}/.local/bin"
LIB_DIR="${HOME}/.local/lib/walite"
APP_DIR="${HOME}/.local/share/applications"
AUTOSTART_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/autostart"

MAIN_BIN="${BIN_DIR}/walite"
LITE_BIN="${BIN_DIR}/walite-lite"
CHROMIUM_APP="${LIB_DIR}/app"
EXT_LIB="${LIB_DIR}/libwalite_ext.so"
MAIN_DESKTOP="${APP_DIR}/walite.desktop"
LITE_DESKTOP="${APP_DIR}/az.walite.WaLite.desktop"
AUTOSTART_DESKTOP="${AUTOSTART_DIR}/walite.desktop"
ICON_DIR="${HOME}/.local/share/icons/hicolor"

WANT_MAIN=1
WANT_LITE=1
AUTOSTART=0
for arg in "$@"; do
    case "${arg}" in
        --uninstall)
            echo "Uninstalling WaLite..."
            rm -f "${MAIN_BIN}" "${LITE_BIN}" "${EXT_LIB}" "${MAIN_DESKTOP}" "${LITE_DESKTOP}" "${AUTOSTART_DESKTOP}"
            rm -rf "${CHROMIUM_APP}"
            for s in 32 64 128 256 512; do rm -f "${ICON_DIR}/${s}x${s}/apps/walite.png"; done
            rm -f "${ICON_DIR}/scalable/apps/walite.svg"
            rmdir "${LIB_DIR}" 2>/dev/null || true
            echo "Uninstalled. Data preserved: ~/.local/share/walite-chromium, ~/.local/share/walite, ~/.cache/walite"
            exit 0
            ;;
        --main-only) WANT_LITE=0 ;;
        --lite-only) WANT_MAIN=0 ;;
        --autostart) AUTOSTART=1 ;;
        -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown option: ${arg} (see --help)" >&2; exit 1 ;;
    esac
done
if [ "${WANT_MAIN}" = 0 ] && [ "${WANT_LITE}" = 0 ]; then
    echo "--main-only and --lite-only exclude each other" >&2
    exit 1
fi

cd "$(dirname "$0")"

if [ "${WANT_MAIN}" = 1 ]; then
    ELECTRON="${ELECTRON:-}"
    if [ -z "${ELECTRON}" ]; then
        for e in electron41 electron; do
            if command -v "${e}" >/dev/null; then ELECTRON="${e}"; break; fi
        done
    fi
    if [ -z "${ELECTRON}" ] || ! command -v "${ELECTRON}" >/dev/null; then
        echo "Electron runtime not found. Arch: sudo pacman -S electron41" >&2
        echo "Other distros: set ELECTRON=/path/to/electron, or use --lite-only" >&2
        exit 1
    fi
    ELECTRON="$(command -v "${ELECTRON}")"
fi
if [ "${WANT_LITE}" = 1 ]; then
    command -v cargo >/dev/null || { echo "cargo not found (install rust), or use --main-only" >&2; exit 1; }
    echo "Building walite-lite (cargo build --release --workspace)..."
    cargo build --release --workspace
fi

mkdir -p "${BIN_DIR}" "${LIB_DIR}" "${APP_DIR}"
for s in 32 64 128 256 512; do
    install -Dm644 "assets/logo-${s}.png" "${ICON_DIR}/${s}x${s}/apps/walite.png"
done
install -Dm644 assets/logo.svg "${ICON_DIR}/scalable/apps/walite.svg"
gtk-update-icon-cache -q -t "${ICON_DIR}" 2>/dev/null || true

if [ "${WANT_MAIN}" = 1 ]; then
    rm -rf "${CHROMIUM_APP}"
    cp -r chromium-proto "${CHROMIUM_APP}"
    rm -rf "${CHROMIUM_APP}/node_modules"
    cp -r assets "${CHROMIUM_APP}/assets"

    rm -f "${MAIN_BIN}"
    cat > "${MAIN_BIN}" << EOF
#!/bin/sh
exec "${ELECTRON}" "${CHROMIUM_APP}" "\$@"
EOF
    chmod +x "${MAIN_BIN}"

    cat > "${MAIN_DESKTOP}" << 'EOF'
[Desktop Entry]
Name=WaLite
Comment=WhatsApp Web (with calls)
Exec=walite
Icon=walite
Terminal=false
Type=Application
Categories=Network;InstantMessaging;
StartupWMClass=walite
EOF
fi

if [ "${WANT_LITE}" = 1 ]; then
    install -Dm755 target/release/walite "${LITE_BIN}"
    install -Dm644 target/release/libwalite_ext.so "${EXT_LIB}"

    cat > "${LITE_DESKTOP}" << 'EOF'
[Desktop Entry]
Name=WaLite Lite (no calls)
Comment=WhatsApp Web on WebKitGTK, no calls
Exec=walite-lite
Icon=walite
Terminal=false
Type=Application
Categories=Network;InstantMessaging;
StartupWMClass=az.walite.WaLite
EOF
fi

if [ "${AUTOSTART}" = 1 ]; then
    # Start hidden in the tray at login; prefers the main app when installed.
    if [ "${WANT_MAIN}" = 1 ]; then AUTO_EXEC="walite"; else AUTO_EXEC="walite-lite"; fi
    mkdir -p "${AUTOSTART_DIR}"
    cat > "${AUTOSTART_DESKTOP}" << EOF
[Desktop Entry]
Name=WaLite
Comment=Start WaLite hidden in the tray
Exec=env WALITE_HIDDEN=1 ${BIN_DIR}/${AUTO_EXEC}
Icon=walite
Terminal=false
Type=Application
X-GNOME-Autostart-enabled=true
EOF
fi

echo "Installed:"
[ "${WANT_MAIN}" = 1 ] && echo "  ${MAIN_BIN}  (with calls, ${ELECTRON})"
[ "${WANT_LITE}" = 1 ] && echo "  ${LITE_BIN}  (no calls, WebKitGTK)"
[ "${AUTOSTART}" = 1 ] && echo "  ${AUTOSTART_DESKTOP}  (starts hidden at login)"
exit 0
