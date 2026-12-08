# Search eval: upstream ranking port (PR #63), kb-vps, 2026-12-08

> **In short.** On a fixed 40-query set, the port is neutral-to-better: MRR
> 0.936 → 0.944, hit@3 0.93 → 0.95. One query got better (rank 6 → 1), one got
> slightly worse (rank 1 → 2), 38 did not move. The heavily-linked concept title
> query that prompted this check is unchanged at rank 9. The port does not fix it.

## Setup

- **Before:** `master` @ 5a7f599 (v0.43.0.29). **After:** `port/upstream-critical-fixes` @ 6b0877f (v0.43.0.30).
- Same box, same index (wiki commit d590576, no content change between runs), same config (no `search.*` overrides; reranker off).
- Runner: `ops/eval/search-eval.py`. Each query goes through `gbrain call query`, the same dispatch the MCP `query` tool uses, with `use_cache=false`. Results are deduped to page grain.
- Eval set: 40 cases (12 exact title, 7 paraphrase, 10 question, 11 hub-vs-concept, which is a short name where a heavily-linked concept page competes with the hubs that link to it). It is derived from the private wiki, so it lives on the box (`/root/search-eval/search-eval-set.json`) and not in this public repo.
- Determinism: two baseline runs gave identical rankings for every case.

## Results

| slice | n | before hit@1 | before hit@3 | before hit@5 | before MRR | after hit@1 | after hit@3 | after hit@5 | after MRR |
|---|---|---|---|---|---|---|---|---|---|
| all | 40 | 0.93 | 0.93 | 0.93 | 0.936 | 0.93 | 0.95 | 0.95 | 0.944 |
| exact_title | 12 | 0.92 | 0.92 | 0.92 | 0.931 | 0.92 | 0.92 | 0.92 | 0.931 |
| hub_vs_concept | 11 | 0.82 | 0.82 | 0.82 | 0.843 | 0.91 | 0.91 | 0.91 | 0.919 |
| paraphrase | 7 | 1.00 | 1.00 | 1.00 | 1.000 | 1.00 | 1.00 | 1.00 | 1.000 |
| question | 10 | 1.00 | 1.00 | 1.00 | 1.000 | 0.90 | 1.00 | 1.00 | 0.950 |

| change | cases |
|---|---|
| better | h10, a synthesis-title query: rank 6 → 1 |
| worse | q04, a question: rank 1 → 2 (a source page moved above the concept page) |
| unchanged misses | t01, a concept-title query: rank 9 → 9. t13, a person-entity query: rank 6 → 6 |

## The unchanged concept-title miss (t01)

The target page carries an `exact_title_match` and the largest backlink boost
in the top 12 (1.20x). Its base fusion score is still the lowest in the top 12
(0.53, against 0.69 to 0.87 for the pages above it), so the boosts cannot lift it
past rank 9. `metadata_boost_gate=always` gives the same rank, because a lexical
arm voted on this query and the gate does not apply. The fix belongs in how the
exact-title signal weighs against base fusion, not in the boost gate.

## Knobs

Not tried. The aggregate did not get worse, so the conditional knob pass did not apply.
