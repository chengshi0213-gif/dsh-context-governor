# dsh-context-governor

[![测试：10 个用例，110 处断言](https://img.shields.io/badge/tests-10%20cases%20%C2%B7%20110%20assertion%20sites-2ea44f)](.github/workflows/test.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Pure CLI](https://img.shields.io/badge/runtime-Pure%20CLI-lightgrey)](package.json)

[English](README.md)

DeepSeek Harness（DSH）的上下文治理插件。长会话里的旧工具输出会持续占用请求空间，已推翻的决策可能再次进入模型视野，完整的父级历史也会加重子智能体交接负担。插件在 DSH 宿主内运行，使用 Node.js 内置模块。

## 与裸跑多模型 CLI 的对比

| 关注点 | 裸跑 CLI | 接入本插件 |
| --- | --- | --- |
| 旧工具输出 | 按宿主的历史保留策略处理 | 保留近期轮次，折叠符合条件的早期只读结果 |
| 上下文压力 | 按宿主的压缩策略处理 | 检查可配置的 65% 和 70% 水位、任务边界及主题变化 |
| 决策变更 | 新旧决策可能同时进入模型上下文 | 将匹配的旧决策从出站上下文清退，并保留检索入口 |
| 子智能体交接 | 交接范围和回执形式取决于宿主 | 传递工作区指令和任务契约，启用时限制回执长度 |
| 状态检查 | 取决于宿主提供的工具 | 在工作区写入 Markdown 简报和 JSON 状态 |

## 核心机制

- **折叠与回查。** 默认完整保留最近三轮，符合条件的早期只读工具输出可折叠成短摘录。原文可通过 `context_recall` 按关键词或条目 ID 从本地冷归档查回。
- **增量简报。** 记录目标与约束、文件与状态、决策与注意事项、剩余步骤、验证命令。默认按本地规则更新简报。若需启用模型辅助压缩，在 `governance.compact_bypass_models` 中填入当前 DSH 配置可用的模型 ID。水位依据估算的 token 用量。
- **清退与去重。** 已废止内容可从出站消息中清退，原始历史仍保留。同一请求中的重复长只读结果可折叠。
- **状态与交接。** 工作区简报中的 `[PIN]`、`[DROP]`、`[RESTORE]` 标记可在下一轮生效。子智能体回执可缩短，完整输出进入冷归档。相关请求钩子遇到异常时可放行原请求。

## 快速开始

1. 使用 Node.js 20 或更新版本。将此包放入 DSH 安装目录下的 `integrations/dsh-context-governor`。插件入口由 [cordis.patch.yml](cordis.patch.yml) 声明。
2. 在工作区启动 DSH 会话。若需自定义策略，以 [config.example.json](config.example.json) 为模板，并通过插件的 `policyPath` 选项传入路径。可选的 `DSH_HOME` 设置见环境变量示例。[.env.example](.env.example)
3. 治理触发后，查看 `.dsh-context/active-brief.md` 和 `.dsh-context/state.json`。需要原文时调用 `context_recall`。

## 测试

```sh
npm test
```

测试套件包含 10 个用例、110 处断言调用。测试在临时目录中自建 fixture，可在未安装 DSH 的环境中运行。CI 覆盖 Linux 上的 Node.js 20、22、24，以及 Windows 上的 Node.js 22。[.github/workflows/test.yml](.github/workflows/test.yml)

## 运行示例

一次简短会话，展示治理触发、简报更新和查回已废止的决策：

```text
> npm test
ℹ tests 10 / pass 10 / fail 0

# 会话占用超过上下文预算的 65%
[governor] 水位 67% · 边界=任务结束 · 已路由至低耗旁路
[governor] 简报已更新：.dsh-context/active-brief.md
[governor] 清退 1 条已废止决策，原文保留在冷归档

> context_recall("保留窗口")
2 条命中 · rec_4f1a2c · "完整保留最近三轮"
```

## 许可证

[MIT](LICENSE)
