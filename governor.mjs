import { retireHistory } from './retired-history.mjs';
import { createHash } from 'node:crypto';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenAsync, runFailOpenSync } from './policy.mjs';
import {
  BLOCK_KEYS,
  BLOCK_TITLES,
  computeClarity,
  dropItem,
  enforceActiveSoftCap,
  listActiveItems,
  persistStateToDisk,
  syncStateFromDisk,
} from './state.mjs';

const SUPERSEDE_CUE_RE = /(?:推翻|改用|改为|替代|放弃|不再使用|弃用|换成|废止|撤销|instead of|replace|switch(?:ed|ing)? to|deprecated?|no longer use|override)/iu;
const CONSTRAINT_CUE_RE = /(?:必须|严禁|禁止|不得|只能|不要|保留|约束|hard constraint|must|never|do not|only)/iu;
const DECISION_CUE_RE = /(?:拍板|决定|采用|选定|确认方案|避坑|教训|注意|pitfall|decided|decision|use\s+[a-z0-9_-]+)/iu;
const TOPIC_SHIFT_CUE_RE = /(?:换个话题|切换任务|新任务|另外|接下来做|顺便|先不管前面|new topic|switch task|unrelated|next task)/iu;

function extractTokens(text) {
  return new Set((String(text ?? '').toLowerCase().match(/[a-z0-9_./-]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? []));
}

function jaccardSimilarity(aSet, bSet) {
  if (!aSet.size || !bSet.size) return 0;
  let inter = 0;
  for (const item of aSet) if (bSet.has(item)) inter++;
  return inter / (aSet.size + bSet.size - inter);
}

function makeItemId(block, keyHint) {
  const prefix = {
    goals_constraints: 'goal',
    files_status: 'file',
    decisions_pitfalls: 'dec',
    remaining_steps: 'step',
    verification_commands: 'cmd',
  }[block] ?? 'item';
  const digest = createHash('sha256').update(`${block}\0${keyHint}`).digest('hex').slice(0, 6);
  return `${prefix}-${digest}`;
}

function extractTextFromMessage(msg) {
  if (!msg) return '';
  if (typeof msg.text === 'string') return msg.text;
  if (typeof msg.output === 'string') return msg.output;
  if (Array.isArray(msg.content)) {
    return msg.content.map(part => part?.text ?? '').filter(Boolean).join('\n');
  }
  return '';
}

/**
 * Determine whether a newly proposed decision/goal conflicts with and supersedes
 * an existing active item.
 */
export function isSupersedeConflict(existingItem, newItem) {
  if (!existingItem || existingItem.status !== 'active') return false;
  if (newItem.supersedes && newItem.supersedes === existingItem.id) return true;
  if (newItem.topicKey && existingItem.topicKey && newItem.topicKey === existingItem.topicKey) {
    return existingItem.text.trim() !== newItem.text.trim();
  }
  if (!SUPERSEDE_CUE_RE.test(newItem.text)) return false;

  const oldSubject = String(existingItem.topicKey || existingItem.text.split(/[:：]/u)[0] || '').trim().toLowerCase();
  const newLower = newItem.text.toLowerCase();
  if (oldSubject && oldSubject.length >= 2 && newLower.includes(oldSubject)) {
    return true;
  }

  const oldTokens = extractTokens(existingItem.text);
  const newTokens = extractTokens(newItem.text);
  return jaccardSimilarity(oldTokens, newTokens) >= 0.25;
}

/**
 * Apply new structured items to the 5-block active brief, automatically
 * superseding conflicting old items and settling them into the cold archive.
 */
export function applyStructuredUpdates(state, updates = [], { archive, sessionId, policy } = {}) {
  const gov = policy?.governance ?? DEFAULT_CONTEXT_POLICY.governance;
  const supersededIds = [];
  const addedOrUpdated = [];

  for (const raw of updates) {
    if (!raw || !BLOCK_KEYS.includes(raw.block) || typeof raw.text !== 'string' || !raw.text.trim()) continue;
    const text = raw.text.trim();
    const topicKey = typeof raw.topicKey === 'string' && raw.topicKey.trim()
      ? raw.topicKey.trim()
      : (text.includes('：') || text.includes(':') ? text.split(/[:：]/u)[0].trim().slice(0, 48) : undefined);

    const candidateId = raw.id || makeItemId(raw.block, topicKey || text);
    const candidate = {
      id: candidateId,
      block: raw.block,
      text,
      ...(topicKey ? { topicKey } : {}),
      status: 'active',
      pinned: raw.pinned === true,
      meta: raw.meta,
      updatedAt: Date.now(),
    };

    // Check active items for conflict -> actively supersede!
    if (raw.block === 'decisions_pitfalls' || raw.block === 'goals_constraints') {
      const existingList = [...(state.blocks[raw.block] ?? [])];
      for (const existing of existingList) {
        if (existing.id === candidate.id && (existing.text === candidate.text || topicKey === 'current_goal')) continue;
        if (existing.id === candidate.id && isSupersedeConflict(existing, { ...candidate, supersedes: raw.supersedes })) {
          candidate.id = makeItemId(raw.block, text);
        }
        if (existing.id === candidate.id) continue;
        if (isSupersedeConflict(existing, { ...candidate, supersedes: raw.supersedes })) {
          const dropRes = dropItem(state, existing.id, {
            archive,
            sessionId: sessionId || state.sessionId,
            reason: 'superseded',
            supersededBy: candidate.id,
          });
          if (dropRes.ok) supersededIds.push(existing.id);
        }
      }
    }

    const list = state.blocks[raw.block];
    const sameIdx = list.findIndex(item => item.id === candidate.id ||
      (raw.block === 'files_status' && topicKey && item.topicKey === topicKey));
    if (sameIdx >= 0) {
      const prev = list[sameIdx];
      list[sameIdx] = {
        ...prev,
        ...candidate,
        meta: candidate.meta ?? prev.meta,
        id: prev.id,
        pinned: prev.pinned || candidate.pinned,
      };
      addedOrUpdated.push(list[sameIdx].id);
    } else {
      list.push(candidate);
      addedOrUpdated.push(candidate.id);
    }
  }

  const evicted = enforceActiveSoftCap(state, {
    softMax: gov.active_items_soft_max ?? 8,
    archive,
    sessionId: sessionId || state.sessionId,
  });

  if (archive && sessionId) {
    state.stats.coldEntriesCount = archive.listEntries(sessionId).length;
  }
  state.revision = (state.revision ?? 0) + 1;
  state.updatedAt = Date.now();
  return { supersededIds, addedOrUpdated, evicted };
}

/**
 * Deterministic incremental extractor from new delta messages (no full-history re-summarization).
 */
export function extractIncrementalUpdates(messages = [], fromIndex = 0) {
  const updates = [];
  const slice = messages.slice(Math.max(0, fromIndex));
  const callById = new Map();

  for (const msg of slice) {
    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool-call' && block.id) callById.set(block.id, block);
      }
    } else if (msg?.type === 'function_call' && msg.call_id) {
      callById.set(msg.call_id, msg);
    }
  }

  for (const msg of slice) {
    const text = extractTextFromMessage(msg);
    if (msg?.role === 'user' && (!msg.source || msg.source.kind === 'user') && text.trim()) {
      const lines = text.split(/\r?\n/u).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        if (SUPERSEDE_CUE_RE.test(line) || DECISION_CUE_RE.test(line)) {
          updates.push({ block: 'decisions_pitfalls', text: line.slice(0, 220), meta: { sourceLine: line } });
        } else if (CONSTRAINT_CUE_RE.test(line)) {
          updates.push({ block: 'goals_constraints', text: line.slice(0, 220), meta: { sourceLine: line } });
        }
      }
      if (!lines.some(l => CONSTRAINT_CUE_RE.test(l) || SUPERSEDE_CUE_RE.test(l) || DECISION_CUE_RE.test(l)) && lines[0]) {
        updates.push({ block: 'goals_constraints', topicKey: 'current_goal', text: `当前目标：${lines[0].slice(0, 180)}`, meta: { sourceLine: lines[0] } });
      }
    }

    if ((msg?.role === 'tool' || msg?.type === 'function_call_output')) {
      const callId = msg.toolCallId ?? msg.call_id;
      const call = callById.get(callId);
      const toolName = call?.name ?? '';
      let args = {};
      try { args = JSON.parse(call?.arguments || '{}'); } catch {}

      const filePath = args.file_path ?? args.path ?? args.TargetFile;
      const isErr = msg.isError === true || /^\s*(?:Error:|\[DSH 工具执行失败\])/iu.test(text);
      if (typeof filePath === 'string' && filePath.trim()) {
        const normalizedPath = filePath.trim();
        const status = isErr ? 'failed' : /^(?:write|edit|apply_patch)/u.test(toolName) ? 'modified/unverified' : 'verified';
        updates.push({
          block: 'files_status',
          topicKey: normalizedPath,
          text: `${normalizedPath} [${status}] (${toolName})`,
        });
      }
      if (typeof args.command === 'string' && /\b(?:test|pytest|vitest|lint|typecheck|--check)\b/iu.test(args.command)) {
        const cmd = args.command.trim().slice(0, 140);
        const cmdStatus = isErr ? 'failed' : 'passed';
        updates.push({
          block: 'verification_commands',
          topicKey: cmd,
          text: `\`${cmd}\` -> ${cmdStatus}`,
        });
      }
    }
  }
  return updates;
}

