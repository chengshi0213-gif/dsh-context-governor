import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileVersion, writeFileAtomic } from './disk.mjs';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';

const VALID_KINDS = new Set([
  'tool_output',
  'superseded',
  'dropped',
  'subagent_output',
  'compaction_chunk',
]);
const SNAPSHOT_ROW = JSON.stringify({ type: 'snapshot' });

function legacyFile(logFile) {
  return join(dirname(logFile), 'cold-archive.json');
}

function safeSessionKey(sessionId) {
  return createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 24);
}

function copyEntry(entry) {
  // Normal records contain only scalars and a string array. Preserve isolation
  // for externally supplied metadata without copying large strings on hits.
  for (const key of Object.keys(entry)) {
    const value = entry[key];
    if (value !== null && typeof value === 'object' &&
        !(key === 'tags' && Array.isArray(value) && value.every(tag => typeof tag === 'string'))) {
      return structuredClone(entry);
    }
  }
  return Array.isArray(entry.tags) ? { ...entry, tags: [...entry.tags] } : { ...entry };
}

function indexEntry(cache, entry, chars) {
  if (!cache.byId.has(entry.id)) cache.byId.set(entry.id, entry);
  const doc = indexDocument(cache, entry, chars);
  cache.docs.push(doc);
  // Preserve the first match even when an itemId collides with a later record id.
  for (const key of [entry.id, entry.itemId]) {
    if (key && !cache.lookup.has(key)) cache.lookup.set(key, doc);
  }
}

function indexedStore(store, version) {
  const cache = { store, version, byId: new Map(), lookup: new Map(), docs: [], postings: new Map(), length: 0 };
  for (const entry of store.entries) indexEntry(cache, entry);
  return cache;
}

function normalizePath(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\\/]+/gu, '/').replace(/^(?:\.\/)+/u, '');
}

const ERROR_RE = /(?:\b(?:\w*error|failed|failure|\w*exception|fatal|panic|traceback|ERR_\w+|E(?:NOENT|ACCES|PERM|CONN\w+|TIMEDOUT|ADDRINUSE|PIPE|EXIST|INVAL|ISDIR|NOTDIR)|TS\d{3,}|E\d{3,}|HTTP\s+[45]\d\d)\b|exit(?:ed with)? code\s*[:=]?\s*[1-9]|错误|报错|失败|异常|超时)/iu;

