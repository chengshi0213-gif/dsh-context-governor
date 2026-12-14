import { posix, win32 } from 'node:path';
import { classifyTaskPhase } from './governor.mjs';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';
import { hasErrorSignal } from './recall.mjs';
import { differentialKey, differentialSummary } from './tool-dedup.mjs';

const DEFAULT_READ_ONLY_TOOLS = new Set([
  'read', 'read_file', 'grep', 'glob', 'list_files', 'list_directory', 'search_files',
  'honest_search', 'web_search', 'search_web', 'read_url', 'fetch_url',
  'browser_page', 'canvas_read_state', 'retrieve_spill', 'context_recall',
]);

const DEFAULT_SHELL_LOG_TOOLS = new Set(['pwsh', 'bash', 'terminal', 'exec_command']);
const FILE_READ_RE = /^(?:read|read_file)$/iu;
const FILE_WRITE_RE = /^(?:(?:multi_?)?edit|write|create|patch)(?:_?file)?$|^(?:apply_patch|(?:multi_)?replace_file_content|write_to_file)$/iu;

const PREVIEWABLE_RE = /^(?:read|read_file|grep|glob|list_files|list_directory|search_files)$/u;
const ERROR_OUTPUT_RE = /^\s*(?:\[DSH 工具执行失败\]|error(?:\s+\[[^\]]+\])?:|拒绝访问|permission denied)/iu;
const SHELL_WRITE_RE = /(?:>>?|\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|rm|mv|cp|mkdir|rmdir|touch|tee|sed\s+-i|git\s+(?:add|commit|push|reset|checkout|switch|merge|rebase|cherry-pick)|npm\s+install|pnpm\s+(?:add|install|remove))\b)/iu;
const SHELL_READ_LOG_RE = /\b(?:Get-Content|Select-String|Get-ChildItem|Test-Path|cat|head|tail|less|more|grep|rg|ag|find|ls|dir|type|git\s+(?:status|diff|log|show|branch|rev-parse)|node\s+--test|npm\s+(?:test|run\s+test)|pnpm\s+(?:test|run\s+test)|vitest|pytest|jest|cargo\s+test|go\s+test)\b/iu;

const RETAINED_TEXT = 3200;
const MINIMUM_HISTORY_BYTES = 96000;

const outputCache = new WeakMap();
const argumentCache = new WeakMap();
const sizeCache = new WeakMap();
const projectionKeys = new WeakMap();
const toolSets = new WeakMap();

function toolSet(names, fallback) {
  if (!names) return fallback;
  const cached = toolSets.get(names);
  if (cached && names.length === cached.names.length && names.every((name, i) => name === cached.names[i])) {
    return cached.set;
  }
  const set = new Set(names);
  toolSets.set(names, { names: [...names], set });
  return set;
}

function outputInfo(row, blocks) {
  let info = outputCache.get(row);
  if (!blocks) {
    if (info?.output !== row.output) info = { output: row.output };
  } else {
    if (!info?.parts || info.parts.length !== blocks.length ||
        !blocks.every((block, i) => typeof block.text === 'string' && block.text === info.parts[i])) {
      const parts = blocks.map(block => block.text ?? '');
      info = { parts, output: parts.join('') };
    }
  }
  outputCache.set(row, info);
  info.bytes ??= Buffer.byteLength(info.output);
  return info;
}

function excerptFor(info, limit) {
  if (info.limit !== limit) {
    info.excerpt = summarizeSingleLine(info.output, limit);
    info.limit = limit;
  }
  return info.excerpt;
}

// Only cache plain messages with flat content blocks. Snapshot primitive values
// so edits to a reused message or block invalidate the size without copying text.
function flatSnapshot(row, message = false) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype || typeof row.toJSON === 'function') return;
  const copy = { ...row };
  for (const key of Object.keys(copy)) {
    const value = copy[key];
    if (message && key === 'content' && Array.isArray(value)) {
      if (typeof value.toJSON === 'function') return;
      copy.content = value.map(block => flatSnapshot(block));
      if (copy.content.includes(undefined)) return;
    } else if (message && key === 'source' && value && typeof value === 'object') {
      copy.source = flatSnapshot(value);
      if (!copy.source) return;
    } else if (value !== null && typeof value === 'object') return;
  }
  return copy;
}