/**
 * Evaluate whether governance compaction should fire:
 * 1) Active window reaches 65%-70% watermark
 * 2) Task / milestone boundary
 * 3) Topic shift
 */
export function evaluateGovernanceTrigger({
  activeTokens = 0,
  contextWindow,
  boundary,
  messages = [],
  state,
  policy,
} = {}) {
  const loaded = policy ? { policy } : loadContextPolicy();
  const gov = loaded.policy?.governance ?? DEFAULT_CONTEXT_POLICY.governance;
  const clarity = computeClarity(activeTokens, contextWindow ?? gov.default_context_window, gov);

  if (clarity.occupancyRatio >= gov.trigger_ratio_max) {
    return { shouldTrigger: true, reason: 'watermark_hard', clarity };
  }
  if (clarity.occupancyRatio >= gov.trigger_ratio_min) {
    return { shouldTrigger: true, reason: 'watermark_soft', clarity };
  }
  if (gov.trigger_on_task_boundary && ['task', 'milestone', 'task_boundary'].includes(boundary)) {
    return { shouldTrigger: true, reason: 'task_boundary', clarity };
  }
  if (gov.trigger_on_topic_shift && messages.length > 0) {
    const latestUser = [...messages].reverse().find(m => m?.role === 'user');
    const latestText = extractTextFromMessage(latestUser);
    if (latestText) {
      if (TOPIC_SHIFT_CUE_RE.test(latestText)) {
        return { shouldTrigger: true, reason: 'topic_shift', clarity };
      }
      const activeGoals = (state?.blocks?.goals_constraints ?? []).map(i => i.text).join(' ');
      if (activeGoals && latestText.length >= 12) {
        const sim = jaccardSimilarity(extractTokens(activeGoals), extractTokens(latestText));
        if (sim === 0 && messages.length >= 4) {
          return { shouldTrigger: true, reason: 'topic_shift', clarity };
        }
      }
    }
  }
  return { shouldTrigger: false, reason: null, clarity };
}

