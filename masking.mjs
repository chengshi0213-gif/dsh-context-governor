import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';

const DEFAULT_READ_ONLY_TOOLS = new Set([
  'read', 'read_file', 'grep', 'glob', 'list_files', 'list_directory', 'search_files',
  'honest_search', 'web_search', 'search_web', 'read_url', 'fetch_url',
  'browser_page', 'canvas_read_state', 'retrieve_spill', 'context_recall',
]);

const DEFAULT_SHELL_LOG_TOOLS = new Set(['pwsh', 'bash', 'terminal', 'exec_command']);

const PREVIEWABLE_RE = /^(?:read|read_file|grep|glob|list_files|list_directory|search_files)$/u;
const ERROR_OUTPUT_RE = /^\s*(?:\[DSH 工具执行失败\]|error(?:\s+\[[^\]]+\])?:|拒绝访问|permission denied)/iu;
const SHELL_WRITE_RE = /(?:>>?|\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|rm|mv|cp|mkdir|rmdir|touch|tee|sed\s+-i|git\s+(?:add|commit|push|reset|checkout|switch|merge|rebase|cherry-pick)|npm\s+install|pnpm\s+(?:add|install|remove))\b)/iu;
const SHELL_READ_LOG_RE = /\b(?:Get-Content|Select-String|Get-ChildItem|Test-Path|cat|head|tail|less|more|grep|rg|ag|find|ls|dir|type|git\s+(?:status|diff|log|show|branch|rev-parse)|node\s+--test|npm\s+(?:test|run\s+test)|pnpm\s+(?:test|run\s+test)|vitest|pytest|jest|cargo\s+test|go\s+test)\b/iu;

const RETAINED_TEXT = 3200;
const MINIMUM_HISTORY_BYTES = 96000;

function countChars(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function edgeByBytes(text, budget, fromEnd = false) {
  let bytes = 0;
  let index = fromEnd ? text.length : 0;
  while (fromEnd ? index > 0 : index < text.length) {
    let start = fromEnd ? index - 1 : index;
    if (fromEnd && start > 0 && /[\uDC00-\uDFFF]/u.test(text[start]) && /[\uD800-\uDBFF]/u.test(text[start - 1])) start--;
    const point = text.codePointAt(start);
    const width = point > 0xffff ? 2 : 1;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + size > budget) break;
    bytes += size;
    index = fromEnd ? start : index + width;
  }
  return index;
}

/**
 * Bound individual oversized tool results at the active input layer using
 * symmetric head/tail slicing without mutating disk logs.
 */
export function limitToolResults(input, maxBytes) {
  if (!Array.isArray(input) || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { input, count: 0, omitted: 0 };
  }
  let count = 0;
  let omitted = 0;
  const limited = input.map(row => {
    if (row?.type !== 'function_call_output' || typeof row.output !== 'string' || Buffer.byteLength(row.output) <= maxBytes) return row;
    const budget = maxBytes - 96;
    if (budget <= 0) return row;
    const head = edgeByBytes(row.output, Math.floor(budget * 0.6));
    const tail = edgeByBytes(row.output, Math.floor(budget * 0.4), true);
    if (head >= tail) return row;
    let removed = 0;
    for (const _ of row.output.slice(head, tail)) removed++;
    count++;
    omitted += removed;
    return { ...row, output: row.output.slice(0, head) + '\n[已截断省略 ' + removed + ' 字符]\n' + row.output.slice(tail) };
  });
  return { input: count ? limited : input, count, omitted };
}