function matchesSnapshot(row, snapshot, message = false) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype || typeof row.toJSON === 'function') return false;
  const keys = Object.keys(row);
  if (keys.length !== Object.keys(snapshot).length) return false;
  return keys.every(key => {
    if (!Object.hasOwn(snapshot, key)) return false;
    const value = row[key];
    const saved = snapshot[key];
    if (message && key === 'source' && saved && typeof saved === 'object') return matchesSnapshot(value, saved);
    if (message && key === 'content' && Array.isArray(saved)) {
      if (!Array.isArray(value) || value.length !== saved.length || typeof value.toJSON === 'function') return false;
      return saved.every((block, i) => matchesSnapshot(value[i], block));
    }
    return value === saved;
  });
}

export function serializedMessageLength(messages, utf8) {
  const measure = text => utf8 ? Buffer.byteLength(text) : text.length;
  if (typeof messages.toJSON === 'function') return measure(JSON.stringify(messages));
  let length = 2 + Math.max(0, messages.length - 1); // brackets and commas
  for (const message of messages) {
    const source = projectionKeys.get(message) ?? message;
    let cached = sizeCache.get(source);
    if (!cached || !matchesSnapshot(message, cached.snapshot, true)) {
      const snapshot = flatSnapshot(message, true);
      if (!snapshot) {
        if (typeof message?.toJSON === 'function') return measure(JSON.stringify(messages));
        length += measure(JSON.stringify(message) ?? 'null');
        continue;
      }
      const text = JSON.stringify(message);
      cached = { snapshot, bytes: Buffer.byteLength(text), units: text.length };
      sizeCache.set(source, cached);
    }
    length += utf8 ? cached.bytes : cached.units;
  }
  return length;
}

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
    if (row?.type !== 'function_call_output' || typeof row.output !== 'string' || outputInfo(row).bytes <= maxBytes) return row;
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
  const raw = call?.arguments ?? call?.input ?? call?.args;
  if (!raw) return undefined;
  if (typeof raw === 'object') return raw;
  const cached = argumentCache.get(call);
  if (cached && cached.raw === raw) return cached.args;
  try {
    const parsed = JSON.parse(raw);
    const args = parsed && typeof parsed === 'object' ? parsed : undefined;
    if (typeof raw === 'string') argumentCache.set(call, { raw, args });
    return args;
  } catch {
    return undefined;
  }
}

function extractCallTarget(call) {
  const args = parseCallArgs(call);
  if (!args) return '';
  const val = fileArgument(args) ?? args.url ?? args.query ?? args.pattern ?? args.command ?? args.cmd ?? args.SearchDirectory;
  if (typeof val === 'string' && val.trim()) {
    return val.replace(/\s+/gu, ' ').trim().slice(0, 80);
  }
  return '';
}

function isFoldableToolCall(call, configuredFoldable, shellTools, phase) {
  const toolName = call?.name ?? '';
  if (!toolName || FILE_WRITE_RE.test(toolName)) return false;
  if (phase === 'verify' && classifyTaskPhase([call]) === 'verify') return false;

  if (shellTools.has(toolName)) {
    const args = parseCallArgs(call);
    const cmd = args?.command ?? args?.cmd;
    if (typeof cmd !== 'string' || SHELL_WRITE_RE.test(cmd)) return false;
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

function fileKey(path) {
  if (typeof path !== 'string' || !path.trim()) return;
  // Use the original path, not the abbreviated display target.
  if (process.platform === 'win32' || /^[a-z]:[\\/]/iu.test(path)) return win32.normalize(path).toLowerCase();
  return posix.normalize(path.replaceAll('\\', '/'));
}

function fileArgument(args) {
  return args?.file_path ?? args?.filePath ?? args?.path ?? args?.TargetFile;
}

function failedResult(row) {
  return row.isError || row.is_error || row.error || row.exitCode > 0 || row.exit_code > 0;
}

function recordWrite(writes, call, row, index) {
  // A queued or failed write cannot invalidate an existing snapshot.
  if (failedResult(row)) return;
  const output = Array.isArray(row.content) ? row.content.map(part => part?.text ?? '').join('') : row.output ?? row.content;
  if (ERROR_OUTPUT_RE.test(output) || /^\s*(?:(?:fatal|failed|failure|exception)\b|错误|失败|写入失败|编辑失败)/iu.test(output)) return;
  const args = parseCallArgs(call);
  const key = fileKey(fileArgument(args));
  if (key) writes.set(key, index);
  if (call.name === 'apply_patch') {
    const patch = args?.patch ?? args?.input ?? call.arguments ?? call.input;
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)) {
        const path = fileKey(match[1]);
        if (path) writes.set(path, index);
      }
    }
  }
}