/**
 * Route LLM incremental compaction strictly via DSH low-cost bypass models
 * (never falling back to native Codex).
 */
export async function routeIncrementalCompaction({
  state,
  deltaMessages = [],
  llmCompact,
  policy,
  signal,
  logger,
} = {}) {
  const gov = policy?.governance ?? DEFAULT_CONTEXT_POLICY.governance;
  const bypassModels = (gov.compact_bypass_models ?? []).filter(m => !m.startsWith('codex-native/'));
  if (!bypassModels.length || typeof llmCompact !== 'function') {
    return { usedLlm: false, updates: [] };
  }

  return runFailOpenAsync(async () => {
    const briefSnapshot = {};
    for (const key of BLOCK_KEYS) {
      briefSnapshot[key] = (state.blocks?.[key] ?? []).map(i => ({ id: i.id, topicKey: i.topicKey, text: i.text, pinned: i.pinned }));
    }
    for (const key of BLOCK_KEYS) {
      briefSnapshot[key] = briefSnapshot[key].filter(item => {
        const message = { role: 'user', content: [{ type: 'text', text: item.text }] };
        return retireHistory([message], state)[0] === message;
      });
    }
    const promptPayload = {
      purpose: 'compaction',
      bypassModels,
      allowFallbackToNativeCodex: false,
      timeoutMs: gov.compact_timeout_ms ?? 35000,
      instructions: [
        '你是 DSH 上下文治理旁路提纯器。不要总结整篇历史，只基于【现有 5 块活跃简报】与【增量对话片段】输出 JSON 增量更新。',
        'JSON 格式：{"updates":[{"block":"goals_constraints|files_status|decisions_pitfalls|remaining_steps|verification_commands","topicKey":"可选主题键","text":"精炼事实","supersedes":"被推翻旧条目id(如有)","sourceLine":"源消息中原样的一整行(如有)"}]}',
        '若新决策推翻旧方案，必须填入 supersedes 字段或保留冲突主题键以便自动废止旧方案。只输出合法 JSON。',
      ].join('\n'),
      input: [
        {
          role: 'user',
          content: [{
            type: 'input_text',
            text: `【现有 5 块活跃简报】\n${JSON.stringify(briefSnapshot)}\n\n【增量对话片段】\n${JSON.stringify(deltaMessages.slice(-12))}`,
          }],
        },
      ],
    };

    const limit = AbortSignal.timeout(gov.compact_timeout_ms ?? 35000);
    const result = await llmCompact(promptPayload, signal ? AbortSignal.any([signal, limit]) : limit);
    const chosenModel = result?.model ?? '';
    if (chosenModel.startsWith('codex-native/') && gov.allow_fallback_to_native_codex === false) {
      throw new Error(`compaction routed unexpectedly to native codex (${chosenModel})`);
    }
    const rawText = typeof result?.text === 'string'
      ? result.text
      : result?.output?.flatMap(r => r.content ?? []).map(p => p.text ?? '').join('\n').trim();
    const jsonMatch = /\{[\s\S]*\}/u.exec(rawText ?? '');
    if (!jsonMatch) return { usedLlm: false, updates: [] };
    const parsed = JSON.parse(jsonMatch[0]);
    const sourceLines = new Set(deltaMessages.slice(-12).flatMap(message =>
      extractTextFromMessage(message).split(/\r?\n/u).map(line => line.trim()),
    ));
    const updates = Array.isArray(parsed?.updates) ? parsed.updates.filter(update => update && typeof update === 'object').map(update => {
      const { sourceLine, meta, ...item } = update;
      return sourceLines.has(sourceLine) && sourceLine && !sourceLine.startsWith('[已废止并归档:')
        ? { ...item, meta: { sourceLine } }
        : item;
    }) : [];
    return { usedLlm: true, model: chosenModel, updates };
  }, { usedLlm: false, updates: [] }, logger, 'llm_compaction_bypass');
}