function parseCallArgs(call) {
  if (!call?.arguments) return undefined;
  try {
    const parsed = JSON.parse(call.arguments);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractCallTarget(call) {
  const args = parseCallArgs(call);
  if (!args) return '';
  const val = args.file_path ?? args.path ?? args.TargetFile ?? args.url ?? args.query ?? args.pattern ?? args.command ?? args.SearchDirectory;
  if (typeof val === 'string' && val.trim()) {
    return val.replace(/\s+/gu, ' ').trim().slice(0, 80);
  }
  return '';
}

function isFoldableToolCall(call, policyObs) {
  const toolName = call?.name ?? '';
  if (!toolName) return false;
  const configuredFoldable = policyObs?.foldable_tools ? new Set(policyObs.foldable_tools) : DEFAULT_READ_ONLY_TOOLS;
  const shellTools = policyObs?.shell_log_tools ? new Set(policyObs.shell_log_tools) : DEFAULT_SHELL_LOG_TOOLS;

  if (shellTools.has(toolName)) {
    const args = parseCallArgs(call);
    const cmd = typeof args?.command === 'string' ? args.command.trim() : '';
    if (!cmd) return false;
    if (SHELL_WRITE_RE.test(cmd)) return false;
    return SHELL_READ_LOG_RE.test(cmd);
  }
  return configuredFoldable.has(toolName) || DEFAULT_READ_ONLY_TOOLS.has(toolName);
}

/**
 * Derive a deterministic single-line conclusion/excerpt without invoking any LLM.
 */
export function summarizeSingleLine(text, maxChars = 140) {
  const flat = String(text).replace(/\s+/gu, ' ').trim();
  if (flat.length <= maxChars) return flat;
  const head = flat.slice(0, Math.floor(maxChars * 0.65)).trim();
  const tail = flat.slice(-Math.floor(maxChars * 0.25)).trim();
  return `${head} … ${tail}`;
}

function isAlreadyFolded(text) {
  return /^\[Folded\s+/u.test(text) || /^\[Observation Masked:/u.test(text);
}

/**
 * Keep the most recent `keepRecentRounds` rounds intact and deterministically
 * mask older large read-only tool outputs (files, webpages, read-only logs)
 * on the active input layer while keeping the prefix append-stable for KV-Cache.
 * Raw disk logs stay untouched, and optional `onMasked` indexes originals into
 * the cold archive.
 */
export function foldOlderReadOnlyToolOutputs(input, options = {}) {
  const loaded = options.policy
    ? { policy: options.policy }
    : loadContextPolicy({ policyPath: options.policyPath, logger: options.logger });
  const obs = loaded.policy?.observation_masking ?? DEFAULT_CONTEXT_POLICY.observation_masking;

  if (!loaded.policy?.enabled || !obs.enabled) {
    return { input, removedBytes: 0, foldedCount: 0, maskedItems: [] };
  }

  return runFailOpenSync(() => {
    if (!Array.isArray(input) || !input.length) {
      return { input, removedBytes: 0, foldedCount: 0, maskedItems: [] };
    }

    const keepRecentRounds = options.keepRecentRounds ?? obs.keep_recent_rounds ?? 3;
    const minBytes = options.minBytes ?? obs.min_bytes ?? 1200;
    const excerptChars = options.summaryExcerptChars ?? obs.summary_excerpt_chars ?? 120;
    const preserveErrors = options.preserveErrors ?? obs.preserve_error_outputs ?? true;

    const userIndices = [];
    const toolOutputIndices = [];
    const callById = new Map();
    for (let i = 0; i < input.length; i++) {
      const row = input[i];
      if (row?.role === 'user') userIndices.push(i);
      if (row?.type === 'function_call' && row.call_id) callById.set(row.call_id, row);
      if (row?.type === 'function_call_output') toolOutputIndices.push(i);
    }

    const userBoundary = userIndices.length > keepRecentRounds
      ? userIndices[userIndices.length - keepRecentRounds]
      : 0;
    const toolBoundary = toolOutputIndices.length > keepRecentRounds
      ? toolOutputIndices[toolOutputIndices.length - keepRecentRounds]
      : 0;
    const boundary = userBoundary > 0 && toolBoundary > 0
      ? Math.min(userBoundary, toolBoundary)
      : Math.max(userBoundary, toolBoundary);

    if (boundary <= 0) {
      return { input, removedBytes: 0, foldedCount: 0, maskedItems: [] };
    }

    let removedBytes = 0;
    let foldedCount = 0;
    const maskedItems = [];

    const next = input.map((row, index) => {
      if (index >= boundary || row?.type !== 'function_call_output' || typeof row.output !== 'string') return row;
      if (isAlreadyFolded(row.output)) return row;
      const call = callById.get(row.call_id);
      const toolName = call?.name ?? '';
      if (!isFoldableToolCall(call, obs)) return row;
      if (preserveErrors && ERROR_OUTPUT_RE.test(row.output)) return row;

      const bytes = Buffer.byteLength(row.output, 'utf8');
      if (bytes < minBytes) return row;

      const chars = countChars(row.output);
      const target = extractCallTarget(call);
      const excerpt = summarizeSingleLine(row.output, excerptChars);

      let recallId;
      if (typeof options.onMasked === 'function') {
        const archived = options.onMasked({
          callId: row.call_id,
          toolName,
          target,
          chars,
          bytes,
          excerpt,
          output: row.output,
        });
        if (typeof archived === 'string' && archived) recallId = archived;
      }

      const recallTag = recallId ? `, recall=${recallId}` : '';
      const summary = `[Folded ${toolName}${target ? `(${target})` : ''}, ${chars} chars, ${bytes} bytes${recallTag}: ${excerpt}]`;
      const summaryBytes = Buffer.byteLength(summary, 'utf8');
      if (summaryBytes >= bytes) return row;

      removedBytes += bytes - summaryBytes;
      foldedCount++;
      maskedItems.push({ callId: row.call_id, toolName, target, chars, bytes, recallId, summary });
      return { ...row, output: summary };
    });

    return foldedCount
      ? { input: next, removedBytes, foldedCount, maskedItems }
      : { input, removedBytes: 0, foldedCount: 0, maskedItems: [] };
  }, { input, removedBytes: 0, foldedCount: 0, maskedItems: [] }, options.logger, 'observation_masking');
}

/**
 * Legacy-compatible read-only history compaction helper migrated from
 * `dsh-subscription-models/auto-context.mjs`.
 */
export function compactReadOnlyHistory(input, options = {}) {
  return runFailOpenSync(() => {
    if (!Array.isArray(input) || !input.length) return { input, removedBytes: 0 };
    const boundary = input.findLastIndex(row => row?.role === 'user');
    if (boundary < 0) return { input, removedBytes: 0 };
    const before = input.slice(0, boundary);
    const callNames = new Map(before.filter(row => row?.type === 'function_call').map(row => [row.call_id, row.name]));
    const eligible = before.filter(row => row?.type === 'function_call_output' &&
      PREVIEWABLE_RE.test(callNames.get(row.call_id) ?? '') &&
      typeof row.output === 'string' && row.output.length > RETAINED_TEXT &&
      !ERROR_OUTPUT_RE.test(row.output));
    const older = eligible.slice(0, -3);
    if (older.reduce((sum, row) => sum + Buffer.byteLength(row.output), 0) < MINIMUM_HISTORY_BYTES) {
      return { input, removedBytes: 0 };
    }
    const replacements = new Map(older.map(row => [row, row.output.slice(0, 1920) +
      '\n[Older read-only output shortened. Use the recorded tool and its original arguments to reread details if needed. Previously executed writes and their results are retained.]\n' +
      row.output.slice(-768)]));
    let removedBytes = 0;
    const compacted = input.map(row => {
      if (!replacements.has(row)) return row;
      const output = replacements.get(row);
      removedBytes += Buffer.byteLength(row.output) - Buffer.byteLength(output);
      return { ...row, output };
    });
    return { input: compacted, removedBytes };
  }, { input, removedBytes: 0 }, options.logger, 'compact_readonly_history');
}

/**
 * Also support DSH session derived messages (`{ role: 'assistant', content: [{ type: 'tool-call' }] }`
 * and `{ role: 'tool', toolCallId, isError, content: [{ type: 'text' }] }`) in pre-step hooks
 * without mutating disk session logs.
 */
export function maskSessionMessages(messages, options = {}) {
  const loaded = options.policy
    ? { policy: options.policy }
    : loadContextPolicy({ policyPath: options.policyPath, logger: options.logger });
  const obs = loaded.policy?.observation_masking ?? DEFAULT_CONTEXT_POLICY.observation_masking;
  if (!loaded.policy?.enabled || !obs.enabled) {
    return { messages, removedBytes: 0, foldedCount: 0, maskedItems: [] };
  }

  return runFailOpenSync(() => {
    if (!Array.isArray(messages) || !messages.length) {
      return { messages, removedBytes: 0, foldedCount: 0, maskedItems: [] };
    }
    const keepRecentRounds = options.keepRecentRounds ?? obs.keep_recent_rounds ?? 3;
    const minBytes = options.minBytes ?? obs.min_bytes ?? 1200;
    const excerptChars = options.summaryExcerptChars ?? obs.summary_excerpt_chars ?? 120;
    const preserveErrors = options.preserveErrors ?? obs.preserve_error_outputs ?? true;

    const userIndices = [];
    const callById = new Map();

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg?.role === 'user' && (!msg.source || msg.source.kind === 'user')) userIndices.push(i);
      if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'tool-call' && block.id) callById.set(block.id, block);
        }
      }
    }

    const boundary = userIndices.length > keepRecentRounds
      ? userIndices[userIndices.length - keepRecentRounds]
      : 0;
    if (boundary <= 0) return { messages, removedBytes: 0, foldedCount: 0, maskedItems: [] };

    let removedBytes = 0;
    let foldedCount = 0;
    const maskedItems = [];

    const next = messages.map((msg, index) => {
      if (index >= boundary || msg?.role !== 'tool' || !Array.isArray(msg.content)) return msg;
      if (preserveErrors && msg.isError) return msg;
      if (msg.content.some(b => b?.type !== 'text')) return msg;
      const output = msg.content.map(b => b.text ?? '').join('');
      if (!output || isAlreadyFolded(output)) return msg;
      if (preserveErrors && ERROR_OUTPUT_RE.test(output)) return msg;

      const call = callById.get(msg.toolCallId);
      if (!isFoldableToolCall(call, obs)) return msg;

      const bytes = Buffer.byteLength(output, 'utf8');
      if (bytes < minBytes) return msg;

      const chars = countChars(output);
      const target = extractCallTarget(call);
      const excerpt = summarizeSingleLine(output, excerptChars);

      let recallId;
      if (typeof options.onMasked === 'function') {
        const archived = options.onMasked({
          callId: msg.toolCallId,
          toolName: call.name,
          target,
          chars,
          bytes,
          excerpt,
          output,
        });
        if (typeof archived === 'string' && archived) recallId = archived;
      }

      const recallTag = recallId ? `, recall=${recallId}` : '';
      const summary = `[Folded ${call.name}${target ? `(${target})` : ''}, ${chars} chars, ${bytes} bytes${recallTag}: ${excerpt}]`;
      const summaryBytes = Buffer.byteLength(summary, 'utf8');
      if (summaryBytes >= bytes) return msg;

      removedBytes += bytes - summaryBytes;
      foldedCount++;
      maskedItems.push({ callId: msg.toolCallId, toolName: call.name, target, chars, bytes, recallId, summary });
      return { ...msg, content: [{ type: 'text', text: summary }] };
    });

    return foldedCount
      ? { messages: next, removedBytes, foldedCount, maskedItems }
      : { messages, removedBytes: 0, foldedCount: 0, maskedItems: [] };
  }, { messages, removedBytes: 0, foldedCount: 0, maskedItems: [] }, options.logger, 'mask_session_messages');
}
