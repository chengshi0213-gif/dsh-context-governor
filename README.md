# dsh-context-governor

[![Tests: 81 passing](https://img.shields.io/badge/tests-81%20passing-2ea44f)](.github/workflows/test.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/runtime-Pure%20Node.js%20(Zero%20Deps)-lightgrey)](package.json)

[中文文档](README_CN.md)

An **active context governance and working-memory kernel** plugin for DeepSeek Harness (DSH), implemented purely with Node.js built-ins (zero external dependencies, zero GPU requirements).

Even with large context windows, long-running agent sessions suffer from **Context Rot**: stale tool outputs dilute attention, superseded decisions resurface to poison reasoning, per-turn prefix rewrites invalidate KV-Cache, and naive compaction strips away failed-attempt lessons causing agents to repeat the same mistakes. `dsh-context-governor` treats context as managed working memory with lossless cold archival and sub-millisecond retrieval.

---

## Compared with Bare CLI / Naive Compaction

| Concern | Bare CLI / Passive Compaction | With `dsh-context-governor` |
| --- | --- | --- |
| Old tool output | Rewrites history near limit, invalidating KV-Cache | **Generational Freezing** + 3-round Observation Masking, lifting prefix stability to **87.0%–89.5%** |
| Repeated reads & tests | Repeats full files or boilerplate logs | **Edit-Invalidates-Read** + **MDL Differential Memory** (compact `[MDL-DIFF]` delta, full text archived) |
| Superseded decisions | Old and new decisions coexist in context | **Entity-aware Supersede** + **MVCC `[validFrom, validUntil)`** with `asOf` historical audit |
| Failed-attempt lessons | Stripped during summarization, causing repeated errors | **Failed-Attempt Ledger** keeps 1-line redacted pitfall records in hot memory, auto-resolved on success |
| Cold archive recall | Linear scan or unrecoverable | **Append-only JSONL** + **BM25 / `Intl.Segmenter`** inverted index + structured filters (`toolName`, `filePath`, `errorOnly`, `since`/`until`, `asOf`), **`~0.07 ms`** per warm lookup on 2 MiB logs |
| Subagent handoff | Noisy parent history and verbose receipts | Injects only `AGENTS.md` + contract, folds receipts to ≤400 chars with cross-hook deduplication |
| Human control | Black-box compaction | White-box `.dsh-context/active-brief.md` + `state.json` with hot-reloaded `[PIN]` / `[DROP]` / `[RESTORE]` |

---

## Interdisciplinary Architecture

The governor adapts lightweight approximations from **OS, databases, information theory, and cognitive linguistics**:

1. **Generational Freezing (KV-Cache Preservation)**: Instead of mutating the prefix every turn, folding occurs in batch at generation boundaries (`freeze_generation_rounds`), keeping intra-generation turns strictly append-only.
2. **Failed-Attempt Ledger**: Extracts concise 1-line redacted `[FAILED]` pitfall entries from genuine failures (filtering benign non-zero exits like `grep`/`rg` no-match), deduplicated by fingerprint, capped in size, and auto-resolved when a subsequent retry succeeds.
3. **MVCC Decision Versioning (`[validFrom, validUntil)` & `asOf`)**: Tracks unified transaction revisions across create, update, supersede, drop, and restore. Default recall reflects current visibility while `asOf` enables exact historical slice audits.
4. **ACT-R Adaptive Working Set (Top-K Latest-Snapshot Protection)**: Computes lightweight ACT-R base-level activation $B = \ln(\sum t^{-d})$ from reads, edits, text references, and recalls. Protects only the **latest snapshot** of Top-K hot targets while letting earlier snapshots fold or compress.
5. **MDL Differential Memory**: Compresses repeated reads of the same file and repeated test runs into compact `[MDL-DIFF]` summaries while keeping full originals losslessly recoverable via `context_recall`.
6. **Phase-Aware Retention & BM25 Recall**: Classifies `explore / implement / debug / verify / chat` phases to protect error evidence in `debug` and verification logs in `verify`; backs cold recall with append-only JSONL (legacy `.json` compatible), session LRU, `Intl.Segmenter` tokenization, and deep keyword snippet windows.

---

## Methodology & Empirical Benchmarks

Reproducible benchmarks are included in [bench/context-eval.mjs](bench/context-eval.mjs). All measurements below were collected on Windows with Node.js v24.14.0.

### 1. Hot-Path Performance Benchmarks (P0–P1)

| Benchmark | Before | After | Speedup |
| --- | ---: | ---: | ---: |
| Original 14 core tests | `1604.71 ms` | `558.03 ms` | **2.88×** |
| 25-round append folding test | `1259.22 ms` | `259.50 ms` | **4.85×** |
| 100× `getEntry` (2,000 entries / 6.1 MB) | `6561.99 ms` | `6.59 ms` | **996×** |
| 100× duplicate archive check | `6639.29 ms` | `4.89 ms` | **1,357×** |
| 100× `countEntries` | `6791.95 ms` | `2.73 ms` | **2,491×** |
| 200× warm BM25 lookups on 2 MiB log | Full linear scan | **`14.06–18.07 ms`** (**`~0.07 ms`** each) | 0 unrelated body reads |

### 2. Context Governance A/B Experiments & Pareto Tuning (Pilot 0–3)

Three multi-turn replay scenarios evaluated across `baseline` (rolling fold), `v2_pilot` (generational freezing `6` + negative ledger), and `v3_pilot` (+ ACT-R working set + MDL diff memory):

| Scenario | Mode | Token Reduction | Prefix Stability Rate | Common Prefix Token Ratio (KV-Cache Proxy) | Avg Tokens/Turn |
| --- | --- | ---: | ---: | ---: | ---: |
| **debug-loop** (24 turns) | `baseline` | `53.3%` | `34.8%` | `63.4%` | `4,879` |
| | `v2_pilot` | `39.6%` | **`87.0%`** (+52.2%) | **`89.1%`** (+25.7%) | `6,307` |
| | `v3_pilot` (tuned) | `37.6%` | **`87.0%`** | **`89.1%`** | `6,515` |
| **refactor-flip** (24 turns) | `baseline` | `64.9%` | `8.7%` | `37.8%` | `4,322` |
| | `v2_pilot` | `50.5%` | **`87.0%`** (+78.3%) | **`88.3%`** (+50.5%) | `6,098` |
| | `v3_pilot` (initial uncapped) | `1.7%` *(regression)* | `91.3%` | `94.8%` | `12,106` |
| | **`v3_pilot` (Top-2 tuned)** | **`50.5%`** | **`87.0%`** | **`88.3%`** | **`6,098`** |
| **mixed-explore** (20 turns) | `baseline` | `61.3%` | `10.5%` | `35.4%` | `3,986` |
| | `v2_pilot` | `43.1%` | **`89.5%`** (+79.0%) | **`90.1%`** (+54.7%) | `5,860` |
| | **`v3_pilot` (Top-2 tuned)** | **`43.1%`** | **`89.5%`** | **`90.1%`** | **`5,860`** |

#### Key Findings
1. **Generational Freezing KV-Cache Gain**: Trading ~14% per-turn token redundancy raises prefix stability from `8.7%–34.8%` to **`87.0%–89.5%`** (reducing prefix rewrites in an 18-round append test from `15` to `2`, an **`86.7%`** reduction).
2. **ACT-R Pareto Tuning**: The initial uncapped ACT-R prototype protected all historical reads of hot targets, dropping token reduction to `1.7%`. Restricting protection to the **latest snapshot of Top-2 hot targets** (`working_set_max_hot_targets: 2`) while allowing earlier snapshots to fold or `[MDL-DIFF]` restored token reduction to **`50.5%`** while preserving **`87.0%`** prefix stability.

---

## Quick Start & Recommended Configuration

1. Requires Node.js 20+ (22/24 recommended). Place this package under `integrations/dsh-context-governor` in your DSH installation; entry is declared in [cordis.patch.yml](cordis.patch.yml).
2. Default [context-policy.json](context-policy.json) remains 100% backward-compatible. To enable all v2/v3 capabilities:

```json
{
  "observation_masking": {
    "freeze_generation_rounds": 6,
    "adaptive_working_set": true,
    "working_set_hot_threshold": 0.35,
    "working_set_max_hot_targets": 2,
    "mdl_diff_memory": true
  },
  "governance": {
    "negative_experience_ledger": true,
    "negative_experience_max_items": 3
  }
}
```

---

## Reproducing Tests & Benchmarks

```sh
# Run all 81 unit & integration tests (~1.3s)
npm test

# Run the 4-metric A/B benchmark harness
node bench/context-eval.mjs
```

The test suite contains **81 passing test cases** running against isolated temporary fixtures without requiring a live DSH installation.

## License

[MIT](LICENSE)
