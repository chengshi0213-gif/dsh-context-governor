import { retireHistory, visibleBriefItem } from './retired-history.mjs';
import { hasErrorSignal } from './recall.mjs';
import { createHash } from 'node:crypto';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenAsync } from './policy.mjs';
import {
  BLOCK_KEYS,
  BLOCK_TITLES,
  computeClarity,
  createStateDraft,
  dropItem,
  enforceActiveSoftCap,
  listActiveItems,
  needsStatePersistence,
  persistStateToDisk,
  syncStateFromDisk,
} from './state.mjs';

const SUPERSEDE_CUE_RE = /(?:推翻|改用|改为|替代|放弃|不再使用|弃用|换成|废止|撤销|instead of|replace|switch(?:ed|ing)? to|deprecated?|no longer use|override)/iu;
const CONSTRAINT_CUE_RE = /(?:必须|严禁|禁止|不得|只能|不要|保留|约束|hard constraint|must|never|do not|only)/iu;
const DECISION_CUE_RE = /(?:拍板|决定|采用|选定|确认方案|避坑|教训|注意|\b(?:pitfalls?|decided|decisions?|we (?:chose|opted for|will use))\b)/iu;
const CONTINUATION_RE = /^(?:请?(?:继续(?:做|执行|往下做)?|接着做|按刚才的方案(?:继续|执行|做)?)(?:吧|下去)?|(?:please\s+)?(?:continue|go\s+on)(?:\s+please)?)[\s。.!！,，…]*$/iu;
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
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map(part => part?.text ?? '').filter(Boolean).join('\n');
  }
  return '';
}

const DEBUG_TEXT = /(?:排查|调试|修复|崩溃|\b(?:debug|bug|fix)\b)/iu;
const VERIFY_TEXT = /(?:验证|验收|测试|构建|编译|回归|\b(?:verify|validate|tests?|pytest|vitest|jest|build|lint|typecheck|tsc|passed)\b|--check\b)/iu;
const IMPLEMENT_TEXT = /(?:实现|编写|写入|修改|编辑|新增|重构|\b(?:implement|edit|write|modify|refactor|apply_patch|set-content)\b)/iu;
const EXPLORE_TEXT = /(?:阅读|读取|查看|搜索|检索|查找|分析|调研|探索|\b(?:read|grep|rg|search|explore|inspect|find|cat|get-content)\b)/iu;

function callArgs(fn) {
  let args = fn?.arguments ?? fn?.input ?? fn?.args;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { /* Plain shell command. */ }
  }
  return typeof args === 'string' ? { command: args } : args ?? {};
}

function callPhase(call, parsedArgs) {
  const fn = call.function ?? call;
  const name = String(fn.name ?? fn.toolName ?? '').replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ');
  if (DEBUG_TEXT.test(name) || hasErrorSignal(name)) return 'debug';
  if (IMPLEMENT_TEXT.test(name) || /\b(?:patch|multiedit|create file)\b/iu.test(name)) return 'implement';
  if (VERIFY_TEXT.test(name) || /\bcheck\b/iu.test(name)) return 'verify';
  if (EXPLORE_TEXT.test(name) || /\b(?:glob|list|fetch|view|get content)\b/iu.test(name)) return 'explore';
  const args = parsedArgs ?? callArgs(fn);
  const command = args.command ?? args.cmd ?? '';
  // A filename such as auth.test.ts is not evidence that the test ran.
  if (/^\s*(?:cat|head|tail|rg|grep|Get-Content|Select-String)\s/iu.test(command)) return 'explore';
  if (VERIFY_TEXT.test(command)) return 'verify';
  if (IMPLEMENT_TEXT.test(command)) return 'implement';
  if (EXPLORE_TEXT.test(command)) return 'explore';
  return null;
}

