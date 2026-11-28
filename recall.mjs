import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';

const VALID_KINDS = new Set([
  'tool_output',
  'superseded',
  'dropped',
  'subagent_output',
  'compaction_chunk',
]);

function safeSessionKey(sessionId) {
  return createHash('sha256').update(String(sessionId || 'default')).digest('hex').slice(0, 24);
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tempPath, filePath);
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function tokenizeQuery(text) {
  if (typeof text !== 'string') return [];
  const normalized = text.toLowerCase().trim();
  if (!normalized) return [];
  const words = normalized.match(/[a-z0-9_./:-]+|[\u4e00-\u9fff]{1,}/gu) ?? [];
  const tokens = new Set();
  for (const w of words) {
    tokens.add(w);
    if (/^[\u4e00-\u9fff]{3,}$/u.test(w)) {
      for (let i = 0; i < w.length - 1; i++) tokens.add(w.slice(i, i + 2));
    }
  }
  return [...tokens];
}

function scoreEntry(entry, query, tokens) {
  const haystackTitle = `${entry.title ?? ''} ${entry.target ?? ''} ${(entry.tags ?? []).join(' ')}`.toLowerCase();
  const haystackSummary = String(entry.summary ?? '').toLowerCase();
  const haystackBody = String(entry.content ?? '').toLowerCase();
  const qLower = query.toLowerCase().trim();

  let score = 0;
  if (qLower && haystackTitle.includes(qLower)) score += 12;
  if (qLower && haystackSummary.includes(qLower)) score += 8;
  if (qLower && haystackBody.includes(qLower)) score += 5;

  for (const tok of tokens) {
    if (haystackTitle.includes(tok)) score += 4;
    if (haystackSummary.includes(tok)) score += 2;
    if (haystackBody.includes(tok)) score += 1;
  }
  return score;
}

