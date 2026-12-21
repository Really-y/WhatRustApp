#!/bin/sh
# Runs WaLite on the newest Electron installed on the system (electron45, electron44,
# ..., or plain electron). It is looked up on every start, so a distro upgrade that
# replaces one version with the next doesn't break the launcher.
#
# Usage: launch.sh [--which] [Electron arguments]     --which only prints the runtime
# Env:   ELECTRON=<binary>   use this runtime instead
set -eu

find_electron() {
    best=0
    found=""
    old_ifs="${IFS}"
    IFS=:
    for dir in ${PATH}; do
        for f in "${dir}"/electron[0-9]*; do
            n="${f##*/electron}"
            case "${n}" in *[!0-9]*) continue ;; esac
            if [ -x "${f}" ] && [ "${n}" -gt "${best}" ]; then
                best="${n}"
                found="${f}"
            fi
        done
    done
    IFS="${old_ifs}"
    [ -n "${found}" ] || found="$(command -v electron || true)"
    printf '%s' "${found}"
}

bin="${ELECTRON:-}"
[ -n "${bin}" ] || bin="$(find_electron)"
if [ -z "${bin}" ] || ! command -v "${bin}" >/dev/null; then
    echo "walite: Electron not found${bin:+ (${bin})}. Arch: sudo pacman -S electron; or set ELECTRON=/path/to/electron" >&2
    exit 1
fi
if [ "${1:-}" = --which ]; then
    command -v "${bin}"
    exit 0
fi
exec "${bin}" "$(dirname "$0")" "$@"
