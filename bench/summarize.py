#!/usr/bin/env python3
"""Median PSS per (flavour, label, phase) from bench/scenario.sh output.

Usage: python3 bench/summarize.py RESULTS.jsonl [--procs]
--procs also prints the median per process type.
When the samples carry CPU time (bench/mem.py does), it also prints the CPU the
app used between its first and last hidden sample, as % of one core.
"""
import json
import statistics
import sys
from collections import defaultdict


def main():
    path = sys.argv[1]
    show_procs = "--procs" in sys.argv
    runs = defaultdict(list)
    order = []
    hidden = defaultdict(list)  # (flavour, label) -> one list of hidden samples per run
    for line in open(path):
        d = json.loads(line)
        if d["phase"] == "visible":
            hidden[(d["flavour"], d["label"])].append([])
        elif d["phase"].startswith("hidden") and hidden[(d["flavour"], d["label"])]:
            hidden[(d["flavour"], d["label"])][-1].append(d)
        key = (d["flavour"], d["label"], d["phase"])
        if key not in runs:
            order.append(key)
        runs[key].append(d)
    print(f"{'flavour':<9}{'label':<22}{'phase':<14}{'n':>3}{'PSS MB':>9}{'range':>12}{'heap MB':>9}")
    for key in order:
        rows = runs[key]
        pss = [r["snap"]["total_pss"] for r in rows]
        anon = [r["snap"]["total_anon"] for r in rows]
        rng = f"{min(pss)}-{max(pss)}"
        print(f"{key[0]:<9}{key[1]:<22}{key[2]:<14}{len(rows):>3}{statistics.median(pss):>9.0f}"
              f"{rng:>12}{statistics.median(anon):>9.0f}")
        if show_procs:
            per = defaultdict(list)
            for r in rows:
                agg = defaultdict(int)
                for p in r["snap"]["procs"]:
                    agg[p["label"]] += p["pss"]
                for k, v in agg.items():
                    per[k].append(v)
            for k, v in sorted(per.items(), key=lambda kv: -statistics.median(kv[1])):
                print(f"{'':<45}{k:<24}{statistics.median(v):>6.0f} (n={len(v)})")
    rates = {}
    for key, per_run in hidden.items():
        vals = []
        for samples in per_run:
            s = [x for x in samples if "total_cpu" in x["snap"]]
            if len(s) >= 2 and s[-1]["t"] > s[0]["t"]:
                vals.append(100 * (s[-1]["snap"]["total_cpu"] - s[0]["snap"]["total_cpu"])
                            / (s[-1]["t"] - s[0]["t"]))
        if vals:
            rates[key] = vals
    if rates:
        print(f"\n{'flavour':<9}{'label':<22}{'CPU while hidden, % of one core':>34}")
        for key, vals in rates.items():
            print(f"{key[0]:<9}{key[1]:<22}{statistics.median(vals):>8.2f}"
                  f"  (n={len(vals)}, {min(vals):.2f}-{max(vals):.2f})")


if __name__ == "__main__":
    main()