function countChars(text) {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

function sliceByCodePoints(text, offset, limit) {
  const points = Array.from(String(text ?? ''));
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const maxLen = Number.isSafeInteger(limit) && limit > 0 ? limit : 2000;
  const slice = points.slice(start, start + maxLen).join('');
  return {
    content: slice,
    offset: start,
    totalChars: points.length,
    hasMore: start + countChars(slice) < points.length,
  };
}

/**
 * Local session-scoped cold archive occupying 0 active tokens.
 * Stores superseded decisions, dropped items, masked tool outputs, and raw
 * subagent outputs on disk and exposes `context_recall` search & retrieval.
 */
export class ColdArchive {
  constructor(rootDir, logger) {
    this.rootDir = rootDir;
    this.logger = logger;
  }

  sessionFile(sessionId) {
    return join(this.rootDir, 'sessions', safeSessionKey(sessionId), 'cold-archive.json');
  }

  _loadStore(sessionId) {
    return runFailOpenSync(() => {
      const file = this.sessionFile(sessionId);
      const data = readJsonSafe(file);
      if (data && Array.isArray(data.entries)) return data;
      return { version: 1, sessionId: String(sessionId || 'default'), parentSessionId: null, entries: [] };
    }, { version: 1, sessionId: String(sessionId || 'default'), parentSessionId: null, entries: [] }, this.logger, 'cold_archive_read');
  }

  _saveStore(sessionId, store) {
    writeJsonAtomic(this.sessionFile(sessionId), store);
  }

  recordLineage(sessionId, parentSessionId) {
    if (!sessionId || !parentSessionId) return;
    runFailOpenSync(() => {
      const store = this._loadStore(sessionId);
      if (store.parentSessionId !== String(parentSessionId)) {
        store.parentSessionId = String(parentSessionId);
        this._saveStore(sessionId, store);
      }
    }, undefined, this.logger, 'cold_archive_lineage');
  }

  archiveEntry(sessionId, entry) {
    if (!sessionId) return null;
    return runFailOpenSync(() => {
      const kind = VALID_KINDS.has(entry?.kind) ? entry.kind : 'tool_output';
      const content = String(entry?.content ?? '');
      const hash = createHash('sha256')
        .update(`${kind}\0${entry?.target ?? ''}\0${content}`)
        .digest('hex');
      const id = entry?.id || `rec_${hash.slice(0, 12)}`;
      const store = this._loadStore(sessionId);
      const existing = store.entries.find(row => row.id === id);
      if (existing) return existing;

      const record = {
        id,
        hash,
        kind,
        title: String(entry?.title ?? entry?.target ?? kind).slice(0, 160),
        target: String(entry?.target ?? '').slice(0, 240),
        summary: String(entry?.summary ?? content.replace(/\s+/gu, ' ').trim().slice(0, 220)),
        tags: Array.isArray(entry?.tags) ? entry.tags.map(t => String(t)).slice(0, 16) : [],
        itemId: entry?.itemId ? String(entry.itemId) : undefined,
        supersededBy: entry?.supersededBy ? String(entry.supersededBy) : undefined,
        turn: Number.isSafeInteger(entry?.turn) ? entry.turn : undefined,
        chars: countChars(content),
        content,
        createdAt: entry?.createdAt ?? Date.now(),
      };
      store.entries.push(record);
      this._saveStore(sessionId, store);
      return record;
    }, null, this.logger, 'cold_archive_write');
  }

  getEntry(sessionId, entryId, visited = new Set()) {
    if (!sessionId || !entryId || visited.has(String(sessionId))) return null;
    visited.add(String(sessionId));
    const store = this._loadStore(sessionId);
    const direct = store.entries.find(row => row.id === entryId || row.itemId === entryId);
    if (direct) return direct;
    if (store.parentSessionId) {
      return this.getEntry(store.parentSessionId, entryId, visited);
    }
    return null;
  }

  listEntries(sessionId, { kind, includeParents = true } = {}) {
    const visited = new Set();
    const collected = [];
    let currentId = sessionId;
    while (currentId && !visited.has(String(currentId))) {
      visited.add(String(currentId));
      const store = this._loadStore(currentId);
      for (const entry of store.entries) {
        if (!kind || kind === 'all' || entry.kind === kind) {
          collected.push(entry);
        }
      }
      currentId = includeParents ? store.parentSessionId : null;
    }
    return collected;
  }

  search(sessionId, { query = '', kind = 'all', entryId, offset = 0, limit = 2000, maxHits = 8 } = {}) {
    if (entryId) {
      const hit = this.getEntry(sessionId, entryId);
      if (!hit) return { found: false, hits: [], error: `entryId "${entryId}" not found in session cold archive` };
      const sliced = sliceByCodePoints(hit.content, offset, limit);
      return {
        found: true,
        hits: [{
          id: hit.id,
          kind: hit.kind,
          title: hit.title,
          target: hit.target,
          summary: hit.summary,
          supersededBy: hit.supersededBy,
          createdAt: hit.createdAt,
          ...sliced,
        }],
      };
    }

    const entries = this.listEntries(sessionId, { kind });
    if (!query || !query.trim()) {
      const recent = entries.slice(-maxHits).reverse().map(hit => ({
        id: hit.id,
        kind: hit.kind,
        title: hit.title,
        target: hit.target,
        summary: hit.summary,
        supersededBy: hit.supersededBy,
        createdAt: hit.createdAt,
        ...sliceByCodePoints(hit.content, offset, Math.min(limit, 800)),
      }));
      return { found: recent.length > 0, hits: recent };
    }

    const tokens = tokenizeQuery(query);
    const ranked = entries
      .map(entry => ({ entry, score: scoreEntry(entry, query, tokens) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt)
      .slice(0, maxHits);

    return {
      found: ranked.length > 0,
      hits: ranked.map(({ entry, score }) => ({
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        target: entry.target,
        summary: entry.summary,
        supersededBy: entry.supersededBy,
        score,
        createdAt: entry.createdAt,
        ...sliceByCodePoints(entry.content, offset, limit),
      })),
    };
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
        const lines = value.hits.map(hit => [
          `[${hit.id}] (${hit.kind}) ${hit.title}${hit.target ? ` | ${hit.target}` : ''}`,
          hit.supersededBy ? `状态: 已被 ${hit.supersededBy} 废止` : '',
          `片段 (${hit.offset}-${hit.offset + countChars(hit.content)}/${hit.totalChars}${hit.hasMore ? ', 仍有后续' : ''}):`,
          hit.content,
        ].filter(Boolean).join('\n'));
        return [{ type: 'text', text: lines.join('\n\n---\n\n') }];
      },
    },
    async execute(args = {}, exec = {}) {
      exec.signal?.throwIfAborted?.();
      const loaded = loadContextPolicy({ policyPath, logger });
      const coldCfg = loaded.policy?.cold_archive ?? DEFAULT_CONTEXT_POLICY.cold_archive;
      if (!loaded.policy?.enabled || !coldCfg.enabled) {
        return { found: false, hits: [], note: '冷检索功能当前已在策略中关闭。' };
      }

      const sessionId = exec.agent?.session?.id ?? getSessionId?.() ?? 'default';
      const parentSessionId = exec.agent?.session?.header?.parentSession;
      if (parentSessionId) archive.recordLineage(sessionId, parentSessionId);

      const maxChars = coldCfg.max_recall_chars ?? 4000;
      const requestedLimit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : 2000;
      const limit = Math.min(requestedLimit, maxChars);
      const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;

      return runFailOpenSync(() => archive.search(String(sessionId), {
        query: args.query ?? '',
        kind: args.kind ?? 'all',
        entryId: args.entryId,
        offset,
        limit,
        maxHits: coldCfg.max_recall_hits ?? 8,
      }), { found: false, hits: [], note: '冷检索读取异常，已按 fail-open 安全降级。' }, logger, 'context_recall');
    },
  };
}
