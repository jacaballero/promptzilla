#!/usr/bin/env python3
"""Filter an event log exported by xapi_to_pm.py before drawing DFGs.

By default, every game is cut at its first "completed serious-game" event: the
events logged afterwards (background prompt evaluations, opening the survey,
downloading the report, "start again") are dropped, so the graph ends where the
game does. Games without that event (abandoned ones) are kept whole.

Events are matched by verb, optionally followed by the object type, e.g.
"evaluated" or "exited:dialog-tree" (verb and object_type columns of the log).

Usage:
  docker compose run --rm filter --input tpi/events.csv [options]
      [--keep-after-end]          do not cut games at "completed"
      [--only-completed]          drop games that were not completed
      [--min-events N]            drop games with fewer than N events (after filtering)
      [--drop VERB[:TYPE]] ...    drop these events (repeatable)
      [--keep VERB[:TYPE]] ...    keep only these events (repeatable); the
                                  first and last events of each game are kept
                                  too unless --no-bounds is given
      [--no-bounds]               with --keep, do not keep the start/end events
      [--output FILE]             default: <input>_filtered.csv

Example, help-seeking view used in the paper (submissions and tutor answers):
  docker compose run --rm filter --input tpi/events.csv \\
      --keep answered:question --keep received:ai-tutor --output tpi/help.csv
  docker compose run --rm dfg --input tpi/help.csv --activity fine --out-dir tpi

Relative paths are inside analytics/out/. Output is a CSV with the same columns,
which dfg.py accepts as --input.
"""

import argparse
import os
import sys

import pandas as pd

CASE = "case:concept:name"
TIMESTAMP = "time:timestamp"
GAME = "serious-game"


def matcher(specs):
    """Boolean mask builder for a list of "verb" / "verb:object_type" specs."""
    pairs = []
    for spec in specs:
        verb, _, otype = spec.partition(":")
        if not verb:
            sys.exit(f"Bad event spec {spec!r} (use VERB or VERB:OBJECT_TYPE).")
        pairs.append((verb, otype or None))

    def mask(df):
        m = pd.Series(False, index=df.index)
        for verb, otype in pairs:
            hit = df["verb"] == verb
            if otype:
                hit &= df["object_type"] == otype
            m |= hit
        return m
    return mask


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", default="events.csv", help="CSV log from xapi_to_pm.py")
    ap.add_argument("--output", help="output CSV (default: <input>_filtered.csv)")
    ap.add_argument("--keep-after-end", action="store_true",
                    help="keep events logged after the game was completed")
    ap.add_argument("--only-completed", action="store_true", help="drop games that were not completed")
    ap.add_argument("--min-events", type=int, default=0, help="drop games with fewer events (after filtering)")
    ap.add_argument("--drop", action="append", default=[], metavar="VERB[:TYPE]", help="drop these events")
    ap.add_argument("--keep", action="append", default=[], metavar="VERB[:TYPE]", help="keep only these events")
    ap.add_argument("--no-bounds", action="store_true",
                    help="with --keep, do not also keep each game's initialized/completed/abandoned events")
    args = ap.parse_args()

    if not os.path.exists(args.input):
        sys.exit(f"Input not found: {args.input}")
    if not args.input.lower().endswith(".csv"):
        sys.exit("Only .csv input is supported (use the events.csv from xapi_to_pm.py).")
    df = pd.read_csv(args.input, dtype=str, keep_default_na=False)
    missing = {CASE, TIMESTAMP, "verb", "object_type", "seq"} - set(df.columns)
    if missing:
        sys.exit(f"Columns missing from the log: {', '.join(sorted(missing))}")
    n_cases, n_events = df[CASE].nunique(), len(df)

    # Order each game as the game logged it (seq), timestamp as a tiebreaker.
    df["_seq"] = pd.to_numeric(df["seq"], errors="coerce")
    df["_ts"] = pd.to_datetime(df[TIMESTAMP], utc=True, format="ISO8601")
    df = df.sort_values([CASE, "_seq", "_ts"], kind="stable").reset_index(drop=True)
    df["_pos"] = df.groupby(CASE).cumcount()

    completed = (df["verb"] == "completed") & (df["object_type"] == GAME)
    end_pos = df[completed].groupby(CASE)["_pos"].min()
    if args.only_completed:
        df = df[df[CASE].isin(end_pos.index)]
    if not args.keep_after_end:
        limit = df[CASE].map(end_pos)
        df = df[limit.isna() | (df["_pos"] <= limit)]

    if args.drop:
        df = df[~matcher(args.drop)(df)]
    if args.keep:
        keep = matcher(args.keep)(df)
        if not args.no_bounds:
            keep |= (df["object_type"] == GAME) & df["verb"].isin(["initialized", "completed", "abandoned"])
        df = df[keep]

    if args.min_events:
        sizes = df.groupby(CASE)[CASE].transform("size")
        df = df[sizes >= args.min_events]

    if df.empty:
        sys.exit("No events left after filtering.")
    out = args.output or f"{os.path.splitext(args.input)[0]}_filtered.csv"
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    df.drop(columns=["_seq", "_ts", "_pos"]).to_csv(out, index=False)
    print(f"{n_cases} cases, {n_events} events -> {df[CASE].nunique()} cases, {len(df)} events -> {out}")


if __name__ == "__main__":
    main()