export function hasErrorSignal(text) {
  if (!ERROR_RE.test(text)) return false;
  // Ignore zero counts and declarations in successful test logs and source.
  return ERROR_RE.test(text.replace(/\b(?:0|no|without)\s+(?:errors?|fail(?:ed|ures?)|exceptions?)\b|\b(?:const|let|var)\s+error\b|new Error\(|(?:无|没有|(?<!\d)0\s*个?)(?:错误|报错|失败|异常)/giu, ' '));
}

const chineseWords = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;

// Keep overlapping bigrams for names and code-mixed text that ICU cannot
// segment reliably. Complete words can then score above incidental bigrams.
function tokenize(text, emit, paths) {
  for (const match of text.matchAll(/[a-zA-Z0-9_$]+|\p{Script=Han}+/gu)) {
    const [part] = match;
    if (/^\p{Script=Han}/u.test(part)) {
      let prev = '', pos = match.index;
      for (const ch of part) {
        if (paths || ch === part) emit(ch, pos);
        if (prev) emit(prev + ch, pos - prev.length, part.length === prev.length + ch.length);
        prev = ch;
        pos += ch.length;
      }
      // Bound ICU input so even an unbroken log line stays cheap to segment.
      if (chineseWords && part.length > 2) {
        for (let i = 0; i < part.length; i += 1024) {
          for (const { segment, index, isWordLike } of chineseWords.segment(part.slice(i, i + 1024))) {
            if (isWordLike && segment.length > 1) emit(segment, match.index + i + index, true);
          }
        }
      }
    } else {
      emit(part.toLowerCase(), match.index, true);
      if (paths && /_|[a-z][A-Z]/u.test(part)) {
        for (const piece of part.split(/_+|(?<=[a-z])(?=[A-Z])/u)) {
          if (piece.length > 1 && piece !== part) emit(piece.toLowerCase(), match.index + part.indexOf(piece));
        }
      }
    }
  }
  for (const match of text.matchAll(/\bHTTP\s+[45]\d\d\b/giu)) {
    emit(match[0].toLowerCase(), match.index, true);
  }
  if (!/[./\\-]/u.test(text)) return;
  if (paths) {
    for (const [, quoted] of text.matchAll(/["'`]([^"'`\r\n]{1,512})["'`]/gu)) {
      if (/[\\/]/u.test(quoted)) paths.add(normalizePath(quoted));
    }
  }
  for (const match of text.matchAll(/[\w$./\\:\-\p{Script=Han}]+/gu)) {
    const [raw] = match;
    if (!/[./\\-]/u.test(raw)) continue;
    const word = normalizePath(raw).replace(/(?<=[^.:])[.:]+$/u, '').replace(/:\d+(?::\d+)?$/u, '');
    if (word.includes('/') || /\.[a-z0-9]+$/u.test(word)) {
      paths?.add(word);
      emit(word, match.index, true);
      const base = word.slice(word.lastIndexOf('/') + 1);
      if (base && base !== word) emit(base, match.index + Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
    } else if (/\w-\w/u.test(word)) {
      emit(word, match.index, true);
    }
  }
}

function indexDocument(cache, entry, chars) {
  const { title = '', target = '', summary = '', content = '', tags = [], filePath = '' } = entry;
  const paths = new Set([title, target, filePath].map(normalizePath));
  const heading = [title, target, filePath, entry.toolName, ...tags].join(' ');
  const doc = {
    entry, length: 0,
    tool: String(entry.toolName ?? (entry.kind === 'tool_output' ? (tags[0] === 'masked' && tags[1]) || title : '')).trim().toLowerCase(),
    error: entry.isError ?? (hasErrorSignal(heading) || hasErrorSignal(summary) || hasErrorSignal(content)),
    // Disk edits may leave a stale character count. Fresh appends already counted it.
    chars: chars ?? countChars(content),
  };
  const frequencies = new Map();
  for (const [text, weight] of [[heading, 4], [summary, 2], [content, 1]]) {
    tokenize(text, (term, position, exact = false) => {
      let hit = frequencies.get(term);
      if (!hit) {
        hit = { tf: 0, exact: false, position: undefined };
        frequencies.set(term, hit);
      }
      hit.tf += weight;
      if (weight === 1 && (hit.position === undefined || (exact && !hit.exact))) hit.position = position;
      hit.exact ||= exact;
      doc.length++;
    }, paths);
  }
  cache.length += doc.length;
  doc.paths = [...paths];
  for (const [term, hit] of frequencies) {
    let posting = cache.postings.get(term);
    if (!posting) {
      posting = new Map();
      cache.postings.set(term, posting);
    }
    posting.set(doc, hit);
  }
  return doc;
}

function matches(doc, filters) {
  const { entry } = doc;
  return (!filters.kind || filters.kind === 'all' || entry.kind === filters.kind) &&
    (filters.asOf == null || (entry.validFrom <= filters.asOf &&
      (entry.validUntil == null || filters.asOf < entry.validUntil))) &&
    (!filters.tool || filters.tool === doc.tool) &&
    (!filters.errorOnly || doc.error) &&
    (filters.since == null || entry.createdAt >= filters.since) &&
    (filters.until == null || entry.createdAt <= filters.until) &&
    (!filters.path || doc.paths.some(path => path.includes(filters.path)));
}

function rankDocuments(caches, query, filters) {
  const terms = new Set();
  tokenize(query, term => terms.add(term));
  const needle = normalizePath(query);
  const now = Date.now();
  // Use one corpus across the lineage so parent and child scores are comparable.
  const n = caches.reduce((sum, cache) => sum + cache.docs.length, 0);
  const avg = caches.reduce((sum, cache) => sum + cache.length, 0) / n || 1;
  const scores = new Map();
  const k1 = 1.2, b = 0.75;
  for (const term of terms) {
    const lists = caches.map(cache => cache.postings.get(term)).filter(Boolean);
    const df = lists.reduce((sum, list) => sum + list.size, 0);
    const idf = Math.log1p((n - df + 0.5) / (df + 0.5));
    for (const list of lists) {
      for (const [doc, { tf, exact, position }] of list) {
        if (!matches(doc, filters)) continue;
        let hit = scores.get(doc);
        if (!hit) {
          hit = { doc, score: 0, position: 0, strongest: 0 };
          scores.set(doc, hit);
        }
        const norm = k1 * (1 - b + b * doc.length / avg);
        // Full paths, identifiers and diagnostic codes beat component matches.
        const strength = idf * (exact && term === needle ? 3 : 1);
        hit.score += strength * (k1 + 1) * tf / (tf + norm);
        if (position !== undefined && strength > hit.strongest) {
          hit.strongest = strength;
          hit.position = position;
        }
      }
    }
  }
  for (const hit of scores.values()) {
    if (needle.includes('/') && hit.doc.paths.includes(needle)) hit.score *= 1.5;
    const age = Math.max(0, now - Number(hit.doc.entry.createdAt || 0));
    if (Number.isFinite(age)) hit.score *= 1 + 0.08 / (1 + age / 604800000);
  }
  return [...scores.values()].sort((a, b) => b.score - a.score || b.doc.entry.createdAt - a.doc.entry.createdAt);
}

function countChars(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function sliceByCodePoints(text, offset, limit, totalChars) {
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const maxLen = Number.isSafeInteger(limit) && limit > 0 ? limit : 2000;
  const end = Math.min(totalChars, start + maxLen);
  let from = start, to = end;
  if (text.length !== totalChars && start < totalChars) {
    let pos = 0;
    for (let i = 0; i < end; i++) {
      if (i === start) from = pos;
      pos += text.codePointAt(pos) > 0xffff ? 2 : 1;
    }
    to = pos;
  }
  return {
    content: start >= totalChars ? '' : text.slice(from, to),
    offset: start,
    totalChars,
    hasMore: end < totalChars,
  };
}

function replayLog(data, text, logger) {
  // An explicit legacy snapshot replaces earlier rows, including when a user
  // subsequently edits or removes that snapshot through the old file API.
  const rows = text.split(/\r?\n/u);
  const start = rows.lastIndexOf(SNAPSHOT_ROW) + 1;
  const seen = new Set(data.entries.map(entry => entry.id));
  let pending = false;
  for (let i = start; i < rows.length; i++) {
    const line = rows[i].trim();
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      logger?.warn?.(`dsh-context-governor: ignoring malformed archive row ${i + 1}.`);
      continue;
    }
    if (record?.type === 'lineage') {
      data.parentSessionId = record.parentSessionId;
    } else if (record?.id && !seen.has(record.id) && typeof record.content === 'string') {
      data.entries.push(record);
      seen.add(record.id);
    } else continue;
    pending = true;
  }
  return pending;
}

/**
 * Local session-scoped cold archive occupying 0 active tokens.
 * Stores superseded decisions, dropped items, masked tool outputs, and raw
 * subagent outputs on disk and exposes `context_recall` search & retrieval.
 */
export class ColdArchive {
  #sessions = new Map();
  #maxSessions;

  constructor(rootDir, logger, { maxSessions = 32 } = {}) {
    this.rootDir = rootDir;
    this.logger = logger;
    this.#maxSessions = Number.isSafeInteger(maxSessions) && maxSessions > 0 ? maxSessions : 32;
  }

  sessionLogFile(sessionId) {
    return join(this.rootDir, 'sessions', safeSessionKey(sessionId), 'cold-archive.jsonl');
  }

  // Legacy callers expect an editable JSON document. Materialize it only on
  // explicit request; normal reads, writes and receipts use the append log.
  sessionFile(sessionId) {
    const file = legacyFile(this.sessionLogFile(sessionId));
    const cache = this.#load(sessionId);
    if (cache.pending) this._saveStore(sessionId, cache.store, cache);
    return file;
  }

  #remember(file, cache) {
    this.#sessions.delete(file);
    this.#sessions.set(file, cache);
    if (this.#sessions.size > this.#maxSessions) {
      this.#sessions.delete(this.#sessions.keys().next().value);
    }
  }

  #load(sessionId) {
    const key = String(sessionId || 'default');
    const empty = () => ({ version: 1, sessionId: key, parentSessionId: null, entries: [] });
    return runFailOpenSync(() => {
      const file = this.sessionLogFile(key);
      const legacy = legacyFile(file);
      const version = fileVersion(file);
      const legacyVersion = fileVersion(legacy);
      const cached = this.#sessions.get(file);
      if (cached && cached.version === version && cached.legacyVersion === legacyVersion) {
        this.#remember(file, cached);
        return cached;
      }
      this.#sessions.delete(file);
      let data;
      if (legacyVersion) {
        const text = readFileSync(legacy, 'utf8').replace(/^\uFEFF/u, '');
        try {
          data = JSON.parse(text);
        } catch {
          this.logger?.warn?.('dsh-context-governor: ignoring malformed legacy archive.');
        }
      }
      const store = Array.isArray(data?.entries) ? data : empty();
      const log = version ? readFileSync(file, 'utf8') : '';
      const pending = log && replayLog(store, log, this.logger);
      const cache = indexedStore(store, version);
      cache.pending = pending;
      cache.legacyVersion = legacyVersion;
      cache.needsNewline = log && !log.endsWith('\n');
      this.#remember(file, cache);
      return cache;
    }, null, this.logger, 'cold_archive_read') ?? indexedStore(empty());
  }

  releaseSession(sessionId) {
    this.#sessions.delete(this.sessionLogFile(sessionId));
  }

  _loadStore(sessionId) {
    return structuredClone(this.#load(sessionId).store);
  }

  _saveStore(sessionId, store, cache, row) {
    const file = this.sessionLogFile(sessionId);
    this.#sessions.delete(file);
    if (!row) {
      const legacyVersion = writeFileAtomic(legacyFile(file), JSON.stringify(store, null, 2));
      if (cache) cache.legacyVersion = legacyVersion;
    }
    if (!cache?.version) mkdirSync(dirname(file), { recursive: true });
    // Never let a torn last row swallow the next successful append.
    appendFileSync(file, (cache?.needsNewline ? '\n' : '') + (row ?? SNAPSHOT_ROW) + '\n', 'utf8');
    if (cache) {
      cache.version = fileVersion(file);
      cache.pending = !!row;
      cache.needsNewline = false;
      if (cache.version) this.#remember(file, cache);
    }
  }

  recordLineage(sessionId, parentSessionId) {
    if (!sessionId || !parentSessionId) return;
    runFailOpenSync(() => {
      const cache = this.#load(sessionId);
      const { store } = cache;
      if (store.parentSessionId !== String(parentSessionId)) {
        store.parentSessionId = String(parentSessionId);
        this._saveStore(sessionId, store, cache, JSON.stringify({ type: 'lineage', parentSessionId: store.parentSessionId }));
      }
    }, undefined, this.logger, 'cold_archive_lineage');
  }

  archiveEntry(sessionId, entry) {
    if (!sessionId) return null;
    return runFailOpenSync(() => {
      const cache = this.#load(sessionId);
      if (entry?.id && cache.byId.has(entry.id)) return copyEntry(cache.byId.get(entry.id));
      const kind = VALID_KINDS.has(entry?.kind) ? entry.kind : 'tool_output';
      const content = String(entry?.content ?? '');
      const versioned = Number.isSafeInteger(entry?.validFrom) && entry.validFrom >= 0;
      if (versioned && entry.validUntil != null &&
          (!Number.isSafeInteger(entry.validUntil) || entry.validUntil < entry.validFrom)) return null;
      // A restored item may be dropped again with byte-identical content.
      const version = versioned ? JSON.stringify([entry.itemId, entry.validFrom, entry.validUntil]) : '';
      const hash = createHash('sha256')
        .update(version)
        .update(`${kind}\0${entry?.target ?? ''}\0${content}`)
        .digest('hex');
      const id = entry?.id || `rec_${hash.slice(0, 12)}`;
      const existing = cache.byId.get(id);
      if (existing) return copyEntry(existing);

      const record = {
        id,
        hash,
        kind,
        title: String(entry?.title ?? entry?.target ?? kind).slice(0, 160),
        target: String(entry?.target ?? '').slice(0, 240),
        summary: String(entry?.summary ?? content.replace(/\s+/gu, ' ').trim().slice(0, 220)),
        tags: Array.isArray(entry?.tags) ? entry.tags.map(t => String(t)).slice(0, 16) : [],
        ...(typeof entry?.toolName === 'string' && { toolName: entry.toolName }),
        ...(typeof entry?.filePath === 'string' && { filePath: entry.filePath }),
        ...(typeof entry?.isError === 'boolean' && { isError: entry.isError }),
        itemId: entry?.itemId ? String(entry.itemId) : undefined,
        ...(versioned && { validFrom: entry.validFrom, validUntil: entry.validUntil ?? null }),
        supersededBy: entry?.supersededBy ? String(entry.supersededBy) : undefined,
        turn: Number.isSafeInteger(entry?.turn) ? entry.turn : undefined,
        chars: countChars(content),
        content,
        createdAt: entry?.createdAt ?? Date.now(),
      };
      // Cache the JSON representation, isolated from callers mutating the returned record.
      const row = JSON.stringify(record);
      const saved = JSON.parse(row);
      cache.store.entries.push(saved);
      indexEntry(cache, saved, saved.chars);
      this._saveStore(sessionId, cache.store, cache, row);
      return record;
    }, null, this.logger, 'cold_archive_write');
  }

  *#lineage(sessionId, visited = new Set()) {
    while (sessionId && !visited.has(String(sessionId))) {
      visited.add(String(sessionId));
      const cache = this.#load(sessionId);
      yield cache;
      sessionId = cache.store.parentSessionId;
    }
  }

  #find(sessionId, entryId, visited) {
    if (!entryId) return null;
    for (const { lookup } of this.#lineage(sessionId, visited)) {
      if (lookup.has(entryId)) return lookup.get(entryId);
    }
    return null;
  }

  getEntry(sessionId, entryId, visited = new Set()) {
    const doc = this.#find(sessionId, entryId, visited);
    return doc ? copyEntry(doc.entry) : null;
  }

  countEntries(sessionId) {
    let count = 0;
    for (const { store } of this.#lineage(sessionId)) count += store.entries.length;
    return count;
  }

  listEntries(sessionId, { kind, includeParents = true } = {}) {
    const collected = [];
    for (const { store } of this.#lineage(sessionId)) {
      for (const entry of store.entries) {
        if (!kind || kind === 'all' || entry.kind === kind) {
          collected.push(copyEntry(entry));
        }
      }
      if (!includeParents) break;
    }
    return collected;
  }

  search(sessionId, {
    query = '', kind = 'all', entryId, offset, limit, maxHits = 8, maxTotalChars = Infinity,
    toolName, filePath, errorOnly, since, until, asOf,
  } = {}) {
    if (asOf != null && (!Number.isSafeInteger(asOf) || asOf < 0)) {
      return { found: false, hits: [], error: 'asOf must be a non-negative integer revision' };
    }
    const needle = !entryId && offset == null ? query?.trim() : '';
    // Leave direct pagination at 2K. A standalone keyword lookup can show the
    // full surrounding record up to the default recall budget.
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      limit = needle ? DEFAULT_CONTEXT_POLICY.cold_archive.max_recall_chars : 2000;
    }
    if (maxTotalChars <= 0) return { found: false, hits: [] };
    const filters = {
      kind: entryId ? 'all' : kind, tool: toolName?.trim().toLowerCase(),
      path: normalizePath(filePath), errorOnly, since, until, asOf,
    };
    const page = (doc, size, score, position = 0) => {
      const { id, kind, title, target, summary, supersededBy, createdAt, content } = doc.entry;
      let start = offset ?? 0;
      if (needle && doc.chars > size) {
        // A common bigram can precede the actual phrase by many pages. Only
        // inspect the bodies already selected for display when resolving ties.
        if (/[\p{Script=Han}\s]/u.test(needle)) {
          const phrase = content.indexOf(needle);
          if (phrase >= 0) position = phrase;
        }
        // Posting positions are UTF-16 indices. The recall API counts code points.
        const at = content.length === doc.chars ? position : countChars(content.slice(0, position));
        const before = Math.min(Math.floor(size / 3), Math.max(0, size - countChars(needle)));
        start = Math.min(doc.chars - size, Math.max(0, at - before));
      }
      return {
        id, kind, title, target, summary, supersededBy, createdAt,
        ...(asOf != null && { validFrom: doc.entry.validFrom, validUntil: doc.entry.validUntil }),
        ...(score !== undefined && { score }),
        ...sliceByCodePoints(content ?? '', start, size, doc.chars),
      };
    };
    if (entryId) {
      let doc = this.#find(sessionId, entryId);
      // Legacy lookup deliberately keeps the first record for an item id.
      // Historical lookup must also consider later incarnations of that item.
      if (asOf != null && doc && !matches(doc, filters)) {
        for (const { docs } of this.#lineage(sessionId)) {
          doc = docs.find(d => (d.entry.itemId === entryId || d.entry.id === entryId) && matches(d, filters));
          if (doc) break;
        }
      }
      if (!doc || !matches(doc, filters)) {
        return { found: false, hits: [], error: `entryId "${entryId}" not found in session cold archive` };
      }
      return { found: true, hits: [page(doc, Math.min(limit, maxTotalChars))] };
    }

    const caches = [...this.#lineage(sessionId)];
    let selected = [];
    if (query?.trim()) {
      selected = rankDocuments(caches, query, filters).slice(0, maxHits);
    } else {
      // Keep the old reverse-list order, including the order across parents.
      limit = Math.min(limit, 800);
      for (const { docs } of caches.reverse()) {
        for (let i = docs.length - 1; i >= 0 && selected.length < maxHits; i--) {
          if (matches(docs[i], filters)) selected.push({ doc: docs[i] });
        }
      }
    }
    const hits = [];
    let remaining = maxTotalChars;
    for (const { doc, score, position } of selected) {
      if (remaining <= 0) break;
      const size = Math.min(limit, Math.ceil(remaining / (selected.length - hits.length)));
      const hit = page(doc, size, score, position);
      hits.push(hit);
      if (Number.isFinite(remaining)) remaining -= countChars(hit.content);
    }
    return { found: hits.length > 0, hits };
  }
}

/**
 * Create the lightweight read-only `context_recall` tool for DSH.
 */
export function createContextRecallTool({ archive, getSessionId, policyPath, logger }) {
  return {
    name: 'context_recall',
    description: '按需精准检索当前会话本地冷归档（已废止旧方案、折叠的工具长输出、子智能体原始回执）。仅在确实需要历史原文或细节时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: '检索关键词、文件路径、决策主题或工具名。',
        },
        toolName: { type: 'string', description: '工具名，忽略大小写精确匹配。' },
        filePath: { type: 'string', description: '匹配目标、标题或正文提取的文件路径片段，兼容两种斜杠。' },
        errorOnly: { type: 'boolean', description: '仅返回标记为错误或含错误信号的记录。' },
        since: { type: 'integer', description: '起始时间（含），Unix 毫秒。' },
        until: { type: 'integer', description: '结束时间（含），Unix 毫秒。' },
        asOf: { type: 'integer', minimum: 0, description: '仅检索在指定简报修订版有效的冷归档条目，含起始版，不含结束版。' },
        entryId: {
          type: 'string',
          description: '冷归档条目 ID（如 rec_xxx），用于精确按分页取回原文。',
        },
        kind: {
          type: 'string',
          enum: ['all', 'tool_output', 'superseded', 'dropped', 'subagent_output', 'compaction_chunk'],
          description: '可选类别过滤。',
        },
        offset: {
          type: 'integer',
          description: '从零开始的字符偏移量。',
        },
        limit: {
          type: 'integer',
          description: '单次最多返回的字符数（受策略上限约束）。',
        },
      },
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'hits'],
        properties: {
          found: { type: 'boolean' },
          hits: { type: 'array' },
          note: { type: 'string' },
        },
      },
      render(_args, value) {
        if (!value?.found || !value.hits?.length) {
          return [{ type: 'text', text: value?.note || '冷归档中未找到匹配的记录。' }];
        }
        // The actual prompt also contains headings, page ranges and separators.
        let remaining = loadContextPolicy({ policyPath, logger }).policy.cold_archive.max_recall_chars;
        const separator = '\n\n---\n\n';
        const lines = [];
        for (const hit of value.hits) {
          if (lines.length) remaining -= separator.length;
          if (remaining <= 0) break;
          const title = `[${hit.id}] (${hit.kind}) ${hit.title}${hit.target ? ` | ${hit.target}` : ''}`;
          const status = hit.supersededBy ? `\n状态: 已被 ${hit.supersededBy} 废止` : '';
          const heading = Array.from(title + status).slice(0, Math.floor(remaining / 2)).join('');
          const header = (n, more) => `${heading}\n片段 (${hit.offset}-${hit.offset + n}/${hit.totalChars}${more ? ', 仍有后续' : ''}):\n`;
          const length = countChars(hit.content);
          const available = remaining - countChars(header(length, true));
          if (available <= 0) break;
          const size = Math.min(length, available);
          const text = header(size, hit.hasMore || size < length) + sliceByCodePoints(hit.content, 0, size, length).content;
          lines.push(text);
          remaining -= countChars(text);
        }
        return [{ type: 'text', text: lines.join(separator) }];
      },
    },
    async execute(args = {}, exec = {}) {
      exec.signal?.throwIfAborted?.();
      const loaded = loadContextPolicy({ policyPath, logger });
      const coldCfg = loaded.policy?.cold_archive ?? DEFAULT_CONTEXT_POLICY.cold_archive;
      if (!loaded.policy?.enabled || !coldCfg.enabled) {
        return { found: false, hits: [], note: '冷检索功能当前已在策略中关闭。' };
      }

      const sessionId = exec.sessionId ?? exec.agent?.session?.id ?? getSessionId?.() ?? 'default';
      const parentSessionId = exec.agent?.session?.id === sessionId && exec.agent.session.header?.parentSession;
      if (parentSessionId) archive.recordLineage(sessionId, parentSessionId);

      const maxChars = coldCfg.max_recall_chars ?? 4000;
      const requestedLimit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : undefined;
      const limit = Math.min(requestedLimit ?? 2000, maxChars);
      const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : undefined;

      return runFailOpenSync(() => {
        const { found, hits, note, error } = archive.search(String(sessionId), {
          query: args.query ?? '',
          kind: args.kind ?? 'all',
          entryId: args.entryId,
          toolName: args.toolName,
          filePath: args.filePath,
          errorOnly: args.errorOnly,
          since: args.since,
          until: args.until,
          asOf: args.asOf,
          offset,
          limit,
          maxTotalChars: Math.min(requestedLimit ?? maxChars, maxChars),
          maxHits: coldCfg.max_recall_hits ?? 8,
        });
        const message = note ?? error;
        // DSH validates the returned value itself, including optional fields in hits.
        return JSON.parse(JSON.stringify({
          found, hits, ...(typeof message === 'string' && { note: message }),
        }, (_key, value) => {
          if (typeof value === 'bigint' || (typeof value === 'number' && !Number.isFinite(value))) return undefined;
          return Object.is(value, -0) ? 0 : value;
        }));
      }, { found: false, hits: [], note: '冷检索读取异常，已按 fail-open 安全降级。' }, logger, 'context_recall', loaded.policy);
    },
  };
}