/**
 * Format the governed active brief for injection into dynamic runtime context
 * (systemPrompt.context) without disturbing the static system-prompt KV-Cache prefix.
 */
export function formatBriefForPrompt(state) {
  const active = listActiveItems(state);
  if (!active.length && !state.foldedOrSuperseded?.length) return '';
  const sections = [];
  for (const key of BLOCK_KEYS) {
    const rows = (state.blocks?.[key] ?? []).filter(i => i?.status === 'active');
    if (!rows.length) continue;
    const visible = rows.filter(row => {
      const message = { role: 'user', content: [{ type: 'text', text: row.text }] };
      return retireHistory([message], state)[0] === message;
    });
    if (!visible.length) continue;
    sections.push(`${BLOCK_TITLES[key]}:\n` + visible.map(r => `- [${r.id}]${r.pinned ? '[PIN]' : ''} ${r.text}`).join('\n'));
  }
  if (!sections.length) return '';
  const clarity = state.clarity ?? computeClarity();
  return [
    `[DSH 上下文治理活跃简报 | 清晰度 ${clarity.clarityPercent}% (${clarity.level}) | 提示: 可用 context_recall 按需检索已废止或折叠内容]`,
    ...sections,
  ].join('\n');
}

/**
 * Execute one governance cycle (hot-read policy -> sync human disk edits ->
 * incremental extract -> trigger check + optional DSH bypass LLM -> supersede & persist).
 */
