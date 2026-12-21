#!/usr/bin/env python3
"""Memory snapshot of running WaLite processes (both flavours).

Reads PSS (proportional set size: shared pages split between the processes
that map them) and its anonymous part (heap) from /proc/<pid>/smaps_rollup for
every process of the app, plus the CPU time it has used so far (user + system,
seconds; diff two snapshots for CPU use over an interval), and labels each one:
  walite (Electron):  browser, renderer, gpu-process, utility:<service>, zygote
  walite-lite:        ui, web, network, gpu

Usage:
  python3 bench/mem.py                 # table of all WaLite processes
  python3 bench/mem.py --json          # one JSON line (for scripts)
  python3 bench/mem.py --metrics FILE  # Electron: label processes using the
                                       # file written by WALITE_METRICS=FILE
Standard library only; Linux only.
"""
import argparse
import json
import os
import re

TICK = os.sysconf("SC_CLK_TCK")
APP_EXE = re.compile(r"^(electron\d*|walite(-lite)?|WebKit\w*Process)$")
LITE_LABELS = {
    "WebKitWebProcess": "web",
    "WebKitNetworkProcess": "network",
    "WebKitGPUProcess": "gpu",
}


def read(path, binary=False):
    try:
        with open(path, "rb" if binary else "r") as f:
            return f.read()
    except OSError:
        return None


def processes():
    procs = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        pid = int(d)
        try:
            exe = os.path.basename(os.readlink(f"/proc/{pid}/exe"))
        except OSError:
            continue
        stat = read(f"/proc/{pid}/stat")
        cmd = read(f"/proc/{pid}/cmdline", binary=True)
        if not stat or cmd is None:
            continue
        fields = stat.rsplit(")", 1)[1].split()  # fields[n - 3] is field n of proc(5)
        ppid = int(fields[1])
        cpu = (int(fields[11]) + int(fields[12])) / TICK  # utime + stime
        procs[pid] = {"pid": pid, "ppid": ppid, "cpu": cpu, "exe": exe.replace(" (deleted)", ""),
                      "cmd": cmd.replace(b"\0", b" ").decode(errors="replace")}
    return procs


def smaps(pid):
    data = read(f"/proc/{pid}/smaps_rollup")
    if not data:
        return None
    vals = {}
    for line in data.splitlines():
        m = re.match(r"^(\w+):\s+(\d+) kB", line)
        if m:
            vals[m.group(1)] = int(m.group(2))
    return vals


def app_trees(procs, match):
    """Root processes of WaLite (app exe whose parent is not an app exe) plus
    all their descendants that are app executables."""
    is_app = {pid for pid, p in procs.items() if APP_EXE.match(p["exe"])}
    roots = [pid for pid in is_app
             if procs.get(procs[pid]["ppid"], {}).get("pid") not in is_app
             and re.search(match, procs[pid]["cmd"] + " " + procs[pid]["exe"])]
    children = {}
    for pid, p in procs.items():
        children.setdefault(p["ppid"], []).append(pid)
    out = []
    for root in roots:
        stack = [root]
        while stack:
            pid = stack.pop()
            if pid in is_app:
                out.append(pid)
            stack.extend(children.get(pid, []))
    return out


def label(p, metrics):
    if p["pid"] in metrics:
        m = metrics[p["pid"]]
        t = m.get("type", "?").lower()
        if t == "utility" and m.get("serviceName"):
            return "utility:" + m["serviceName"].split(".")[0]
        if t == "tab":
            return "renderer:page" if m.get("role") == "page" else "renderer:other"
        return {"gpu": "gpu-process"}.get(t, t)
    if p["exe"] in LITE_LABELS:
        return LITE_LABELS[p["exe"]]
    if p["exe"].startswith("walite"):
        return "ui"
    m = re.search(r"--type=([\w-]+)", p["cmd"])
    if not m:
        return "browser"
    return m.group(1) + ("" if "--utility-sub-type" not in p["cmd"] else
                         ":" + re.search(r"--utility-sub-type=([\w.]+)", p["cmd"]).group(1).split(".")[0])


def snapshot(match=r"walite|chromium-proto", metrics_file=None):
    metrics = {}
    if metrics_file:
        try:
            metrics = {m["pid"]: m for m in json.loads(read(metrics_file) or "[]")}
        except ValueError:
            pass
    procs = processes()
    rows = []
    for pid in app_trees(procs, match):
        s = smaps(pid)
        if s is None:
            continue
        rows.append({"pid": pid, "label": label(procs[pid], metrics),
                     "pss": s.get("Pss", 0) // 1024, "anon": s.get("Pss_Anon", 0) // 1024,
                     "cpu": round(procs[pid]["cpu"], 2)})
    rows.sort(key=lambda r: -r["pss"])
    return {"total_pss": sum(r["pss"] for r in rows),
            "total_anon": sum(r["anon"] for r in rows),
            "total_cpu": round(sum(r["cpu"] for r in rows), 2), "procs": rows}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--metrics", help="Electron metrics file (WALITE_METRICS)")
    ap.add_argument("--match", default=r"walite|chromium-proto",
                    help="regex the app's root command line must match")
    a = ap.parse_args()
    snap = snapshot(a.match, a.metrics)
    if a.json:
        print(json.dumps(snap))
        return
    print(f"{'process':<28}{'pid':>8}{'PSS MB':>9}{'heap MB':>9}{'CPU s':>9}")
    for r in snap["procs"]:
        print(f"{r['label']:<28}{r['pid']:>8}{r['pss']:>9}{r['anon']:>9}{r['cpu']:>9.1f}")
    print(f"{'total':<36}{snap['total_pss']:>9}{snap['total_anon']:>9}{snap['total_cpu']:>9.1f}")


if __name__ == "__main__":
    main()
