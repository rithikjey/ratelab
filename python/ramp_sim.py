"""
ramp_sim.py - a reusable production-ramp simulator for defense & aerospace lines
==============================================================================
One engine, any line. The product, stations, routing and "what-if" scenarios
all live in a JSON config file, so the same code models a drone line, a
missile all-up-round line, an aerostructure cell, a munitions plant, etc.

Building blocks a config can use
--------------------------------
  station      n parallel machines/benches/technicians, triangular time (min, mode, max)
  + mtbf/mttr  random breakdowns (hours)
  + batch      batch process: waits for a full load (cure oven, autoclave, heat treat)
  + yield      inspection/test with first-pass yield; failures go to `on_fail`
               (a rework station) and come back for a retest
  + manual     time follows a learning curve when the config turns learning on
  parallel     subassemblies built at the same time that must all finish before
               the next step (an assembly join)
  shortages    supply disruptions that idle the stations they block
  scenarios    dotted-key overrides of the baseline, e.g. "stations.Test.n": 3

Usage
-----
  pip install simpy
  python ramp_sim.py configs/small_uas.json
  python ramp_sim.py configs/missile_aur.json --reps 20 --csv results.csv
  python ramp_sim.py configs/*.json

All example numbers are fictional placeholders. Replace them with your own
assumptions from public sources and cite each one.
"""
import argparse
import copy
import csv
import glob
import json
import math
import random
import statistics
import sys

import simpy

T95 = {2: 12.706, 3: 4.303, 4: 3.182, 5: 2.776, 6: 2.571, 7: 2.447, 8: 2.365,
       9: 2.306, 10: 2.262, 15: 2.145, 20: 2.093, 30: 2.045}


# ---------------------------------------------------------------------------
# Config helpers
# ---------------------------------------------------------------------------
def apply_changes(base, changes):
    cfg = copy.deepcopy(base)
    for key, value in changes.items():
        *path, last = key.split(".")
        target = cfg
        for p in path:
            if isinstance(target, list):
                target = target[int(p)]               # e.g. "shortages.0.mtbf_h"
            elif p in target:
                target = target[p]
            else:
                raise KeyError(f"Scenario key '{key}': '{p}' not found in config")
        if isinstance(target, list):
            target[int(last)] = value
        else:
            target[last] = value
    return cfg


def stations_in(steps):
    for step in steps:
        if isinstance(step, str):
            yield step
        else:
            for branch in step["parallel"]:
                yield from stations_in(branch)


WEB_ONLY = ("products", "mix_batch")
WEB_ONLY_STATION = ("setup_min", "move_min", "buffer", "fail_back_to")


def web_only_features(cfg):
    used = [k for k in WEB_ONLY if cfg.get(k)]
    cal = cfg.get("calendar") or {}
    if cal.get("absenteeism_pct") or cal.get("shift_staffing") or cal.get("overtime_hours_per_day"):
        used.append("staffing/absenteeism/overtime")
    for s in cfg["stations"].values():
        used += [k for k in WEB_ONLY_STATION if s.get(k) and k not in used]
    return used


def validate(cfg):
    st = cfg["stations"]
    for s in stations_in(cfg["routing"]):
        if s not in st:
            raise ValueError(f"Routing uses unknown station '{s}'")
    for s, p in st.items():
        if "yield" in p and p.get("on_fail") not in st:
            raise ValueError(f"Station '{s}' has a yield but no valid on_fail station")
        if p.get("batch", 1) > cfg["wip_cap"]:
            raise ValueError(f"Station '{s}': batch size exceeds wip_cap (would deadlock)")
    for sh in cfg.get("shortages", []):
        for s in sh["blocks"]:
            if s not in st:
                raise ValueError(f"Shortage '{sh['name']}' blocks unknown station '{s}'")


