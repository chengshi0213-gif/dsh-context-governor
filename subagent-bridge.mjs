import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';

function countChars(text) {
  let count = 0;
  for (const _ of String(text ?? '')) count++;
  return count;
}

function sliceChars(text, maxChars) {
  return Array.from(String(text ?? '')).slice(0, maxChars).join('');
}

/**
 * Read project-level `AGENTS.md` map safely within policy character cap.
 */
export function loadProjectAgentsMap(workspaceRoot, maxChars = 4000) {
  if (!workspaceRoot) return '';
  const agentsPath = join(workspaceRoot, 'AGENTS.md');
  if (!existsSync(agentsPath)) return '';
  const raw = readFileSync(agentsPath, 'utf8').trim();
  if (!raw) return '';
  if (countChars(raw) <= maxChars) return raw;
  return sliceChars(raw, Math.max(0, maxChars - 24)).trimEnd() + '\n...[AGENTS.md 已按预算截断]';
}

/**
 * Extract frozen interface contracts from explicit input or active governed brief.
 */
export function extractFrozenContracts({ frozenContracts, activeState } = {}) {
  const contracts = [];
  if (Array.isArray(frozenContracts)) {
    for (const item of frozenContracts) {
      if (typeof item === 'string' && item.trim()) contracts.push(item.trim());
    }
  } else if (typeof frozenContracts === 'string' && frozenContracts.trim()) {
    contracts.push(frozenContracts.trim());
  }

  if (activeState?.blocks) {
    for (const item of activeState.blocks.goals_constraints ?? []) {
      if (item?.status === 'active' && item.text) contracts.push(item.text);
    }
    for (const item of activeState.blocks.decisions_pitfalls ?? []) {
      if (item?.status === 'active' && item.text) contracts.push(item.text);
    }
  }
  return [...new Set(contracts)].slice(0, 10);
}

/**
 * Upstream distributor for DSH native subagents:
 * Injects ONLY project global map (`AGENTS.md`) + frozen interface contracts +
 * current task brief, stripping unrelated parent session conversation noise.
 */
export function prepareSubagentInput({
  workspaceRoot,
  taskBrief,
  frozenContracts,
  activeState,
  policy,
  policyPath,
  logger,
} = {}) {
  policy ??= loadContextPolicy({ policyPath, logger }).policy;
  const cfg = policy.subagent_bridge ?? DEFAULT_CONTEXT_POLICY.subagent_bridge;
  const fallbackBrief = String(taskBrief ?? '').trim();
  if (!cfg?.enabled) return { prompt: fallbackBrief, strippedParentNoise: false, injectedAgentsMap: false };

  return runFailOpenSync(() => {
    const sections = [];
    let injectedAgentsMap = false;

    if (cfg.inject_agents_md) {
      const agentsMap = loadProjectAgentsMap(workspaceRoot, cfg.agents_md_max_chars ?? 4000);
      if (agentsMap) {
        sections.push(`[项目全局地图 AGENTS.md]\n${agentsMap}`);
        injectedAgentsMap = true;
      }
    }

    const contracts = extractFrozenContracts({ frozenContracts, activeState });
    if (contracts.length) {
      sections.push('[冻结接口契约与约束]\n' + contracts.map(c => `- ${c}`).join('\n'));
    }

    sections.push(`[子任务简报（已隔离父会话噪音）]\n${fallbackBrief}`);

    return {
      prompt: sections.join('\n\n'),
      strippedParentNoise: cfg.strip_parent_history !== false,
      injectedAgentsMap,
      contractsCount: contracts.length,
    };
  }, { prompt: fallbackBrief, strippedParentNoise: false, injectedAgentsMap: false }, logger, 'subagent_prepare_input', policy);
}

function inferChangedFiles(rawOutput, explicitFiles) {
  if (Array.isArray(explicitFiles) && explicitFiles.length) {
    return [...new Set(explicitFiles.map(f => String(f).trim()).filter(Boolean))];
  }
  const matches = String(rawOutput ?? '').match(/(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8}\b/giu) ?? [];
  return [...new Set(matches)].slice(0, 6);
}

function inferTestStatus(rawOutput, explicitStatus) {
  if (typeof explicitStatus === 'string' && explicitStatus.trim()) return explicitStatus.trim();
  const text = String(rawOutput ?? '');
  if (/(?:fail|failed|error|blocker|未通过|失败)/iu.test(text)) return '存在失败/阻塞';
  if (/(?:pass|passed|all green|全绿|通过)/iu.test(text)) return '已通过';
  return '未执行/未提及';
}

function inferCoreConclusion(rawOutput) {
  const flat = String(rawOutput ?? '')
    .replace(/\r?\n+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return flat || '（无输出内容）';
}

/**
 * Downstream receipt folder for DSH native subagents:
 * Archives full raw output into the session cold archive (0 active tokens)
 * and returns a structured receipt strictly bounded to <= `receipt_max_chars` (default 400).
 */
export function foldSubagentResult({
  sessionId,
  subagentId,
  agentName,
  rawOutput,
  changedFiles,
  testStatus,
  archive,
  policy,
  policyPath,
  logger,
} = {}) {
  policy ??= loadContextPolicy({ policyPath, logger }).policy;
  const cfg = policy.subagent_bridge;
  const maxChars = cfg?.receipt_max_chars ?? DEFAULT_CONTEXT_POLICY.subagent_bridge.receipt_max_chars;
  const rawText = String(rawOutput ?? '');

  return runFailOpenSync(() => {
    let archiveId;
    let archivePath;
    if (archive && sessionId && rawText.length > 0) {
      const archived = archive.archiveEntry(sessionId, {
        kind: 'subagent_output',
        title: `子智能体回执: ${agentName || subagentId || 'subagent'}`,
        target: subagentId || agentName || 'subagent',
        tags: ['subagent', ...(agentName ? [agentName] : [])],
        content: rawText,
      });
      archiveId = archived?.id;
      archivePath = archive.sessionLogFile?.(sessionId) ?? archive.sessionFile?.(sessionId) ?? archived?.filePath;
    }

    const files = inferChangedFiles(rawText, changedFiles);
    const filesText = files.length ? files.join(', ') : '无';
    const statusText = inferTestStatus(rawText, testStatus);
    const archiveTail = archiveId ? ` | 冷归档: ${archiveId}` : '';
    const pathTail = archivePath ? ` | 落盘: ${archivePath}` : '';

    const prefix = `改动文件: ${filesText} | 测试状态: ${statusText}${archiveTail}${pathTail} | 核心结论: `;
    const prefixLen = countChars(prefix);
    const conclusionBudget = Math.max(24, maxChars - prefixLen);
    let conclusion = inferCoreConclusion(rawText);
    if (countChars(conclusion) > conclusionBudget) {
      conclusion = sliceChars(conclusion, Math.max(1, conclusionBudget - 1)).trimEnd() + '…';
    }

    let receipt = `${prefix}${conclusion}`;
    if (countChars(receipt) > maxChars) {
      receipt = sliceChars(receipt, Math.max(1, maxChars - 1)).trimEnd() + '…';
    }

    return {
      receipt,
      chars: countChars(receipt),
      archiveId,
      archivePath,
      changedFiles: files,
      testStatus: statusText,
    };
  }, {
    receipt: sliceChars(rawText, maxChars),
    chars: Math.min(countChars(rawText), maxChars),
    archiveId: undefined,
    archivePath: undefined,
    changedFiles: [],
    testStatus: 'unknown',
  }, logger, 'subagent_fold_result', policy);
}