// Prefer the latest concrete action in the current turn. A successful read
// may contain source code mentioning errors, so only inspect result diagnostics.
export function classifyTaskPhase(messages = []) {
  let hint;
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 24); i--) {
    const msg = messages[i];
    if (!msg || msg.source?.kind === 'runtime-context' || msg.source?.kind === 'skill-invocation') continue;
    const result = msg.role === 'tool' || msg.type === 'function_call_output';
    const text = extractTextFromMessage(msg);
    if (msg.isError || msg.is_error || msg.error || msg.exitCode > 0) return 'debug';
    const diagnostic = text.length > 1536 ? text.slice(0, 1024) + '\n' + text.slice(-512) : text;
    if (result && msg.isError !== false && hasErrorSignal(diagnostic)) return 'debug';
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const calls = blocks.filter(block => ['tool-call', 'tool_use', 'function_call'].includes(block?.type));
    if (Array.isArray(msg.tool_calls)) calls.push(...msg.tool_calls);
    if (msg.type === 'function_call' || msg.type === 'tool-call' || result) calls.push(msg);
    for (const call of calls.reverse()) {
      const phase = call && callPhase(call);
      if (phase) return phase;
    }
    if (result) {
      if (/\b(?:tests? passed|build succeeded|all passed)\b|测试通过|构建成功/iu.test(diagnostic)) return 'verify';
      continue;
    }
    if (!hint && text) {
      if (DEBUG_TEXT.test(text) || hasErrorSignal(text)) hint = 'debug';
      else if (IMPLEMENT_TEXT.test(text)) hint = 'implement';
      else if (VERIFY_TEXT.test(text)) hint = 'verify';
      else if (EXPLORE_TEXT.test(text)) hint = 'explore';
    }
    if (msg.role === 'user') break;
  }
  return hint ?? 'chat';
}

const NEGATIVE = /(?:禁止|不得|不要|不再|废止|撤销|弃用|停用|禁用|关闭|移除|删除|放弃|\b(?:never|do not|no longer|disable[ds]?|remove[ds]?|delete[ds]?|drop|avoid|off|false)\b)/iu;
const POSITIVE = /(?:启用|开启|打开|保留|使用|采用|允许|必须|\b(?:enable[ds]?|keep|retain|use|allow|on|true)\b)/iu;
const GENERIC_TOPIC = /^(?:配置|决策|方案|约束|决定|注意|config|decision|plan|constraint)$/iu;

