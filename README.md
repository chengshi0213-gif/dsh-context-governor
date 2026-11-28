# dsh-context-governor

[![Tests: 10 cases, 110 assertion sites](https://img.shields.io/badge/tests-10%20cases%20%C2%B7%20110%20assertion%20sites-2ea44f)](.github/workflows/test.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Pure CLI](https://img.shields.io/badge/runtime-Pure%20CLI-lightgrey)](package.json)

[中文文档](README_CN.md)

A DeepSeek Harness (DSH) plugin for managing working context in long agent sessions. Old tool output takes up request space, superseded decisions can resurface, and full transcripts make subagent handoffs hard to review. The plugin runs in the DSH host and uses Node.js built-ins.

## Compared with a bare multi-model CLI

| Concern | Bare CLI | With the governor |
| --- | --- | --- |
| Old tool output | Retention follows the host's history policy | Keeps recent rounds intact and folds eligible older read-only results |
| Context pressure | Compaction follows the host's policy | Evaluates configurable 65% and 70% watermarks, task boundaries, and topic changes |
| Superseded decisions | Earlier and newer decisions may both reach the model | Retires matched old decisions from outgoing context and makes them searchable |
| Subagent handoff | Scope and receipt format depend on the host | Passes workspace instructions and the task contract, with bounded receipts when enabled |
| State inspection | Depends on host tooling | Writes a Markdown brief and JSON state in the workspace |

## Governance

- **Output folding and recall.** The default policy keeps the latest three rounds intact. Eligible older read-only results can be replaced with short excerpts. Originals can be recovered from the local cold archive with `context_recall`, by query or entry ID.
- **Incremental brief.** The state tracks goals and constraints, files and status, decisions and pitfalls, remaining steps, and verification commands. By default, the brief is updated using local rules. To enable model-assisted compaction, list model IDs available in your DSH profile under `governance.compact_bypass_models`. Token pressure is an estimate.
- **Retirement and deduplication.** Superseded content can be removed from outgoing messages while preserving the source history. Duplicate long read-only results can be collapsed within a request.
- **State and delegation.** The workspace brief supports `[PIN]`, `[DROP]`, and `[RESTORE]` on the next turn. Subagent receipts can be shortened with the full result retained in the archive. Relevant request hooks can pass through the original request on failure.

## Quick Start

1. Use Node.js 20 or later. Place the package under the DSH installation's `integrations/dsh-context-governor` directory. The bundle declares its plugin entry in [cordis.patch.yml](cordis.patch.yml).
2. Start a DSH session in a workspace. To use a custom policy, start from [config.example.json](config.example.json) and supply its path in the plugin's `policyPath` option. See the host environment example for the optional `DSH_HOME` setting. [.env.example](.env.example)
3. After a governance cycle, inspect `.dsh-context/active-brief.md` and `.dsh-context/state.json`. Use `context_recall` to look up archived material when needed.

## Tests

```sh
npm test
```

The suite has 10 test cases and 110 assertion call sites. It uses temporary fixtures and can run without a DSH installation. CI covers Linux with Node.js 20, 22, and 24, and Windows with Node.js 22. [.github/workflows/test.yml](.github/workflows/test.yml)

## Session Example

A short session, with the governor handling pressure, the brief, and a recall:

```text
> npm test
ℹ tests 10 / pass 10 / fail 0

# the session grows past 65% of the context budget
[governor] pressure 67% · boundary=task-end · routed to low-cost bypass
[governor] brief updated: .dsh-context/active-brief.md
[governor] retired 1 superseded decision, original kept in cold archive

> context_recall("retention window")
2 hits · rec_4f1a2c · "keep the latest three rounds intact"
```

## License

[MIT](LICENSE)