# ---------------------------------------------------------------------------
# Model
# ---------------------------------------------------------------------------
class Line:
    def __init__(self, env, cfg, rng):
        self.env, self.cfg, self.rng = env, cfg, rng
        self.st = cfg["stations"]
        self.min_per_day = cfg["hours_per_day"] * 60
        self.min_per_month = cfg["days_per_month"] * self.min_per_day
        self.warmup = cfg.get("warmup_days", 2) * self.min_per_day
        self.months = cfg.get("months", 1)

        self.wip = simpy.Resource(env, capacity=cfg["wip_cap"])
        self.res, self.batch_q = {}, {}
        self.busy = {s: 0.0 for s in self.st}
        self.down = {s: 0.0 for s in self.st}
        self.done = {s: 0 for s in self.st}
        self.blocked = {s: 0 for s in self.st}     # active shortages blocking s
        self.good_by_month = [0] * self.months
        self.flow_times, self.fails = [], 0

        for s, p in self.st.items():
            self.res[s] = simpy.PriorityResource(env, capacity=p["n"])
            if "mtbf" in p:
                for _ in range(p["n"]):
                    env.process(self.breakdowns(s, p))
            if p.get("batch", 1) > 1:
                self.batch_q[s] = simpy.Store(env)
                for _ in range(p["n"]):
                    env.process(self.batch_server(s, p))
        for sh in cfg.get("shortages", []):
            env.process(self.shortage(sh))

    # --- helpers -----------------------------------------------------------
    def counting(self):
        return self.env.now >= self.warmup

    def ptime(self, s):
        lo, mode, hi = self.st[s]["t"]
        t = self.rng.triangular(lo, hi, mode)
        lc = self.cfg.get("learning")
        if lc and self.st[s].get("manual"):
            k = self.done[s] / self.st[s]["n"] + 1           # units per worker so far
            t *= max(1.0, lc["first_unit_factor"] * k ** math.log2(lc["rate"]))
        return t

    # --- background processes ---------------------------------------------
    def breakdowns(self, s, p):
        while True:
            yield self.env.timeout(self.rng.expovariate(1 / (p["mtbf"] * 60)))
            with self.res[s].request(priority=0) as req:          # jumps the queue
                yield req
                d = self.rng.expovariate(1 / (p["mttr"] * 60))
                yield self.env.timeout(d)
                if self.counting():
                    self.down[s] += d

    def shortage(self, sh):
        while True:
            yield self.env.timeout(self.rng.expovariate(1 / (sh["mtbf_h"] * 60)))
            for s in sh["blocks"]:
                self.blocked[s] += 1
            yield self.env.timeout(self.rng.expovariate(1 / (sh["dur_h"] * 60)))
            for s in sh["blocks"]:
                self.blocked[s] -= 1

    def batch_server(self, s, p):
        while True:
            load = []
            for _ in range(p["batch"]):
                load.append((yield self.batch_q[s].get()))
            with self.res[s].request(priority=1) as req:
                yield req
                t = self.ptime(s)
                yield self.env.timeout(t)
                self.done[s] += 1
                if self.counting():
                    self.busy[s] += t
            for ev in load:
                ev.succeed()

    # --- unit flow -----------------------------------------------------------
    def process_once(self, s):
        if s in self.batch_q:
            ev = self.env.event()
            yield self.batch_q[s].put(ev)
            yield ev
            return
        with self.res[s].request(priority=1) as req:
            yield req
            while self.blocked[s]:                 # station idle: parts missing
                yield self.env.timeout(5)
            t = self.ptime(s)
            yield self.env.timeout(t)
            self.done[s] += 1
            if self.counting():
                self.busy[s] += t

    def visit(self, s):
        p = self.st[s]
        while True:
            yield from self.process_once(s)
            if "yield" not in p or self.rng.random() < p["yield"]:
                return
            if self.counting():
                self.fails += 1
            yield from self.visit(p["on_fail"])

    def run_steps(self, steps):
        for step in steps:
            if isinstance(step, str):
                yield from self.visit(step)
            else:
                branches = [self.env.process(self.run_steps(b)) for b in step["parallel"]]
                yield simpy.AllOf(self.env, branches)

    def unit(self):
        with self.wip.request() as token:
            yield token
            start = self.env.now
            yield from self.run_steps(self.cfg["routing"])
            if self.counting():
                m = min(int(self.env.now // self.min_per_month), self.months - 1)
                self.good_by_month[m] += 1
                self.flow_times.append(self.env.now - start)

    def release(self):
        while True:
            while len(self.wip.queue) > 5:
                yield self.env.timeout(5)
            self.env.process(self.unit())
            yield self.env.timeout(1)


def run_once(cfg, seed):
    env = simpy.Environment()
    line = Line(env, cfg, random.Random(seed))
    env.process(line.release())
    horizon = line.months * line.min_per_month
    env.run(until=horizon)
    measured = horizon - line.warmup
    util = {s: (line.busy[s] + line.down[s]) / (measured * p["n"])
            for s, p in cfg["stations"].items()}
    wd = cfg.get("warmup_days", 2)
    scale = [cfg["days_per_month"] / (cfg["days_per_month"] - wd)] + [1.0] * (line.months - 1)
    return {"per_month": [g * k for g, k in zip(line.good_by_month, scale)],
            "util": util,
            "flow_h": statistics.mean(line.flow_times) / 60 if line.flow_times else 0.0}


# ---------------------------------------------------------------------------
# Experiments + report
# ---------------------------------------------------------------------------
def ci95(values):
    m = statistics.mean(values)
    if len(values) < 2:
        return m, 0.0
    t = T95.get(len(values), 1.96)
    return m, t * statistics.stdev(values) / len(values) ** 0.5


def evaluate(cfg, reps):
    runs = [run_once(cfg, seed) for seed in range(reps)]
    util = {s: statistics.mean(r["util"][s] for r in runs) for s in cfg["stations"]}
    months = [ci95([r["per_month"][m] for r in runs]) for m in range(cfg.get("months", 1))]
    return {"months": months, "util": util,
            "flow_h": statistics.mean(r["flow_h"] for r in runs),
            "bottleneck": max(util, key=util.get)}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("configs", nargs="+", help="JSON config file(s); wildcards OK")
    ap.add_argument("--reps", type=int, default=10, help="replications per scenario")
    ap.add_argument("--csv", help="write results to this CSV file")
    args = ap.parse_args()

    paths = [p for pat in args.configs for p in (glob.glob(pat) or [pat])]
    rows = []
    for path in paths:
        with open(path) as f:
            base = json.load(f)
        target = base.get("target_per_month")
        print(f"\n{'=' * 78}\n{base['line']}\n{base.get('description', '')}\n{'=' * 78}")
        extra = web_only_features(base)
        if extra:
            print("NOTE: this line uses " + ", ".join(extra) + ", which only the web engine "
                  "(web/index.html, web/engine.js) models. These results leave them out.")
        for sc in base.get("scenarios", [{"name": "Baseline", "changes": {}}]):
            cfg = apply_changes(base, sc.get("changes", {}))
            validate(cfg)
            r = evaluate(cfg, args.reps)
            print(f"\n--- {sc['name']} ---")
            for i, (rate, half) in enumerate(r["months"]):
                tag = f"Month {i + 1}: " if len(r["months"]) > 1 else ""
                pct = f"  ({rate / target:4.0%} of target {target})" if target else ""
                print(f"  {tag}{rate:7.1f} +/- {half:5.1f} good units/month{pct}")
                rows.append({"line": base["line"], "scenario": sc["name"], "month": i + 1,
                             "units_per_month": round(rate, 1), "ci95": round(half, 1),
                             "bottleneck": r["bottleneck"], "flow_h": round(r["flow_h"], 1),
                             **{f"util_{s}": round(u, 3) for s, u in r["util"].items()}})
            top = sorted(r["util"].items(), key=lambda kv: -kv[1])[:3]
            print(f"  Flow time {r['flow_h']:.1f} h | busiest: " +
                  ", ".join(f"{s} {u:.0%}" for s, u in top))
            print(f"  Bottleneck: {r['bottleneck']}")

    if args.csv:
        keys = sorted({k for row in rows for k in row}, key=lambda k: (k.startswith("util_"), k))
        with open(args.csv, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=keys)
            w.writeheader()
            w.writerows(rows)
        print(f"\nWrote {len(rows)} rows to {args.csv}")


if __name__ == "__main__":
    sys.exit(main())