export async function runGovernanceCycle({
  sessionId = 'default',
  workspaceRoot,
  messages = [],
  activeTokens = 0,
  contextWindow,
  boundary,
  explicitUpdates = [],
  maskedStats,
  llmCompact,
  archive,
  policyPath,
  signal,
  allowSummary = true,
  logger,
} = {}) {
  const { policy, error } = loadContextPolicy({ policyPath, logger });
  if (error) return { skipped: true, reason: 'fail-open', promptSection: '' };
  if (!policy.enabled) {
    return { skipped: true, reason: 'disabled', promptSection: '' };
  }

  return runFailOpenAsync(async () => {
    const synced = syncStateFromDisk(null, workspaceRoot, { archive, sessionId, policy, logger });
    const state = synced.state;
    state.sessionId = String(sessionId || state.sessionId || 'default');
    if (maskedStats) {
      state.stats.maskedCount = (state.stats.maskedCount ?? 0) + (maskedStats.count ?? 0);
      state.stats.maskedBytesSaved = (state.stats.maskedBytesSaved ?? 0) + (maskedStats.bytesSaved ?? 0);
    }

    const startIndex = Math.min(messages.length, Math.max(0, state.lastGovernedSeq ?? 0));
    const deterministicUpdates = extractIncrementalUpdates(messages, startIndex);
    const allUpdates = [...deterministicUpdates, ...explicitUpdates];

    if (allUpdates.length) {
      applyStructuredUpdates(state, allUpdates, { archive, sessionId: state.sessionId, policy });
    }
    state.lastGovernedSeq = messages.length;

    const trigger = evaluateGovernanceTrigger({
      activeTokens,
      contextWindow,
      boundary,
      messages,
      state,
      policy,
    });
    state.clarity = trigger.clarity;

    let llmResult = { usedLlm: false, updates: [] };
    if (allowSummary && startIndex < messages.length && trigger.shouldTrigger && typeof llmCompact === 'function') {
      llmResult = await routeIncrementalCompaction({
        state,
        deltaMessages: retireHistory(messages.slice(startIndex), state),
        llmCompact,
        policy,
        signal,
        logger,
      });
      if (llmResult.updates.length) {
        applyStructuredUpdates(state, llmResult.updates, { archive, sessionId: state.sessionId, policy });
      }
      state.stats.compactionCount = (state.stats.compactionCount ?? 0) + 1;
    }

    persistStateToDisk(state, workspaceRoot, { policy, logger });

    return {
      skipped: false,
      triggered: trigger.shouldTrigger,
      triggerReason: trigger.reason,
      usedLlm: llmResult.usedLlm,
      model: llmResult.model,
      clarity: state.clarity,
      state,
      promptSection: formatBriefForPrompt(state),
    };
  }, { skipped: true, reason: 'fail-open', promptSection: '' }, logger, 'governance_cycle');
}