function collectObservations(rows, session, keep, generation) {
  const users = [], outputs = [];
  const calls = new Map(), writes = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row?.role === 'user' && (!session || !row.source || row.source.kind === 'user')) users.push(i);
    if (session) {
      if (row?.role === 'assistant' && Array.isArray(row.content)) {
        for (const block of row.content) {
          if (block?.type === 'tool-call' && block.id) calls.set(block.id, block);
        }
      }
      if (row?.role !== 'tool') continue;
    } else {
      if (row?.type === 'function_call' && row.call_id) calls.set(row.call_id, row);
      if (row?.type !== 'function_call_output') continue;
    }
    const callId = session ? row.toolCallId : row.call_id;
    const call = calls.get(callId);
    outputs.push({ index: i, callId, call, round: users.length || outputs.length + 1 });
    if (!generation && call && FILE_WRITE_RE.test(call.name)) recordWrite(writes, call, row, i);
  }

  if (generation) {
    // A user turn may contain multiple tools. Only streams without turn markers
    // count individual results. Defer stale reads until their generation closes.
    const total = users.length || outputs.length;
    const frozen = Math.floor(Math.max(0, total - keep) / generation) * generation;
    const boundary = frozen === 0 ? 0 : users.length
      ? users[frozen] ?? rows.length
      : outputs[frozen - 1].index + 1;
    return { outputs, writes, boundary, users, checkpoint: frozen + keep };
  }

  // Function-call streams may not have a user message per round. Retain
  // the original conservative boundary when both signals are available.
  const userBoundary = users.length > keep ? users[users.length - keep] : 0;
  const toolBoundary = !session && outputs.length > keep ? outputs[outputs.length - keep]?.index : 0;
  const boundary = keep === 0 ? rows.length : userBoundary && toolBoundary
    ? Math.min(userBoundary, toolBoundary)
    : userBoundary || toolBoundary;
  return { outputs, writes, boundary, users, checkpoint: users.length || outputs.length };
}

function messageText(row) {
  if (Array.isArray(row.content)) return row.content.map(block => block?.text ?? '').join('\n');
  return String(row.output ?? row.content ?? row.text ?? '');
}

function recallTargets(call, row, options) {
  const args = parseCallArgs(call);
  const text = messageText(row);
  if (/^冷归档中未找到|^冷检索/u.test(text)) return [];
  if (text.trimStart().startsWith('{')) {
    try {
      const value = JSON.parse(text);
      if (Array.isArray(value.hits)) return value.hits.map(hit => hit?.target);
    } catch { /* A rendered excerpt need not be JSON. */ }
  }
  const targets = [...text.matchAll(/^\[[^\]\n]+\] \(tool_output\) [^|\n]+ \| (.+)$/gmu)].map(m => m[1]);
  if (!targets.length) targets.push((args?.entryId && options.resolveRecall?.(args.entryId)) || fileArgument(args) || args?.query);
  return targets;
}

function targetKey(call) {
  const args = parseCallArgs(call);
  return fileKey(fileArgument(args) ?? args?.url ?? args?.query ?? args?.pattern ?? args?.command ?? args?.cmd ?? args?.SearchDirectory);
}

