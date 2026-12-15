# dsh-context-governor

[![测试：81 个用例全部通过](https://img.shields.io/badge/tests-81%20passing-2ea44f)](.github/workflows/test.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/runtime-Pure%20Node.js%20(Zero%20Deps)-lightgrey)](package.json)

[English](README.md)

DeepSeek Harness（DSH）的**主动上下文治理与工作记忆内核**插件，纯 Node.js 内置模块实现（零外部依赖、零 GPU 需求）。

在长程 Agent 会话中，即使模型上下文窗口很大，依然会面临 **Context Rot（上下文腐烂）**：旧工具输出持续稀释注意力、被推翻的历史方案污染后续推理、逐轮改写历史前缀导致 KV-Cache 频繁失效、以及压缩时误删失败经验导致模型原地踩坑。本插件将上下文视为可调度的工作记忆，在低水位阶段持续治理上下文质量，并保留无损冷归档与亚毫秒级检索能力。

---

## 与裸跑 CLI / 常规压缩的对比

| 关注点 | 裸跑 CLI / 被动压缩 | 接入 `dsh-context-governor` |
| --- | --- | --- |
| 旧工具输出 | 高水位撞墙后一次性重写历史，KV-Cache 失效 | **分代冻结（Generational Freezing）** + 3 轮外 Observation Masking，前缀稳定率提升至 **87%–89.5%** |
| 重复读取与测试 | 每次重复塞入完整文件或冗长日志 | **Edit-Invalidates-Read** + **MDL 差分记忆**（仅保留变化摘要，原文无损进冷库） |
| 决策变更与冲突 | 新旧方案混在一起，模型容易“精神分裂” | **实体感知 Supersede** + **MVCC `[validFrom, validUntil)`**，清退旧方案并支持 `asOf` 历史审计 |
| 失败排错经验 | 压缩常删掉报错过程，模型下一轮原地踩坑 | **负向经验账本（Failed-Attempt Ledger）**，提炼 1 行避坑记录常驻热区，成功后自动解决 |
| 冷数据召回 | 线性扫描或无法找回 | **追加式 JSONL** + **BM25 / `Intl.Segmenter` 倒排索引** + 结构化过滤（工具/路径/报错/时间/`asOf`），2 MiB 日志单次热查 **`0.07 ms`** |
| 子智能体交接 | 全量父历史噪音大，回执冗长 | 仅注 `AGENTS.md` 与冻结契约，回执自动收口 ≤400 字并归档原文，跨钩子去重 |
| 人工可控性 | 黑盒压缩，无法干预 | `.dsh-context/active-brief.md` + `state.json` 白盒暴露，支持 `[PIN]` / `[DROP]` / `[RESTORE]` 即时热加载 |

---

## 核心架构与跨学科设计思路

本插件在工程演进中融合了**操作系统、数据库、信息论与认知语言学**的轻量近似机制：

1. **分代冻结（Generational Freezing · 保 KV-Cache）**：将逐轮滚动折叠升级为按代际步长（`freeze_generation_rounds`）批量冻结，代际窗口内严格 Append-Only，大幅减少前缀改写次数。
2. **负向经验账本（Failed-Attempt Ledger · 防原地踩坑）**：从真实失败命令（自动过滤 `grep`/`rg` 无匹配等假失败）中提炼 1 行脱敏避坑记录常驻热区，按指纹去重与限额控制，后续同类重试成功后自动标记解决。
3. **MVCC 决策版本（`[validFrom, validUntil)` & `asOf`）**：为五块简报条目与冷归档废止记录维护统一事务修订区间，默认只呈现当前有效事实，历史审计支持按 `asOf` 精确回溯任意修订切片。
4. **ACT-R 自适应工作集（Top-K 最新快照保护）**：借鉴认知心理学 ACT-R 激活度 $B = \ln(\sum t^{-d})$，按读取、编辑、文本引用与召回频次计算目标热度，仅保护 Top-K 热门目标的**最新一份快照**，同一目标的更早读取照常折叠或差分压缩。
5. **MDL 差分记忆（Minimum Description Length）**：重复读取同一文件或重复执行同类测试时，用紧凑的 `[MDL-DIFF]` 变化摘要替代冗长原文，同时将完整原文归档供 `context_recall` 无损取回。
6. **任务阶段感知与 BM25 冷检索**：结合工具轨迹与文本信号识别 `explore / implement / debug / verify / chat` 阶段，在 `debug` 阶段保护报错证据、`verify` 阶段保护验证日志；冷归档采用追加式 JSONL（无缝兼容旧 `.json`）+ 内存 LRU + `Intl.Segmenter` 中文分词与 BM25 片段窗口定位。

---

## 实验过程与实测数据

本项目内置可复现的黄金四指标评测台 [bench/context-eval.mjs](bench/context-eval.mjs) 与全套回归测试，实验在 Windows + Node.js v24.14.0 环境下完成。

### 1. 热路径性能优化实测（P0–P1）

| 基准项 | 优化前 | 优化后 | 提升 |
| --- | ---: | ---: | ---: |
| 原有 14 项核心测试总耗时 | `1604.71 ms` | `558.03 ms` | **2.88×** |
| 25 轮连续追加折叠测试 | `1259.22 ms` | `259.50 ms` | **4.85×** |
| 冷归档 `getEntry` 100 次（2,000 条 / 6.1 MB） | `6561.99 ms` | `6.59 ms` | **996×** |
| 冷归档重复查重 100 次 | `6639.29 ms` | `4.89 ms` | **1,357×** |
| 冷归档条目计数 100 次 | `6791.95 ms` | `2.73 ms` | **2,491×** |
| 2 MiB 大日志下 200 次 BM25 热查询 | 全量线性扫描 | **`14.06–18.07 ms`**（单次 **`~0.07 ms`**） | 热查 0 次读无关正文 |

### 2. 上下文治理 A/B 对比实验与帕累托调优过程（Pilot 0–3）

评测台回放 3 类典型多轮长会话场景：
- **`debug-loop`**：24 轮代码排错、失败重试与验证修复
- **`refactor-flip`**：24 轮跨文件重构与架构方案推翻
- **`mixed-explore`**：20 轮多工具混合代码探索

对比三种模式：
- **`baseline`**：传统逐轮滚动折叠（`freeze_generation_rounds: 0`）
- **`v2_pilot`**：分代冻结（`freeze_generation_rounds: 6`）+ 负向经验账本
- **`v3_pilot`**：在 `v2_pilot` 基础上启用 ACT-R 自适应工作集 + MDL 差分记忆

#### 实测数据对比表

| 场景 | 模式 | Token 压缩比 | 前缀完全稳定率 | 公共前缀 Token 比例 (KV-Cache 代理) | 平均 Token/轮 |
| --- | --- | ---: | ---: | ---: | ---: |
| **debug-loop** (24 轮) | `baseline` | `53.3%` | `34.8%` | `63.4%` | `4,879` |
| | `v2_pilot` | `39.6%` | **`87.0%`** (+52.2%) | **`89.1%`** (+25.7%) | `6,307` |
| | `v3_pilot` (调优后) | `37.6%` | **`87.0%`** | **`89.1%`** | `6,515` |
| **refactor-flip** (24 轮) | `baseline` | `64.9%` | `8.7%` | `37.8%` | `4,322` |
| | `v2_pilot` | `50.5%` | **`87.0%`** (+78.3%) | **`88.3%`** (+50.5%) | `6,098` |
| | `v3_pilot` (初版未限流) | `1.7%` *(退化)* | `91.3%` | `94.8%` | `12,106` |
| | **`v3_pilot` (Top-2 调优后)** | **`50.5%`** | **`87.0%`** | **`88.3%`** | **`6,098`** |
| **mixed-explore** (20 轮) | `baseline` | `61.3%` | `10.5%` | `35.4%` | `3,986` |
| | `v2_pilot` | `43.1%` | **`89.5%`** (+79.0%) | **`90.1%`** (+54.7%) | `5,860` |
| | **`v3_pilot` (Top-2 调优后)** | **`43.1%`** | **`89.5%`** | **`90.1%`** | **`5,860`** |

#### 关键实验发现（帕累托调优记录）
1. **分代冻结的巨大 KV-Cache 红利**：相比逐轮滚动折叠，分代冻结仅增加约 `14%` 的单轮窗口冗余，就将前缀完全稳定率从 `8.7%–34.8%` 拉升至 **`87.0%–89.5%`**（18 轮追加测试中前缀改写次数从 `15` 次降至 `2` 次，减少 **`86.7%`**），在缓存计费体系下显著降低延迟与账单。
2. **ACT-R 初版退化与修复**：初版 `v3_pilot` 对热目标保护了所有历史读取且未设上限，导致 5 文件轮流读取场景的压缩比骤降至 `1.7%`。引入 **`working_set_max_hot_targets: 2`** 并改为**仅保护热目标的最新一份快照**（旧快照交由折叠或 `[MDL-DIFF]` 处理）后，压缩比立刻恢复至 **`50.5%`**，同时保住了 `87.0%` 的前缀稳定率。

---

## 快速开始与推荐配置

1. 需要 Node.js 20 或更新版本（推荐 Node 22/24）。将本仓库放入 DSH 安装目录下的 `integrations/dsh-context-governor`，插件入口由 [cordis.patch.yml](cordis.patch.yml) 声明。
2. 默认配置 [context-policy.json](context-policy.json) 保持 100% 向后兼容；若要启用 v2/v3 全部新特性，可在策略文件中开启以下推荐项：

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

## 复现测试与评测

```sh
# 运行全部 81 项单元与集成测试（约 1.3s）
npm test

# 运行黄金四指标 A/B 对比评测台
node bench/context-eval.mjs
```

测试套件包含 **81 个测试用例**（覆盖观测掩码、热路径缓存、BM25 结构化召回、并发隔离与故障恢复、分代冻结、负向经验账本、MVCC `asOf`、ACT-R 工作集与 MDL 差分记忆），全部在临时目录自建 fixture，无需安装 DSH 即可独立运行。

## 许可证

[MIT](LICENSE)
