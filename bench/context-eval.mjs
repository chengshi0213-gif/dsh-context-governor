import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maskSessionMessages } from '../masking.mjs';
import { runGovernanceCycle } from '../governor.mjs';
import { ColdArchive } from '../recall.mjs';
import { DEFAULT_CONTEXT_POLICY } from '../policy.mjs';

function estimateTokens(messages) {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

function commonPrefixTokenRatio(prevMsgs, currMsgs) {
  if (!prevMsgs?.length || !currMsgs?.length) return 0;
  let sharedChars = 0;
  let totalPrevChars = 0;
  const serializedPrev = prevMsgs.map(m => JSON.stringify(m));
  const serializedCurr = currMsgs.map(m => JSON.stringify(m));
  for (const s of serializedPrev) totalPrevChars += s.length;
  for (let i = 0; i < Math.min(serializedPrev.length, serializedCurr.length); i++) {
    if (serializedPrev[i] === serializedCurr[i]) {
      sharedChars += serializedPrev[i].length;
    } else {
      break;
    }
  }
  return totalPrevChars > 0 ? sharedChars / totalPrevChars : 0;
}

function buildScenario(name, rounds = 24) {
  const turns = [];
  const messages = [];
  for (let r = 1; r <= rounds; r++) {
    const isDebugFail = name === 'debug-loop' && (r === 4 || r === 9 || r === 15);
    const isDebugFix = name === 'debug-loop' && (r === 6 || r === 11 || r === 17);
    const isDecisionFlip = name === 'refactor-flip' && (r === 5 || r === 14);
    const userText = isDecisionFlip
      ? (r === 5 ? '决定：缓存引擎采用 JSONL 追加写入，禁止全量重写。' : '推翻：缓存引擎改用 SQLite FTS5，不再使用纯 JSONL。')
      : isDebugFail
        ? `第 ${r} 轮排查：运行测试检查 recall.mjs 报错`
        : isDebugFix
          ? `第 ${r} 轮验证：修复 recall.mjs 后重跑测试`
          : `第 ${r} 轮：查看模块文件 src/mod-${(r % 5) + 1}.mjs 并分析结构`;

    messages.push({ role: 'user', content: [{ type: 'text', text: userText }] });
    const callId = `call_${name}_${r}`;
    const toolName = isDebugFail || isDebugFix ? 'pwsh' : 'read_file';
    const target = isDebugFail || isDebugFix ? 'node --test tests/recall.test.mjs' : `src/mod-${(r % 5) + 1}.mjs`;
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolName === 'pwsh' ? { command: target } : { path: target }) }],
    });

    const body = isDebugFail
      ? `FAIL tests/recall.test.mjs\nError: EBUSY resource busy or locked at recall.mjs:${r * 10}\n` + 'stack trace line '.repeat(140)
      : isDebugFix
        ? `PASS tests/recall.test.mjs\nℹ pass 12\nℹ fail 0\n` + 'ok line '.repeat(40)
        : `// ${target} round ${r}\n` + `export function fn_${r}() { return ${r}; }\n`.repeat(90);

    messages.push({
      role: 'tool',
      toolCallId: callId,
      isError: isDebugFail,
      exitCode: isDebugFail ? 1 : 0,
      content: [{ type: 'text', text: body }],
    });
    messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: `已完成第 ${r} 轮处理。` }],
    });
    turns.push(structuredClone(messages));
  }
  return { name, turns };
}