function decisionSlots(text) {
  const paths = new Set(), names = new Set(), values = new Map();
  // Remove paths first so a shared filename or extension cannot be mistaken
  // for a shared key in two different directories.
  const rest = text.replace(/[\w.@/\\:\-\p{Script=Han}]+/gu, token => {
    if (!/[\\/]/u.test(token) && !/\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|toml|ini|cfg|md|txt|py|go|rs|java|css|html|sh|env)\b/iu.test(token)) return token;
    const path = token.replace(/^\p{Script=Han}+(?=[a-zA-Z]|\.[\\/])/u, '').replace(/(\.[a-z0-9]+)\p{Script=Han}+$/iu, '$1');
    paths.add(path.replace(/[\\/]+/gu, '/').replace(/^\.\//u, '').replace(/[.:]$/u, '').toLowerCase());
    return token.replace(path, ' ');
  });
  const symbols = rest.replace(/(?<![\w$.-])[`"']?([a-z_$][\w$.-]*)[`"']?\s*(?:=|[:：]|设为|设置为|改为|改成)\s*[`"']?([\w.-]+)[`"']?/giu, (match, key, value) => {
    if (GENERIC_TOPIC.test(key)) return match;
    names.add(key.toLowerCase());
    values.set(key.toLowerCase(), value.toLowerCase());
    return ' ';
  });
  for (const [token] of symbols.matchAll(/`[a-zA-Z_$][\w$.-]*(?:\(\))?`|[a-zA-Z_$][\w$.-]*/gu)) {
    const name = token.replace(/[`()]/gu, '').replace(/\.$/u, '');
    if (token.startsWith('`') || /[._]|[a-z][A-Z]/u.test(name)) {
      if (!/^(?:true|false|on|off)$/iu.test(name)) names.add(name.toLowerCase());
    }
  }
  if (!paths.size && !names.size) {
    const subject = /(?:\b(?:use|enable|disable|remove|keep|replace|drop)\s+|(?:启用|禁用|开启|关闭|使用|弃用|保留|删除)\s*)([a-z_$][\w$-]*)/iu.exec(rest)?.[1];
    if (subject && !/^(?:a|an|the|this|that)$/iu.test(subject)) names.add(subject.toLowerCase());
  }
  const polarity = NEGATIVE.test(rest) ? -1 : POSITIVE.test(rest) ? 1 : 0;
  return { paths, names, values, polarity };
}

function compareSlots(old, next) {
  if (old.values.size && next.values.size && ![...old.values.keys()].some(key => next.values.has(key))) return 'different';
  let shared = false;
  for (const field of ['paths', 'names']) {
    if (!old[field].size || !next[field].size) continue;
    if (![...old[field]].some(name => next[field].has(name))) return 'different';
    shared = true;
  }
  if (!shared) return (old.paths.size || old.names.size) && (next.paths.size || next.names.size) ? 'different' : 'unknown';
  for (const [key, value] of old.values) {
    if (next.values.has(key) && next.values.get(key) !== value) return 'opposite';
  }
  return old.polarity * next.polarity < 0 ? 'opposite' : 'same';
}

export function isSupersedeConflict(existingItem, newItem) {
  if (!existingItem || existingItem.status !== 'active' || !newItem) return false;
  if (newItem.supersedes && newItem.supersedes === existingItem.id) return true;
  if (existingItem.text.trim() === newItem.text.trim()) return false;
  const sameTopic = newItem.topicKey && newItem.topicKey === existingItem.topicKey && !GENERIC_TOPIC.test(newItem.topicKey);
  // A specific structured topic can intentionally change its implementation.
  // Repeated headings inferred from prose still need an entity check.
  if (sameTopic && existingItem.text.split(/[:：]/u, 1)[0].trim() !== newItem.topicKey) return true;
  const relation = compareSlots(decisionSlots(existingItem.text), decisionSlots(newItem.text));
  if (relation === 'different') return false;
  if (relation === 'opposite' || sameTopic) return true;
  if (!SUPERSEDE_CUE_RE.test(newItem.text)) return false;
  if (relation === 'same') return true;

  const oldSubject = String(existingItem.topicKey || existingItem.text.split(/[:：]/u)[0] || '').trim().toLowerCase();
  const newLower = newItem.text.toLowerCase();
  if (oldSubject.length >= 2 && !GENERIC_TOPIC.test(oldSubject) && newLower.includes(oldSubject)) {
    return true;
  }

  const oldTokens = extractTokens(existingItem.text);
  const newTokens = extractTokens(newItem.text);
  // Boilerplate alone (e.g. "for the default service") is not a subject.
  for (const word of ['the', 'for', 'in', 'on', 'of', 'to', 'and', 'with', 'use', 'all', 'default', 'service', 'config', 'policy']) {
    oldTokens.delete(word);
    newTokens.delete(word);
  }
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
    const inferred = text.split(/[:：](?![\\/])/u, 2);
    const topicKey = typeof raw.topicKey === 'string' && raw.topicKey.trim()
      ? raw.topicKey.trim()
      : (inferred.length > 1 ? inferred[0].trim().slice(0, 48) : undefined);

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
        const conflict = isSupersedeConflict(existing, { ...candidate, supersedes: raw.supersedes });
        if (existing.id === candidate.id && (conflict || !raw.id)) {
          candidate.id = makeItemId(raw.block, text);
        }
        if (existing.id === candidate.id) continue;
        if (conflict) {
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
    state.stats.coldEntriesCount = archive.countEntries?.(sessionId) ?? archive.listEntries(sessionId).length;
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
  const callById = new Map();

  function rememberCalls(msg) {
    if (msg?.role === 'assistant') {
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (['tool-call', 'tool_use', 'function_call'].includes(block?.type)) {
          const id = block.call_id ?? block.id;
          if (id) callById.set(id, block);
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) if (call?.id) callById.set(call.id, call.function ?? call);
      }
    }
    if (msg?.type === 'function_call' && msg.call_id) {
      callById.set(msg.call_id, msg);
    }
  }

  const start = Math.max(0, fromIndex);
  let lookback = start - 1;
  for (let i = start; i < messages.length; i++) {
    const msg = messages[i];
    rememberCalls(msg);
    if (msg?.role === 'user') lookback = -1;
    const text = extractTextFromMessage(msg);
    if (msg?.role === 'user' && (!msg.source || msg.source.kind === 'user') && text.trim()) {
      const lines = text.split(/\r?\n/u).map(l => l.trim()).filter(l => l && !CONTINUATION_RE.test(l));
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

    if (msg?.role === 'tool' || msg?.type === 'function_call_output') {
      const callId = msg.toolCallId ?? msg.call_id ?? msg.tool_call_id;
      if (!callId) continue;
      // A result can arrive in a later cycle. Only consult preceding call
      // metadata in this turn, never extract updates from old messages again.
      while (!callById.has(callId) && lookback >= 0) {
        const prior = messages[lookback--];
        if (prior?.role === 'user') {
          lookback = -1;
          break;
        }
        rememberCalls(prior);
      }
      const call = callById.get(callId);
      if (!call) continue;
      const toolName = call.name ?? call.toolName ?? '';
      const args = callArgs(call);

      const filePath = args.file_path ?? args.filePath ?? args.path ?? args.TargetFile;
      const command = args.command ?? args.cmd;
      const phase = callPhase(call, args);
      const isErr = msg.isError || msg.is_error || msg.error || msg.exitCode > 0 ||
        /^\s*(?:Error:|\[DSH 工具执行失败\])/iu.test(text) ||
        (phase === 'verify' && msg.isError !== false && hasErrorSignal(text));
      if (typeof filePath === 'string' && filePath.trim()) {
        const normalizedPath = filePath.trim();
        const status = isErr ? 'failed' : phase === 'implement' ? 'modified' :
          phase === 'verify' ? 'verified' : phase === 'explore' ? 'read' : 'unverified';
        const label = status === 'read' || status === 'modified' ? `${status}/unverified` : status;
        updates.push({
          block: 'files_status',
          topicKey: normalizedPath,
          text: `${normalizedPath} [${label}] (${toolName})`,
          meta: { status },
        });
      }
      if (typeof command === 'string' && phase === 'verify') {
        const cmd = command.trim().slice(0, 140);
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
 * 1) Active window reaches 45%-50% watermark or >= 100K tokens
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
  const tokenLimit = gov.trigger_tokens_max ?? 100000;

  if (clarity.activeTokens >= tokenLimit || clarity.occupancyRatio >= gov.trigger_ratio_max) {
    return { shouldTrigger: true, reason: 'watermark_hard', clarity };
  }
  if (clarity.occupancyRatio >= gov.trigger_ratio_min) {
    return { shouldTrigger: true, reason: 'watermark_soft', clarity };
  }
  if (gov.trigger_on_task_boundary && ['task', 'milestone', 'task_boundary'].includes(boundary)) {
    return { shouldTrigger: true, reason: 'task_boundary', clarity };
  }
  if (gov.trigger_on_topic_shift && messages.length > 0) {
    const latestUser = messages.findLast(m => m?.role === 'user' && (!m.source || m.source.kind === 'user'));
    const latestText = extractTextFromMessage(latestUser).trim();
    if (latestText && !CONTINUATION_RE.test(latestText)) {
      if (TOPIC_SHIFT_CUE_RE.test(latestText)) {
        return { shouldTrigger: true, reason: 'topic_shift', clarity };
      }
      const goals = state?.blocks?.goals_constraints ?? [];
      const activeGoals = goals.find(i => i.topicKey === 'current_goal')?.text ?? goals.map(i => i.text).join(' ');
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
    const visible = visibleBriefItem(state);
    for (const key of BLOCK_KEYS) {
      briefSnapshot[key] = (state.blocks?.[key] ?? []).filter(visible)
        .map(i => ({ id: i.id, topicKey: i.topicKey, text: i.text, pinned: i.pinned }));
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
  }, { usedLlm: false, updates: [] }, logger, 'llm_compaction_bypass', policy);
}

/**
 * Format the governed active brief for injection into dynamic runtime context
 * (systemPrompt.context) without disturbing the static system-prompt KV-Cache prefix.
 */
export function formatBriefForPrompt(state) {
  const active = listActiveItems(state);
  if (!active.length && !state.foldedOrSuperseded?.length) return '';
  const sections = [];
  const isVisible = visibleBriefItem(state);
  for (const key of BLOCK_KEYS) {
    const rows = (state.blocks?.[key] ?? []).filter(i => i?.status === 'active');
    if (!rows.length) continue;
    const visible = rows.filter(isVisible);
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
 * trigger against prior goal -> incremental extract + optional DSH bypass LLM -> persist).
 */
export async function runGovernanceCycle({
  sessionId = 'default',
  workspaceRoot,
  currentState,
  syncedState,
  policy: loadedPolicy,
  messages = [],
  activeTokens = 0,
  contextWindow,
  boundary,
  explicitUpdates = [],
  maskedStats,
  taskPhase,
  llmCompact,
  archive,
  policyPath,
  signal,
  allowSummary = true,
  logger,
} = {}) {
  const { policy, error } = loadedPolicy ? { policy: loadedPolicy } : loadContextPolicy({ policyPath, logger });
  if (error) return { skipped: true, reason: 'fail-open', promptSection: '' };
  if (!policy.enabled) {
    return { skipped: true, reason: 'disabled', promptSection: '' };
  }

  return runFailOpenAsync(async () => {
    const previous = syncedState?.sessionId === String(sessionId) ? syncedState :
      syncStateFromDisk(currentState, workspaceRoot, { archive, sessionId, policy, logger, deferPersist: true }).state;
    const trigger = evaluateGovernanceTrigger({
      activeTokens, contextWindow, boundary, messages, state: previous, policy,
    });
    const phase = taskPhase ?? classifyTaskPhase(messages);
    const startIndex = Math.min(messages.length, Math.max(0, previous.lastGovernedSeq ?? 0));
    const dirty = needsStatePersistence(previous) || previous.lastGovernedSeq !== messages.length ||
      previous.stats.taskPhase !== phase || maskedStats?.count || maskedStats?.bytesSaved || explicitUpdates.length ||
      Object.keys(trigger.clarity).some(key => previous.clarity?.[key] !== trigger.clarity[key]);

    // Publish the cursor and the updates together. A failed write or compaction
    // must leave the previous goal and delta available for the next request.
    const state = dirty ? createStateDraft(previous) : previous;
    if (dirty) {
      state.stats.taskPhase = phase;
      state.clarity = trigger.clarity;
      state.lastGovernedSeq = messages.length;
    }
    if (dirty && maskedStats) {
      state.stats.maskedCount = (state.stats.maskedCount ?? 0) + (maskedStats.count ?? 0);
      state.stats.maskedBytesSaved = (state.stats.maskedBytesSaved ?? 0) + (maskedStats.bytesSaved ?? 0);
    }

    const deterministicUpdates = extractIncrementalUpdates(messages, startIndex);
    const allUpdates = [...deterministicUpdates, ...explicitUpdates];

    if (allUpdates.length) {
      applyStructuredUpdates(state, allUpdates, { archive, sessionId: state.sessionId, policy });
    }

    let llmResult = { usedLlm: false, updates: [] };
    if (allowSummary && startIndex < messages.length && trigger.shouldTrigger &&
        policy.governance?.compact_bypass_models?.length && typeof llmCompact === 'function') {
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
      if (llmResult.usedLlm) {
        state.stats.compactionCount = (state.stats.compactionCount ?? 0) + 1;
      }
    }

    const promptSection = formatBriefForPrompt(state);
    if (dirty && !persistStateToDisk(state, workspaceRoot, { policy, logger }).ok) {
      throw new Error('governance state persistence failed');
    }

    return {
      skipped: false,
      triggered: trigger.shouldTrigger,
      triggerReason: trigger.reason,
      usedLlm: llmResult.usedLlm,
      model: llmResult.model,
      clarity: state.clarity,
      state,
      promptSection,
    };
  }, { skipped: true, reason: 'fail-open', promptSection: '' }, logger, 'governance_cycle', policy);
}