function hotObservationIndices(rows, { users, outputs, checkpoint }, options, { obs, foldable, shells }) {
  // Sum ACT-R contributions directly from transcript timestamps. Re-projecting
  // the same history must not register extra accesses or advance the clock.
  const activation = new Map(), aliases = new Map(), recalled = new Map();
  const candidates = new Map();
  function access(key, round, weight = 1) {
    if (!key || round > checkpoint) return;
    const strength = weight / Math.sqrt(Math.max(1, checkpoint - round));
    activation.set(key, (activation.get(key) ?? 0) + strength);
  }
  for (const { call, index, round } of outputs) {
    if (!call || failedResult(rows[index])) continue;
    // A live read moves protection forward without changing the checkpoint ranking.
    if (round > checkpoint) {
      if (call.name !== 'context_recall' && isFoldableToolCall(call, foldable, shells)) {
        const candidate = candidates.get(targetKey(call));
        if (candidate) candidate.index = index;
      }
      continue;
    }
    if (FILE_WRITE_RE.test(call.name)) {
      const edits = new Map();
      recordWrite(edits, call, rows[index], index);
      for (const key of edits.keys()) access(key, round);
    } else if (call.name === 'context_recall') {
      // A successful retrieval is both a lookup and a fresh presentation.
      for (const key of new Set(recallTargets(call, rows[index], options).map(fileKey))) {
        access(key, round, 2);
        recalled.set(key, round);
      }
    } else {
      const key = targetKey(call);
      if (!key) continue;
      access(key, round);
      if (isFoldableToolCall(call, foldable, shells)) candidates.set(key, { index, checkpointIndex: index });
      const full = key.replaceAll('\\', '/');
      aliases.set(full, key);
    }
  }
  // A short filename is safe only when there is a single matching path.
  for (const [full, key] of aliases) {
    const base = full.split('/').at(-1);
    if (base && base !== full) {
      if (!aliases.has(base)) aliases.set(base, key);
      else if (aliases.get(base) !== key) aliases.set(base, null);
    }
  }
  for (const [target, round] of options.recentRecalls ?? []) {
    const key = fileKey(target);
    if ((recalled.get(key) ?? -1) < round) access(key, round, 2);
  }
  const markers = users.length ? users : outputs.map(o => o.index);
  let round = 0;
  for (let i = 0; i < rows.length; i++) {
    if (markers[round] === i) round++;
    if (round > checkpoint) break;
    const row = rows[i];
    if (!['assistant', 'user'].includes(row?.role) || ['runtime-context', 'skill-invocation'].includes(row.source?.kind)) continue;
    let text = messageText(row).replaceAll('\\', '/');
    if (!text) continue;
    if (process.platform === 'win32') text = text.toLowerCase();
    const mentioned = new Set();
    for (const [alias, key] of aliases) {
      if (!key || mentioned.has(key)) continue;
      for (let at = text.indexOf(alias); at >= 0; at = text.indexOf(alias, at + 1)) {
        if (at && /[\w./-]/u.test(text[at - 1]) && text.slice(at - 2, at) !== './') continue;
        if (/^[\w/-]|^\.\w/u.test(text.slice(at + alias.length, at + alias.length + 2))) continue;
        mentioned.add(key);
        access(key, round);
        break;
      }
    }
  }
  const defaults = DEFAULT_CONTEXT_POLICY.observation_masking;
  const threshold = obs.working_set_hot_threshold ?? defaults.working_set_hot_threshold;
  const limit = obs.working_set_max_hot_targets ?? defaults.working_set_max_hot_targets;
  const ranked = [];
  for (const [key, candidate] of candidates) {
    const strength = activation.get(key);
    if (Math.log(strength) >= threshold) ranked.push({ ...candidate, strength });
  }
  ranked.sort((a, b) => b.strength - a.strength || b.checkpointIndex - a.checkpointIndex);
  return new Set(ranked.slice(0, limit).map(item => item.index));
}