function evaluateMode(scenario, modeName, policyOverrides) {
  const workDir = mkdtempSync(join(tmpdir(), `dsh-eval-${scenario.name}-${modeName}-`));
  const archive = new ColdArchive(join(workDir, 'cold'));
  const sessionId = `${scenario.name}-${modeName}`;
  const policy = structuredClone(DEFAULT_CONTEXT_POLICY);
  Object.assign(policy.observation_masking, policyOverrides.observation_masking ?? {});
  Object.assign(policy.governance, policyOverrides.governance ?? {});

  let prevProjected = null;
  let stableTransitions = 0;
  let totalTransitions = 0;
  let commonPrefixRatioSum = 0;
  let totalTokens = 0;
  let rawTokens = 0;
  let state = null;
  const foldedTargets = new Set();
  let rereadFolded = 0;
  let totalReads = 0;

  try {
    for (const turnMsgs of scenario.turns) {
      rawTokens += estimateTokens(turnMsgs);
      const masked = maskSessionMessages(turnMsgs, {
        policy,
        onMaskedMessage: (item) => {
          const rec = archive.archiveEntry(sessionId, {
            kind: 'tool_output',
            title: `${item.toolName}:${item.target || 'output'}`,
            target: item.target,
            summary: item.excerpt,
            content: item.output,
          });
          if (item.target) foldedTargets.add(item.target);
          return rec;
        },
      });

      const lastToolCall = turnMsgs.findLast(m => m.role === 'assistant' && m.content?.[0]?.type === 'tool-call');
      const lastTarget = lastToolCall ? (() => {
        try { const a = JSON.parse(lastToolCall.content[0].arguments); return a.path || a.command; } catch { return null; }
      })() : null;
      if (lastTarget) {
        totalReads++;
        if (foldedTargets.has(lastTarget) && !lastTarget.startsWith('node --test')) rereadFolded++;
      }

      const gov = runGovernanceCycle({
        sessionId,
        workspaceRoot: workDir,
        messages: masked.messages,
        policy,
        archive,
        state,
      });
      state = gov.state;

      const projected = masked.messages;
      totalTokens += estimateTokens(projected);
      if (prevProjected) {
        totalTransitions++;
        const ratio = commonPrefixTokenRatio(prevProjected, projected);
        commonPrefixRatioSum += ratio;
        if (ratio >= 0.999) stableTransitions++;
      }
      prevProjected = projected;
    }

    const negItems = (state?.blocks?.decisions_pitfalls ?? []).filter(i => i.meta?.negativeExperience);
    const activeDecisions = (state?.blocks?.decisions_pitfalls ?? []).filter(i => i.status === 'active');
    const hasCritical = scenario.name === 'debug-loop'
      ? negItems.length > 0
      : activeDecisions.length > 0;

    return {
      scenario: scenario.name,
      mode: modeName,
      avgTokensPerTurn: Math.round(totalTokens / scenario.turns.length),
      tokenReductionPct: Number((((rawTokens - totalTokens) / rawTokens) * 100).toFixed(1)),
      prefixStabilityRate: Number(((stableTransitions / Math.max(1, totalTransitions)) * 100).toFixed(1)),
      commonPrefixTokenRatio: Number(((commonPrefixRatioSum / Math.max(1, totalTransitions)) * 100).toFixed(1)),
      thrashingRate: Number(((rereadFolded / Math.max(1, totalReads)) * 100).toFixed(1)),
      negativeLedgerCount: negItems.length,
      criticalRetained: hasCritical,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const scenarios = [
  buildScenario('debug-loop', 24),
  buildScenario('refactor-flip', 24),
  buildScenario('mixed-explore', 20),
];

const results = [];
for (const sc of scenarios) {
  results.push(evaluateMode(sc, 'baseline', {
    observation_masking: { freeze_generation_rounds: 0 },
    governance: { negative_experience_ledger: false },
  }));
  results.push(evaluateMode(sc, 'v2_pilot', {
    observation_masking: { freeze_generation_rounds: 6 },
    governance: { negative_experience_ledger: true },
  }));
  results.push(evaluateMode(sc, 'v3_pilot', {
    observation_masking: {
      freeze_generation_rounds: 6,
      adaptive_working_set: true,
      mdl_diff_memory: true,
    },
    governance: { negative_experience_ledger: true },
  }));
}

console.log(JSON.stringify(results, null, 2));
