import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileVersion, writeFileAtomic } from './disk.mjs';
import { DEFAULT_CONTEXT_POLICY, loadContextPolicy, runFailOpenSync } from './policy.mjs';

export const BLOCK_KEYS = Object.freeze([
  'goals_constraints',
  'files_status',
  'decisions_pitfalls',
  'remaining_steps',
  'verification_commands',
]);

export const BLOCK_TITLES = Object.freeze({
  goals_constraints: '1. 当前目标与硬约束',
  files_status: '2. 精确文件路径与已验证/未验证状态',
  decisions_pitfalls: '3. 已拍板决策与避坑记录',
  remaining_steps: '4. 剩余步骤',
  verification_commands: '5. 验收命令',
});

const BLOCK_PRUNE_PRIORITY = [
  'remaining_steps',
  'files_status',
  'decisions_pitfalls',
  'verification_commands',
  'goals_constraints',
];

const diskSnapshots = new WeakMap();
const lastBriefHashes = new Map();
const primarySessions = new Map();

export function createStateDraft(state) {
  const draft = structuredClone(state);
  const last = diskSnapshots.get(state);
  if (last) diskSnapshots.set(draft, { ...last });
  return draft;
}

export function needsStatePersistence(state) {
  const snapshot = diskSnapshots.get(state);
  return !snapshot?.json || !snapshot.brief || snapshot.dirty || snapshot.revision !== state.revision;
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function createEmptyState(sessionId = 'default', contextWindow = 128000) {
  return {
    version: 1,
    sessionId: String(sessionId || 'default'),
    updatedAt: Date.now(),
    revision: 0,
    lastGovernedSeq: 0,
    lastTopicSignature: '',
    clarity: computeClarity(0, contextWindow, DEFAULT_CONTEXT_POLICY.governance),
    blocks: {
      goals_constraints: [],
      files_status: [],
      decisions_pitfalls: [],
      remaining_steps: [],
      verification_commands: [],
    },
    foldedOrSuperseded: [],
    subagentReceipts: [],
    stats: {
      maskedCount: 0,
      maskedBytesSaved: 0,
      compactionCount: 0,
      supersededCount: 0,
      coldEntriesCount: 0,
    },
    manualOverrides: {
      pinnedIds: [],
      droppedIds: [],
      restoredIds: [],
    },
  };
}

export function computeClarity(activeTokens = 0, contextWindow = 128000, govPolicy = DEFAULT_CONTEXT_POLICY.governance) {
  const safeWindow = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : (govPolicy.default_context_window ?? 128000);
  const safeTokens = Number.isFinite(activeTokens) && activeTokens >= 0 ? activeTokens : 0;
  const occupancyRatio = Number((safeTokens / safeWindow).toFixed(4));
  const clarityScore = Number(Math.max(0, 1 - occupancyRatio).toFixed(4));
  const clarityPercent = Number((clarityScore * 100).toFixed(1));
  const minRatio = govPolicy.trigger_ratio_min ?? 0.45;
  const maxRatio = govPolicy.trigger_ratio_max ?? 0.50;
  const maxTokens = govPolicy.trigger_tokens_max ?? 100000;
  const overHard = safeTokens >= maxTokens || occupancyRatio >= maxRatio;
  const level = overHard
    ? 'critical'
    : occupancyRatio >= minRatio
      ? 'compact_recommended'
      : occupancyRatio >= 0.35
        ? 'watch'
        : 'healthy';
  return {
    activeTokens: safeTokens,
    contextWindow: safeWindow,
    occupancyRatio,
    clarityScore,
    clarityPercent,
    level,
    watermarkMin: minRatio,
    watermarkMax: maxRatio,
    triggerTokensMax: maxTokens,
    compactionRecommended: overHard || occupancyRatio >= minRatio,
  };
}

export function resolveStatePaths(workspaceRoot, stateConfig = DEFAULT_CONTEXT_POLICY.state_exposure, sessionId) {
  const root = workspaceRoot || process.cwd();
  let dir = join(root, stateConfig.state_dir_name || '.dsh-context');
  // Preserve the original editable files for their owner. Reserve the path before
  // any async compaction so simultaneous sessions cannot both claim it.
  if (sessionId != null) {
    const id = String(sessionId);
    const file = stateConfig.state_file || 'state.json';
    const primary = resolve(dir, file);
    const key = process.platform === 'win32' ? primary.toLowerCase() : primary;
    if (!primarySessions.has(key)) {
      let owner;
      try {
        owner = JSON.parse(readFileSync(primary, 'utf8'))?.sessionId;
      } catch (error) {
        if (error.code !== 'ENOENT') owner = null;
        else if (existsSync(join(dir, 'sessions', sha256(id).slice(0, 24), file))) owner = null;
      }
      primarySessions.set(key, owner === undefined ? id : owner);
    }
    if (primarySessions.get(key) !== id) dir = join(dir, 'sessions', sha256(id).slice(0, 24));
  }
  return {
    dir,
    stateJsonPath: join(dir, stateConfig.state_file || 'state.json'),
    activeBriefPath: join(dir, stateConfig.active_brief_file || 'active-brief.md'),
  };
}

export function listActiveItems(state) {
  const items = [];
  for (const key of BLOCK_KEYS) {
    for (const item of state.blocks?.[key] ?? []) {
      if (item && item.status === 'active') items.push(item);
    }
  }
  return items;
}

export function findItemInState(state, itemId) {
  for (const key of BLOCK_KEYS) {
    const list = state.blocks?.[key] ?? [];
    const idx = list.findIndex(item => item?.id === itemId);
    if (idx >= 0) return { location: 'active', block: key, index: idx, item: list[idx] };
  }
  const foldedIdx = (state.foldedOrSuperseded ?? []).findIndex(item => item?.id === itemId);
  if (foldedIdx >= 0) {
    return { location: 'folded', index: foldedIdx, item: state.foldedOrSuperseded[foldedIdx] };
  }
  return null;
}

function addUnique(arr, id) {
  if (!arr.includes(id)) arr.push(id);
}

function removeValue(arr, id) {
  const idx = arr.indexOf(id);
  if (idx >= 0) arr.splice(idx, 1);
}

function reopen(item, revision) {
  item.status = 'active';
  item.validFrom = revision;
  item.validUntil = null;
  item.updatedAt = Date.now();
  delete item.supersededBy;
  if (item.meta?.negativeExperience) item.meta.resolved = false;
}

/**
 * Pin an item so automatic pruning/compaction will never remove it.
 * If the item is currently in `foldedOrSuperseded`, restores it to active first.
 */
export function pinItem(state, itemId, { revision = (state.revision ?? 0) + 1 } = {}) {
  const found = findItemInState(state, itemId);
  if (!found) return { ok: false, reason: 'not-found' };
  if (found.location === 'folded') {
    const [restored] = state.foldedOrSuperseded.splice(found.index, 1);
    const targetBlock = BLOCK_KEYS.includes(restored.block) ? restored.block : 'decisions_pitfalls';
    reopen(restored, revision);
    restored.pinned = true;
    state.blocks[targetBlock].push(restored);
  } else {
    found.item.pinned = true;
    found.item.status = 'active';
    found.item.updatedAt = Date.now();
  }
  state.manualOverrides ??= { pinnedIds: [], droppedIds: [], restoredIds: [] };
  addUnique(state.manualOverrides.pinnedIds, itemId);
  removeValue(state.manualOverrides.droppedIds, itemId);
  state.revision = revision;
  state.updatedAt = Date.now();
  return { ok: true, action: 'pin', itemId };
}

function closeVersion(target, { archive, sessionId, revision, reason, supersededBy }) {
  target.validFrom ??= 0;
  target.validUntil = revision;
  target.status = reason === 'superseded' ? 'superseded' : reason === 'folded' ? 'folded' : 'dropped';
  target.pinned = false;
  target.updatedAt = Date.now();
  if (supersededBy) target.supersededBy = supersededBy;

  if (archive && sessionId) {
    const archived = archive.archiveEntry(sessionId, {
      kind: target.status === 'superseded' ? 'superseded' : 'dropped',
      title: `${BLOCK_TITLES[target.block] ?? target.block}: ${target.text.slice(0, 80)}`,
      target: target.topicKey || target.id,
      itemId: target.id,
      validFrom: target.validFrom,
      validUntil: target.validUntil,
      supersededBy,
      tags: [target.block, target.status, ...(target.topicKey ? [target.topicKey] : [])],
      content: target.meta?.sourceLine ?? target.text,
    });
    if (archived?.id) target.archiveId = archived.id;
  }
}

/**
 * Drop/supersede an item out of the active brief and settle it into cold archive.
 */
export function dropItem(state, itemId, {
  archive, sessionId = state.sessionId, reason = 'dropped', supersededBy, replacement,
  revision = (state.revision ?? 0) + 1,
} = {}) {
  const found = findItemInState(state, itemId);
  if (!found) return { ok: false, reason: 'not-found' };
  const target = found.item;
  if (found.location === 'folded' && target.validUntil != null) {
    return { ok: true, action: 'drop', itemId, archiveId: target.archiveId };
  }
  closeVersion(target, { archive, sessionId, revision, reason, supersededBy });
  state.revision = revision;
  state.updatedAt = target.updatedAt;

  // An in-place replacement keeps its slot, identity and manual overrides.
  // Only its closed version lives in the archive.
  if (replacement && found.location === 'active') {
    state.blocks[found.block][found.index] = replacement;
    return { ok: true, action: 'supersede', itemId, archiveId: target.archiveId };
  }
  if (found.location === 'active') {
    state.blocks[found.block].splice(found.index, 1);
    state.foldedOrSuperseded.push(target);
  }
  state.manualOverrides ??= { pinnedIds: [], droppedIds: [], restoredIds: [] };
  removeValue(state.manualOverrides.pinnedIds, itemId);
  if (reason !== 'folded' || target.meta?.negativeExperience) removeValue(state.manualOverrides.restoredIds, itemId);
  if (reason === 'dropped') addUnique(state.manualOverrides.droppedIds, itemId);
  if (reason === 'superseded') state.stats.supersededCount = (state.stats.supersededCount ?? 0) + 1;
  return { ok: true, action: reason === 'superseded' ? 'supersede' : 'drop', itemId, archiveId: target.archiveId };
}

/**
 * Restore a folded/dropped/superseded item back into its active block.
 */
export function restoreItem(state, itemId, {
  archive, sessionId = state.sessionId, revision = (state.revision ?? 0) + 1,
} = {}) {
  const found = findItemInState(state, itemId);
  if (found?.location === 'active') {
    found.item.status = 'active';
    return { ok: true, action: 'restore', itemId, alreadyActive: true };
  }
  if (found?.location === 'folded') {
    const [item] = state.foldedOrSuperseded.splice(found.index, 1);
    const block = BLOCK_KEYS.includes(item.block) ? item.block : 'decisions_pitfalls';
    reopen(item, revision);
    state.blocks[block].push(item);
    state.manualOverrides ??= { pinnedIds: [], droppedIds: [], restoredIds: [] };
    removeValue(state.manualOverrides.droppedIds, itemId);
    addUnique(state.manualOverrides.restoredIds, itemId);
    state.revision = revision;
    state.updatedAt = Date.now();
    return { ok: true, action: 'restore', itemId };
  }
  if (archive && sessionId) {
    const archived = archive.getEntry(sessionId, itemId);
    if (archived) {
      if (archived.itemId && findItemInState(state, archived.itemId)) {
        return restoreItem(state, archived.itemId, { revision });
      }
      const blockTag = archived.tags?.find(tag => BLOCK_KEYS.includes(tag)) ?? 'decisions_pitfalls';
      const restored = {
        id: archived.itemId || archived.id,
        block: blockTag,
        text: archived.content,
        topicKey: archived.target || undefined,
        status: 'active',
        validFrom: revision,
        validUntil: null,
        pinned: false,
        archiveId: archived.id,
        updatedAt: Date.now(),
      };
      state.blocks[blockTag].push(restored);
      state.manualOverrides ??= { pinnedIds: [], droppedIds: [], restoredIds: [] };
      removeValue(state.manualOverrides.droppedIds, restored.id);
      addUnique(state.manualOverrides.restoredIds, restored.id);
      state.revision = revision;
      state.updatedAt = Date.now();
      return { ok: true, action: 'restore', itemId: restored.id };
    }
  }
  return { ok: false, reason: 'not-found' };
}

/**
 * Enforce the soft active-item ceiling (`active_items_soft_max`, default 8).
 * Pinned items are never evicted automatically.
 */
export function enforceActiveSoftCap(state, {
  softMax = 8, archive, sessionId, revision = (state.revision ?? 0) + 1,
} = {}) {
  const evicted = [];
  while (listActiveItems(state).length > softMax) {
    let candidate = null;
    for (const block of BLOCK_PRUNE_PRIORITY) {
      const list = state.blocks[block] ?? [];
      const unpinned = list.filter(item => item?.status === 'active' && !item.pinned);
      if (unpinned.length > 0) {
        // Prefer evicting completed steps first, otherwise oldest unpinned item.
        candidate = unpinned.find(item => item.meta?.done === true) ?? unpinned[0];
        // A failed test also produces a command row. Keep the bounded diagnostic
        // in preference to an older command when both compete for the last slot.
        if (candidate.meta?.negativeExperience) {
          candidate = state.blocks.verification_commands.find(item => item.status === 'active' && !item.pinned) ?? candidate;
        }
        break;
      }
    }
    if (!candidate) break; // All remaining active items are pinned.
    const res = dropItem(state, candidate.id, { archive, sessionId, reason: 'folded', revision });
    if (!res.ok) break;
    evicted.push(candidate.id);
  }
  return evicted;
}

export function renderActiveBriefMarkdown(state) {
  const clarity = state.clarity ?? computeClarity();
  const activeCount = listActiveItems(state).length;
  const lines = [
    '# DSH 上下文活跃简报 (Active Context Brief)',
    '',
    `- 会话 ID: \`${state.sessionId}\` | 修订版: \`${state.revision ?? 0}\``,
    `- 窗口清晰度水位: **${clarity.clarityPercent}%** (已用 ${(clarity.occupancyRatio * 100).toFixed(1)}% / ${clarity.activeTokens} / ${clarity.contextWindow} tokens, 状态: \`${clarity.level}\`)`,
    `- 活跃条目数: **${activeCount}** (建议软上限 5–8 条) | 近期折叠/废止: **${state.foldedOrSuperseded?.length ?? 0}**`,
    '',
    '> 人工审阅与覆写指南：在下方条目行末添加 `[PIN]` 钉死、`[DROP]` 废止，或在折叠清单行末添加 `[RESTORE]` 捞回；保存文件后下一轮立即生效。',
    '',
  ];

  for (const key of BLOCK_KEYS) {
    lines.push(`## ${BLOCK_TITLES[key]}`);
    const items = (state.blocks?.[key] ?? []).filter(item => item?.status === 'active');
    if (!items.length) {
      lines.push('- （暂无）');
    } else {
      for (const item of items) {
        const pinTag = item.pinned ? ' [PIN]' : '';
        lines.push(`- [${item.id}] ${item.text}${pinTag}`);
      }
    }
    lines.push('');
  }

  lines.push('## 近期折叠 / 废止清单（占 0 活跃 Token，支持 [RESTORE] 捞回）');
  const folded = (state.foldedOrSuperseded ?? []).slice(-12);
  if (!folded.length) {
    lines.push('- （暂无）');
  } else {
    for (const item of folded) {
      const statusLabel = item.status === 'superseded'
        ? `已废止${item.supersededBy ? ` -> ${item.supersededBy}` : ''}`
        : '已折叠/移除';
      const archiveRef = item.archiveId ? ` (冷归档: ${item.archiveId})` : '';
      lines.push(`- [${item.id}] (${statusLabel}) ${item.text}${archiveRef}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function parseBriefDirectives(markdown) {
  const actions = [];
  const editedTexts = new Map();
  const lines = String(markdown ?? '').split(/\r?\n/u);
  for (const line of lines) {
    const match = /^\s*-\s*\[([a-zA-Z0-9_-]+)\]\s*(.+)$/u.exec(line);
    if (!match) continue;
    const id = match[1];
    let body = match[2].trim();
    if (/\[DROP\]/iu.test(body)) {
      actions.push({ action: 'drop', itemId: id });
      body = body.replace(/\[DROP\]/giu, '').trim();
    } else if (/\[RESTORE\]/iu.test(body)) {
      actions.push({ action: 'restore', itemId: id });
      body = body.replace(/\[RESTORE\]/giu, '').trim();
    } else if (/\[PIN\]/iu.test(body)) {
      actions.push({ action: 'pin', itemId: id });
      body = body.replace(/\[PIN\]/giu, '').trim();
    } else {
      actions.push({ action: 'unpin_if_previously_pinned', itemId: id });
    }
    if (body && !/^\((?:已废止|已折叠\/移除)/u.test(body)) {
      editedTexts.set(id, body);
    }
  }
  return { actions, editedTexts };
}

/**
 * Sync human edits from `.dsh-context/state.json` or `.dsh-context/active-brief.md`
 * so manual pin/drop/restore or text overrides take effect on the very next turn.
 */
export function syncStateFromDisk(currentState, workspaceRoot, { archive, sessionId, policy, logger, deferPersist = false } = {}) {
  const cfg = policy?.state_exposure ?? loadContextPolicy({ logger }).policy.state_exposure;
  const paths = resolveStatePaths(workspaceRoot, cfg, sessionId ?? currentState?.sessionId);

  return runFailOpenSync(() => {
    const json = fileVersion(paths.stateJsonPath);
    const brief = fileVersion(paths.activeBriefPath);
    const last = diskSnapshots.get(currentState);
    const samePaths = last && last.jsonPath === paths.stateJsonPath && last.briefPath === paths.activeBriefPath;
    const sameSession = !sessionId || currentState?.sessionId === String(sessionId);
    const unchanged = sameSession && samePaths && last.json === json && last.brief === brief;
    let state = sameSession && (!last || samePaths) ? currentState : null;
    if (state && !unchanged) state = structuredClone(state);
    let changed = false;
    let jsonHash = samePaths ? last.jsonHash : undefined;
    let briefHash = samePaths ? last.briefHash : undefined;
    let briefText = samePaths && brief ? last.briefText : undefined;

    if (json && (!state || !samePaths || last.json !== json)) {
      const rawJson = readFileSync(paths.stateJsonPath, 'utf8');
      jsonHash = sha256(rawJson);
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && parsed.blocks &&
          (!sessionId || parsed.sessionId === String(sessionId))) {
        state = parsed;
        changed = true;
      }
    }

    state ??= createEmptyState(sessionId || 'default', policy?.governance?.default_context_window ?? 128000);

    // A single save may change several items and their pin/drop directives.
    const transaction = { archive, sessionId: state.sessionId, revision: (state.revision ?? 0) + 1 };
    function recordTextEdit(before, item) {
      closeVersion({ ...before }, { ...transaction, reason: 'superseded' });
      item.validFrom = state.revision = transaction.revision;
      item.validUntil = null;
      item.updatedAt = state.updatedAt = Date.now();
      if (item.meta?.sourceLine === before.meta?.sourceLine && item.meta?.sourceLine) {
        item.meta = { ...item.meta };
        delete item.meta.sourceLine;
      }
      changed = true;
    }
    if (changed && sameSession && samePaths && currentState.revision === state.revision) {
      for (const item of listActiveItems(state)) {
        const before = findItemInState(currentState, item.id);
        if (before?.location !== 'active' || before.item.text === item.text) continue;
        recordTextEdit(before.item, item);
      }
    }

    // Apply explicit manualOverrides arrays from state.json if edited manually.
    // A new update can reintroduce a previously dropped id even without a file edit.
    const overrides = state.manualOverrides ?? {};
    if (Array.isArray(overrides.droppedIds)) {
      for (const id of [...overrides.droppedIds]) {
        const found = findItemInState(state, id);
        if (found?.location === 'active') {
          dropItem(state, id, transaction);
          changed = true;
        }
      }
    }
    if (Array.isArray(overrides.restoredIds)) {
      for (const id of [...overrides.restoredIds]) {
        const found = findItemInState(state, id);
        if (found?.location === 'folded') {
          restoreItem(state, id, transaction);
          changed = true;
        }
      }
    }
    if (Array.isArray(overrides.pinnedIds)) {
      for (const id of overrides.pinnedIds) {
        const found = findItemInState(state, id);
        if (found && (!found.item.pinned || found.location === 'folded')) {
          pinItem(state, id, transaction);
          changed = true;
        }
      }
    }

    if (brief && (!samePaths || last.brief !== brief)) {
      const rawMd = readFileSync(paths.activeBriefPath, 'utf8');
      briefText = rawMd;
      const writtenMdHash = lastBriefHashes.get(paths.activeBriefPath) ?? briefHash;
      briefHash = sha256(rawMd);
      const briefSession = /^- 会话 ID: `([^`]+)`/mu.exec(rawMd)?.[1];
      if ((!briefSession || briefSession === state.sessionId) && writtenMdHash && briefHash !== writtenMdHash) {
        const { actions, editedTexts } = parseBriefDirectives(rawMd);
        for (const [id, text] of editedTexts) {
          const found = findItemInState(state, id);
          if (found?.location === 'active' && found.item.text !== text) {
            recordTextEdit({ ...found.item }, found.item);
            found.item.text = text;
          }
        }
        for (const directive of actions) {
          if (directive.action === 'pin') {
            if (pinItem(state, directive.itemId, transaction).ok) changed = true;
          } else if (directive.action === 'drop') {
            if (dropItem(state, directive.itemId, transaction).ok) changed = true;
          } else if (directive.action === 'restore') {
            if (restoreItem(state, directive.itemId, transaction).ok) changed = true;
          } else if (directive.action === 'unpin_if_previously_pinned') {
            const found = findItemInState(state, directive.itemId);
            if (found?.location === 'active' && found.item.pinned) {
              found.item.pinned = false;
              removeValue(state.manualOverrides?.pinnedIds ?? [], directive.itemId);
              changed = true;
            }
          }
        }
      }
    }

    if (unchanged && !changed) return { state, changed, paths };
    diskSnapshots.set(state, {
      jsonPath: paths.stateJsonPath, briefPath: paths.activeBriefPath,
      json, brief, jsonHash, briefHash, briefText, revision: last?.revision, dirty: changed || !!last?.dirty,
    });
    if (changed && !deferPersist) {
      persistStateToDisk(state, workspaceRoot, { policy, logger });
    }
    return { state, changed, paths };
  }, {
    state: currentState && (!sessionId || currentState.sessionId === String(sessionId))
      ? currentState : createEmptyState(sessionId),
    changed: false, paths,
  }, logger, 'state_sync_from_disk', policy);
}

export function persistStateToDisk(state, workspaceRoot, { policy, logger } = {}) {
  const cfg = policy?.state_exposure ?? loadContextPolicy({ logger }).policy.state_exposure;
  const paths = resolveStatePaths(workspaceRoot, cfg, state.sessionId);
  return runFailOpenSync(() => {
    const last = diskSnapshots.get(state);
    if (last) last.dirty = true;
    const jsonText = JSON.stringify(state, null, 2) + '\n';
    const mdText = renderActiveBriefMarkdown(state);
    const jsonHash = sha256(jsonText);
    const briefHash = sha256(mdText);
    function save(path, text, hash, oldPath, oldHash, version) {
      if (version && path === oldPath && hash === oldHash && fileVersion(path) === version) return version;
      return writeFileAtomic(path, text);
    }
    // Commit the authoritative cursor only after the editable brief succeeded.
    const brief = save(paths.activeBriefPath, mdText, briefHash, last?.briefPath, last?.briefHash, last?.brief);
    lastBriefHashes.set(paths.activeBriefPath, briefHash);
    let json;
    try {
      json = save(paths.stateJsonPath, jsonText, jsonHash, last?.jsonPath, last?.jsonHash, last?.json);
    } catch (error) {
      // Undo only our own projection. A user may have edited it after the rename.
      try {
        if (last?.briefPath === paths.activeBriefPath && last.brief !== brief &&
            brief && fileVersion(paths.activeBriefPath) === brief) {
          if (last.briefText !== undefined) {
            writeFileAtomic(paths.activeBriefPath, last.briefText);
            lastBriefHashes.set(paths.activeBriefPath, last.briefHash);
          } else if (!last.brief) {
            unlinkSync(paths.activeBriefPath);
            lastBriefHashes.delete(paths.activeBriefPath);
          }
        }
      } catch (rollbackError) {
        logger?.warn?.(`dsh-context-governor: brief rollback failed (${rollbackError.code}).`);
      }
      throw error;
    }
    diskSnapshots.set(state, {
      jsonPath: paths.stateJsonPath, briefPath: paths.activeBriefPath,
      json, brief, jsonHash, briefHash, briefText: mdText, revision: state.revision, dirty: false,
    });
    return { ok: true, paths };
  }, { ok: false, paths }, logger, 'state_persist_to_disk', policy);
}

export function applyStateAction(workspaceRoot, { action, itemId, sessionId = 'default', archive, policy, logger } = {}) {
  const synced = syncStateFromDisk(null, workspaceRoot, { archive, sessionId, policy, logger, deferPersist: true });
  const state = synced.state;
  let result;
  if (action === 'pin') {
    result = pinItem(state, itemId);
  } else if (action === 'drop') {
    result = dropItem(state, itemId, { archive, sessionId: state.sessionId, reason: 'dropped' });
  } else if (action === 'restore') {
    result = restoreItem(state, itemId, { archive, sessionId: state.sessionId });
  } else {
    return { ok: false, reason: `unsupported-action:${action}` };
  }
  if (result.ok) {
    const persisted = persistStateToDisk(state, workspaceRoot, { policy, logger });
    if (!persisted.ok) return { ok: false, reason: 'persist-failed' };
  }
  return { ...result, state };
}