function archivedBaselines(outputs, entries) {
  const snapshots = new Map();
  const current = new Set(outputs.map(o => 'source:' + o.callId));
  for (const entry of entries ?? []) {
    const key = entry.tags?.find(tag => tag.startsWith('mdl:'));
    const source = entry.tags?.find(tag => tag.startsWith('source:'));
    // Replaying a complete request must never compare its first output
    // against itself or a later version from the same transcript.
    if (key && source && !current.has(source)) snapshots.set(key, entry.content);
    // Legacy masking stored only an 80-character display path. Never infer
    // a range, a shell command or a potentially truncated path from it.
    if (!key && FILE_READ_RE.test(entry.toolName ?? entry.title) && entry.target && entry.target.length < 80) {
      snapshots.set(differentialKey(fileKey(entry.target), entry.title, {}), entry.content);
    }
  }
  return snapshots;
}

function foldObservations(rows, options, key) {
  const session = key === 'messages';
  const policy = options.policy ?? loadContextPolicy({ policyPath: options.policyPath, logger: options.logger }).policy;
  const obs = policy?.observation_masking ?? DEFAULT_CONTEXT_POLICY.observation_masking;
  const unchanged = { [key]: rows, removedBytes: 0, foldedCount: 0, maskedItems: [] };
  if (!policy?.enabled || !obs.enabled || !Array.isArray(rows) || !rows.length) return unchanged;

  return runFailOpenSync(() => {
    const keep = options.keepRecentRounds ?? obs.keep_recent_rounds ?? 3;
    const generation = obs.freeze_generation_rounds ?? 0;
    const history = collectObservations(rows, session, keep, generation);
    const { outputs, writes, boundary, users } = history;
    const adaptive = obs.adaptive_working_set === true;
    if (adaptive) options.onRound?.(users.length || outputs.length, history.checkpoint);
    const mdl = obs.mdl_diff_memory === true && policy.cold_archive?.enabled !== false &&
      (typeof options.onMasked === 'function' || (session && typeof options.onMaskedMessage === 'function'));
    if (!boundary && !writes.size && !mdl) return unchanged;
    const snapshots = mdl && archivedBaselines(outputs, options.archivedOutputs?.());

    const minBytes = options.minBytes ?? obs.min_bytes ?? 1200;
    const excerptChars = options.summaryExcerptChars ?? obs.summary_excerpt_chars ?? 120;
    const preserveErrors = options.preserveErrors ?? obs.preserve_error_outputs ?? true;
    const foldable = toolSet(obs.foldable_tools, DEFAULT_READ_ONLY_TOOLS);
    const shells = toolSet(obs.shell_log_tools, DEFAULT_SHELL_LOG_TOOLS);
    const hot = adaptive && hotObservationIndices(rows, history, options, { obs, foldable, shells });
    // A new debug/verify hint in the live tail must not unfold the frozen prefix.
    const phase = generation
      ? classifyTaskPhase(rows.slice(Math.max(0, boundary - 24), boundary))
      : options.taskPhase ?? classifyTaskPhase(rows);
    const maskedItems = [];
    let next, removedBytes = 0;

    for (const { index, callId, call } of outputs) {
      if (!call) continue;
      const toolName = call.name;
      const read = FILE_READ_RE.test(toolName);
      const shell = shells.has(toolName);
      const candidate = mdl && (read || shell) && isFoldableToolCall(call, foldable, shells);
      const stale = writes.size && read && writes.get(fileKey(fileArgument(parseCallArgs(call)))) > index;
      const protectedRead = hot && hot.has(index);
      const fold = !protectedRead && (index < boundary || stale) && isFoldableToolCall(call, foldable, shells, phase);
      if (!candidate && !fold) continue;
      const row = rows[index];
      if (session ? !Array.isArray(row.content) || row.content.some(b => b?.type !== 'text')
          : typeof row.output !== 'string') continue;
      const info = outputInfo(row, session ? row.content : undefined);
      const { output, bytes } = info;
      if (!output) continue;
      const projected = isAlreadyFolded(output) || (mdl && output.startsWith('[MDL-DIFF]'));
      const error = failedResult(row) || ERROR_OUTPUT_RE.test(output);
      let diff, snapshotKey;
      if (candidate && (shell || !error)) {
        const args = parseCallArgs(call);
        const file = read && fileKey(fileArgument(args));
        if (file || shell) {
          snapshotKey = differentialKey(file, toolName, args);
          if (projected) {
            const id = /\brecall=([\w-]+)/u.exec(output)?.[1];
            const original = id && options.resolveOutput?.(id);
            if (original) snapshots.set(snapshotKey, original);
          } else {
            const before = snapshots.get(snapshotKey);
            snapshots.set(snapshotKey, output);
            if (before && !protectedRead) diff = differentialSummary(before, output, shell, error);
          }
        }
      }
      if (projected) continue;
      if (!diff) {
        if (!fold || bytes < minBytes) continue;
        if ((preserveErrors || phase === 'debug') && error) continue;
        if (phase === 'debug' && (info.hasError ??= hasErrorSignal(output))) continue;
      }

      const chars = info.chars ??= countChars(output);
      const target = extractCallTarget(call);
      const delta = diff && '[MDL-DIFF] ' + target + ': ' + diff;
      if (delta && Buffer.byteLength(delta) >= bytes) continue;
      const excerpt = excerptFor(info, excerptChars);
      const item = { callId, toolName, target, chars, bytes, excerpt, output };
      if (snapshotKey) item.snapshotKey = snapshotKey;
      if (adaptive || mdl) item.archiveTarget = fileArgument(parseCallArgs(call)) ?? target;
      const archived = session && typeof options.onMaskedMessage === 'function'
        ? options.onMaskedMessage(item, row)
        : typeof options.onMasked === 'function' ? options.onMasked(item) : undefined;
      const recallId = typeof archived === 'string' && archived ? archived : undefined;
      if (diff && !recallId) continue;
      const recallTag = recallId ? `, recall=${recallId}` : '';
      const summary = delta ? delta + recallTag
        : `[Folded ${toolName}${target ? `(${target})` : ''}, ${chars} chars, ${bytes} bytes${recallTag}: ${excerpt}]`;
      const summaryBytes = Buffer.byteLength(summary);
      if (summaryBytes >= bytes) continue;

      removedBytes += bytes - summaryBytes;
      maskedItems.push({ callId, toolName, target, chars, bytes, recallId, summary });
      next ??= rows.slice();
      next[index] = session ? { ...row, content: [{ type: 'text', text: summary }] } : { ...row, output: summary };
      // Retaining a projection must not keep the original long output alive.
      projectionKeys.set(next[index], info.projectionKey ??= {});
    }
    return next ? { [key]: next, removedBytes, foldedCount: maskedItems.length, maskedItems } : unchanged;
  }, unchanged, options.logger, session ? 'mask_session_messages' : 'observation_masking', policy);
}

/** Mask older read-only outputs, or stale snapshots superseded by a successful edit. */
export function foldOlderReadOnlyToolOutputs(input, options = {}) {
  return foldObservations(input, options, 'input');
}

/** DSH session projection. Leave original messages, media and write results untouched. */
export function maskSessionMessages(messages, options = {}) {
  return foldObservations(messages, options, 'messages');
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
    if (older.reduce((sum, row) => sum + outputInfo(row).bytes, 0) < MINIMUM_HISTORY_BYTES) {
      return { input, removedBytes: 0 };
    }
    const replacements = new Map(older.map(row => [row, row.output.slice(0, 1920) +
      '\n[Older read-only output shortened. Use the recorded tool and its original arguments to reread details if needed. Previously executed writes and their results are retained.]\n' +
      row.output.slice(-768)]));
    let removedBytes = 0;
    const compacted = input.map(row => {
      if (!replacements.has(row)) return row;
      const output = replacements.get(row);
      removedBytes += outputInfo(row).bytes - Buffer.byteLength(output);
      return { ...row, output };
    });
    return { input: compacted, removedBytes };
  }, { input, removedBytes: 0 }, options.logger, 'compact_readonly_history', options.policy);
}
