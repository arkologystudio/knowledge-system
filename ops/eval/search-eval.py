#!/usr/bin/env python3
"""Fixed-set retrieval eval for a deployed knowledge-system brain.

Runs every query in an eval-set JSON through `gbrain call query` on the host
(the same handleToolCall dispatch the MCP `query` tool uses), dedupes the
returned chunks to page grain, and scores where the expected page lands.

Reports hit@1 / hit@3 / hit@5 and MRR (reciprocal rank of the first expected
page; 0 when absent from the returned list), overall and per category.

The eval set is deliberately NOT in this repo: it is derived from a private
wiki. Keep it next to the brain (kb-vps: /root/search-eval/search-eval-set.json).

Eval-set shape:
  {"source": "default",
   "cases": [{"id": "t01", "category": "exact_title",
              "query": "...", "expect": ["canonical/slug", "also/acceptable"]}]}

Usage (from a workstation with the ssh alias):
  ops/eval/search-eval.py --host kb-vps --set /root/search-eval/search-eval-set.json \
      --label before --out before.json
  ops/eval/search-eval.py --compare before.json after.json

The cache is bypassed (use_cache=false) so a semantic-cache hit cannot hide a
ranking change. No other knob is overridden: the brain's configured search
mode applies, exactly as it does for remote MCP callers. Pass --knobs '{...}'
to merge extra per-call params (e.g. metadata_boost_gate) for an A/B.

Env: the remote side sources /etc/gbrain/gbrain.env then query-embed.env (the
query-time embedder drop-in the HTTP service uses). No secret is printed.
"""
import argparse
import json
import shlex
import subprocess
import sys

REMOTE_ENV = (
    "set -a; . /etc/gbrain/gbrain.env; "
    "[ -f /etc/gbrain/query-embed.env ] && . /etc/gbrain/query-embed.env; set +a; cd /root"
)


def run_remote(host, eval_set_path, knobs):
    """One ssh round-trip: a python driver on the host runs every case."""
    driver = r'''
import json, subprocess, sys
es = json.load(open(sys.argv[1]))
knobs = json.loads(sys.argv[2])
src = es.get("source", "default")
for c in es["cases"]:
    params = {"query": c["query"], "use_cache": False, **knobs}
    p = subprocess.run(["gbrain", "call", "--source", src, "query", json.dumps(params)],
                       capture_output=True, text=True, timeout=300)
    try:
        rows = json.loads(p.stdout)
        err = None
    except Exception:
        rows, err = [], (p.stderr or p.stdout)[-400:]
    slugs = []
    for r in rows if isinstance(rows, list) else []:
        s = r.get("slug")
        if s and s not in slugs:
            slugs.append(s)
    print(json.dumps({"id": c["id"], "slugs": slugs, "chunks": len(rows) if isinstance(rows, list) else 0, "error": err}), flush=True)
'''
    cmd = (
        f"{REMOTE_ENV}; python3 -c {shlex.quote(driver)} "
        f"{shlex.quote(eval_set_path)} {shlex.quote(json.dumps(knobs))}"
    )
    out = subprocess.run(["ssh", host, cmd], capture_output=True, text=True, check=True).stdout
    return [json.loads(l) for l in out.splitlines() if l.startswith("{")]


def fetch_set(host, path):
    out = subprocess.run(["ssh", host, f"cat {shlex.quote(path)}"], capture_output=True, text=True, check=True).stdout
    return json.loads(out)


def score(cases, results):
    by_id = {r["id"]: r for r in results}
    rows = []
    for c in cases:
        r = by_id.get(c["id"], {"slugs": [], "error": "missing"})
        rank = next((i + 1 for i, s in enumerate(r["slugs"]) if s in c["expect"]), None)
        rows.append({"id": c["id"], "category": c["category"], "query": c["query"],
                     "rank": rank, "top3": r["slugs"][:3], "returned": len(r["slugs"]),
                     "error": r.get("error")})
    return rows


def aggregate(rows):
    def agg(rs):
        n = len(rs) or 1
        return {
            "n": len(rs),
            "hit@1": sum(1 for r in rs if r["rank"] and r["rank"] <= 1) / n,
            "hit@3": sum(1 for r in rs if r["rank"] and r["rank"] <= 3) / n,
            "hit@5": sum(1 for r in rs if r["rank"] and r["rank"] <= 5) / n,
            "mrr": sum(1 / r["rank"] for r in rs if r["rank"]) / n,
        }
    out = {"all": agg(rows)}
    for cat in sorted({r["category"] for r in rows}):
        out[cat] = agg([r for r in rows if r["category"] == cat])
    return out


def fmt_table(aggs, labels):
    lines = ["| slice | n | " + " | ".join(f"{l} hit@1 | {l} hit@3 | {l} hit@5 | {l} MRR" for l in labels) + " |"]
    lines.append("|" + "---|" * (2 + 4 * len(labels)))
    for k in aggs[0]:
        cells = []
        for a in aggs:
            m = a[k]
            cells += [f"{m['hit@1']:.2f}", f"{m['hit@3']:.2f}", f"{m['hit@5']:.2f}", f"{m['mrr']:.3f}"]
        lines.append(f"| {k} | {aggs[0][k]['n']} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="kb-vps")
    ap.add_argument("--set", default="/root/search-eval/search-eval-set.json", help="eval-set path ON THE HOST")
    ap.add_argument("--label", default="run")
    ap.add_argument("--knobs", default="{}", help="extra per-call query params as JSON")
    ap.add_argument("--out")
    ap.add_argument("--compare", nargs=2, metavar=("BEFORE", "AFTER"))
    a = ap.parse_args()

    if a.compare:
        b, c = (json.load(open(p)) for p in a.compare)
        print(fmt_table([b["aggregate"], c["aggregate"]], [b["label"], c["label"]]))
        print()
        brank = {r["id"]: r["rank"] for r in b["rows"]}
        print("| id | category | before | after | change |")
        print("|---|---|---|---|---|")
        for r in c["rows"]:
            x, y = brank.get(r["id"]), r["rank"]
            rr = lambda v: (1 / v) if v else 0
            ch = "same" if x == y else ("better" if rr(y) > rr(x) else "WORSE")
            print(f"| {r['id']} | {r['category']} | {x or '-'} | {y or '-'} | {ch} |")
        return

    es = fetch_set(a.host, a.set)
    results = run_remote(a.host, a.set, json.loads(a.knobs))
    rows = score(es["cases"], results)
    agg = aggregate(rows)
    rec = {"label": a.label, "knobs": json.loads(a.knobs), "aggregate": agg, "rows": rows}
    if a.out:
        json.dump(rec, open(a.out, "w"), indent=2)
    print(fmt_table([agg], [a.label]))
    errs = [r for r in rows if r["error"]]
    if errs:
        print(f"\n{len(errs)} case(s) errored: " + ", ".join(r["id"] for r in errs), file=sys.stderr)


if __name__ == "__main__":
    main()
