import { readFileSync } from 'node:fs';
import { fileVersion } from './disk.mjs';
import { fileURLToPath } from 'node:url';

const DEFAULT_POLICY_URL = new URL('./context-policy.json', import.meta.url);

export const DEFAULT_CONTEXT_POLICY = Object.freeze({
  version: '1.0',
  enabled: true,
  fail_open: true,
  observation_masking: {
    enabled: true,
    keep_recent_rounds: 3,
    freeze_generation_rounds: 0,
    adaptive_working_set: false,
    working_set_hot_threshold: 0.35,
    working_set_max_hot_targets: 2,
    mdl_diff_memory: false,
    min_bytes: 1200,
    max_single_tool_bytes: 131072,
    summary_excerpt_chars: 140,
    foldable_tools: [
      'read', 'read_file', 'grep', 'glob', 'list_files', 'list_directory', 'search_files',
      'honest_search', 'web_search', 'search_web', 'read_url', 'fetch_url',
      'browser_page', 'canvas_read_state', 'retrieve_spill', 'context_recall',
      'pwsh', 'bash', 'terminal', 'exec_command',
    ],
    shell_log_tools: ['pwsh', 'bash', 'terminal', 'exec_command'],
    preserve_error_outputs: true,
  },
  governance: {
    trigger_ratio_min: 0.45,
    trigger_ratio_max: 0.50,
    trigger_tokens_max: 100000,
    default_context_window: 128000,
    trigger_on_task_boundary: true,
    trigger_on_topic_shift: true,
    active_items_soft_min: 5,
    active_items_soft_max: 8,
    negative_experience_ledger: false,
    negative_experience_max_items: 3,
    compact_bypass_models: [],
    allow_fallback_to_native_codex: false,
    compact_timeout_ms: 35000,
  },
  cold_archive: {
    enabled: true,
    max_recall_chars: 4000,
    max_recall_hits: 8,
  },
  subagent_bridge: {
    enabled: true,
    inject_agents_md: true,
    agents_md_max_chars: 4000,
    strip_parent_history: true,
    receipt_max_chars: 400,
  },
  state_exposure: {
    state_dir_name: '.dsh-context',
    active_brief_file: 'active-brief.md',
    state_file: 'state.json',
    hot_reload_each_turn: true,
  },
});

const cacheByPath = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertPositiveInt(value, min, name) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`context-policy: ${name} must be an integer >= ${min}`);
  }
  return value;
}

function assertRatio(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(`context-policy: ${name} must be a finite number in (0, 1)`);
  }
  return value;
}

function assertStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`context-policy: ${name} must be an array of non-empty strings`);
  }
  return value.map(item => item.trim());
}

/**
 * Validate and normalize a parsed policy object against defaults.
 */
export function validateContextPolicy(raw) {
  if (!isPlainObject(raw)) throw new Error('context-policy root must be a JSON object');
  const base = DEFAULT_CONTEXT_POLICY;
  const obsRaw = raw.observation_masking ?? {};
  const govRaw = raw.governance ?? {};
  const coldRaw = raw.cold_archive ?? {};
  const subRaw = raw.subagent_bridge ?? {};
  const stateRaw = raw.state_exposure ?? {};

  if (!isPlainObject(obsRaw) || !isPlainObject(govRaw) || !isPlainObject(coldRaw) ||
      !isPlainObject(subRaw) || !isPlainObject(stateRaw)) {
    throw new Error('context-policy sections must be objects');
  }

  const keepRecentRounds = assertPositiveInt(obsRaw.keep_recent_rounds ?? base.observation_masking.keep_recent_rounds, 1, 'observation_masking.keep_recent_rounds');
  const {
    freeze_generation_rounds: generation = base.observation_masking.freeze_generation_rounds,
    adaptive_working_set: adaptive = base.observation_masking.adaptive_working_set,
    working_set_hot_threshold: threshold = base.observation_masking.working_set_hot_threshold,
    working_set_max_hot_targets: maxHotTargets = base.observation_masking.working_set_max_hot_targets,
    mdl_diff_memory: differential = base.observation_masking.mdl_diff_memory,
  } = obsRaw;
  if (typeof adaptive !== 'boolean') throw new Error('context-policy: observation_masking.adaptive_working_set must be a boolean');
  if (!Number.isFinite(threshold)) throw new Error('context-policy: observation_masking.working_set_hot_threshold must be a finite number');
  if (typeof differential !== 'boolean') throw new Error('context-policy: observation_masking.mdl_diff_memory must be a boolean');
  const {
    negative_experience_ledger: ledger = base.governance.negative_experience_ledger,
    negative_experience_max_items: maxFailures = base.governance.negative_experience_max_items,
  } = govRaw;
  if (typeof ledger !== 'boolean') throw new Error('context-policy: governance.negative_experience_ledger must be a boolean');
  const minBytes = assertPositiveInt(obsRaw.min_bytes ?? base.observation_masking.min_bytes, 64, 'observation_masking.min_bytes');
  const maxSingleToolBytes = assertPositiveInt(obsRaw.max_single_tool_bytes ?? base.observation_masking.max_single_tool_bytes, 1024, 'observation_masking.max_single_tool_bytes');
  const summaryExcerptChars = assertPositiveInt(obsRaw.summary_excerpt_chars ?? base.observation_masking.summary_excerpt_chars, 40, 'observation_masking.summary_excerpt_chars');

  const triggerMin = assertRatio(govRaw.trigger_ratio_min ?? base.governance.trigger_ratio_min, 'governance.trigger_ratio_min');
  const triggerMax = assertRatio(govRaw.trigger_ratio_max ?? base.governance.trigger_ratio_max, 'governance.trigger_ratio_max');
  if (triggerMin > triggerMax) {
    throw new Error('context-policy: governance.trigger_ratio_min must be <= trigger_ratio_max');
  }

  const softMin = assertPositiveInt(govRaw.active_items_soft_min ?? base.governance.active_items_soft_min, 1, 'governance.active_items_soft_min');
  const softMax = assertPositiveInt(govRaw.active_items_soft_max ?? base.governance.active_items_soft_max, 1, 'governance.active_items_soft_max');
  if (softMin > softMax) {
    throw new Error('context-policy: governance.active_items_soft_min must be <= active_items_soft_max');
  }

  const bypassModels = assertStringArray(govRaw.compact_bypass_models ?? base.governance.compact_bypass_models, 'governance.compact_bypass_models');
  if (govRaw.allow_fallback_to_native_codex === true || bypassModels.some(id => id.startsWith('codex-native/'))) {
    throw new Error('context-policy: compaction bypass must not route or fall back to codex-native');
  }

  return {
    version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : base.version,
    enabled: raw.enabled !== false,
    fail_open: raw.fail_open !== false,
    observation_masking: {
      enabled: obsRaw.enabled !== false,
      keep_recent_rounds: keepRecentRounds,
      freeze_generation_rounds: assertPositiveInt(generation, 0, 'observation_masking.freeze_generation_rounds'),
      adaptive_working_set: adaptive,
      working_set_hot_threshold: threshold,
      working_set_max_hot_targets: assertPositiveInt(maxHotTargets, 1, 'observation_masking.working_set_max_hot_targets'),
      mdl_diff_memory: differential,
      min_bytes: minBytes,
      max_single_tool_bytes: maxSingleToolBytes,
      summary_excerpt_chars: summaryExcerptChars,
      foldable_tools: assertStringArray(obsRaw.foldable_tools ?? base.observation_masking.foldable_tools, 'observation_masking.foldable_tools'),
      shell_log_tools: assertStringArray(obsRaw.shell_log_tools ?? base.observation_masking.shell_log_tools, 'observation_masking.shell_log_tools'),
      preserve_error_outputs: obsRaw.preserve_error_outputs !== false,
    },
    governance: {
      trigger_ratio_min: triggerMin,
      trigger_ratio_max: triggerMax,
      trigger_tokens_max: assertPositiveInt(govRaw.trigger_tokens_max ?? base.governance.trigger_tokens_max, 1000, 'governance.trigger_tokens_max'),
      default_context_window: assertPositiveInt(govRaw.default_context_window ?? base.governance.default_context_window, 1024, 'governance.default_context_window'),
      trigger_on_task_boundary: govRaw.trigger_on_task_boundary !== false,
      trigger_on_topic_shift: govRaw.trigger_on_topic_shift !== false,
      active_items_soft_min: softMin,
      active_items_soft_max: softMax,
      negative_experience_ledger: ledger,
      negative_experience_max_items: assertPositiveInt(maxFailures, 1, 'governance.negative_experience_max_items'),
      compact_bypass_models: bypassModels,
      allow_fallback_to_native_codex: false,
      compact_timeout_ms: assertPositiveInt(govRaw.compact_timeout_ms ?? base.governance.compact_timeout_ms, 1000, 'governance.compact_timeout_ms'),
    },
    cold_archive: {
      enabled: coldRaw.enabled !== false,
      max_recall_chars: assertPositiveInt(coldRaw.max_recall_chars ?? base.cold_archive.max_recall_chars, 200, 'cold_archive.max_recall_chars'),
      max_recall_hits: assertPositiveInt(coldRaw.max_recall_hits ?? base.cold_archive.max_recall_hits, 1, 'cold_archive.max_recall_hits'),
    },
    subagent_bridge: {
      enabled: subRaw.enabled !== false,
      inject_agents_md: subRaw.inject_agents_md !== false,
      agents_md_max_chars: assertPositiveInt(subRaw.agents_md_max_chars ?? base.subagent_bridge.agents_md_max_chars, 200, 'subagent_bridge.agents_md_max_chars'),
      strip_parent_history: subRaw.strip_parent_history !== false,
      receipt_max_chars: assertPositiveInt(subRaw.receipt_max_chars ?? base.subagent_bridge.receipt_max_chars, 80, 'subagent_bridge.receipt_max_chars'),
    },
    state_exposure: {
      state_dir_name: typeof stateRaw.state_dir_name === 'string' && stateRaw.state_dir_name.trim()
        ? stateRaw.state_dir_name.trim()
        : base.state_exposure.state_dir_name,
      active_brief_file: typeof stateRaw.active_brief_file === 'string' && stateRaw.active_brief_file.trim()
        ? stateRaw.active_brief_file.trim()
        : base.state_exposure.active_brief_file,
      state_file: typeof stateRaw.state_file === 'string' && stateRaw.state_file.trim()
        ? stateRaw.state_file.trim()
        : base.state_exposure.state_file,
      hot_reload_each_turn: stateRaw.hot_reload_each_turn !== false,
    },
  };
}

function resolvePolicyPath(policyPath) {
  if (!policyPath) return fileURLToPath(DEFAULT_POLICY_URL);
  if (policyPath instanceof URL) return fileURLToPath(policyPath);
  return String(policyPath);
}

/**
 * Hot-read `context-policy.json`. On parse/validation failure, falls back
 * fail-open to the last valid policy (or built-in defaults) and logs a warning.
 */
export function loadContextPolicy({ policyPath, logger, force = false } = {}) {
  const resolvedPath = resolvePolicyPath(policyPath);
  const cached = cacheByPath.get(resolvedPath);
  try {
    // Coalesce synchronous hook bursts, but recheck on the next async turn.
    const now = performance.now();
    if (!force && cached && now - cached.checkedAt < 25) {
      return { policy: cached.policy, fromFallback: false, error: null, path: resolvedPath };
    }
    const version = fileVersion(resolvedPath);
    let entry = cached;
    if (force || !cached || cached.version !== version) {
      const rawText = readFileSync(resolvedPath, 'utf8');
      const policy = !force && cached?.rawText === rawText
        ? cached.policy : validateContextPolicy(JSON.parse(rawText));
      entry = { version, rawText, policy };
      cacheByPath.set(resolvedPath, entry);
    }
    entry.checkedAt = now;
    queueMicrotask(() => { entry.checkedAt = -Infinity; });
    return { policy: entry.policy, fromFallback: false, error: null, path: resolvedPath };
  } catch (error) {
    if (cached) cached.checkedAt = -Infinity;
    logger?.warn?.(`dsh-context-governor: context-policy.json hot-read failed (${error.message}); failing open with fallback policy.`);
    const fallback = cached?.policy ?? DEFAULT_CONTEXT_POLICY;
    return { policy: fallback, fromFallback: true, error, path: resolvedPath };
  }
}

export function clearPolicyCache(policyPath) {
  if (policyPath) cacheByPath.delete(resolvePolicyPath(policyPath));
  else cacheByPath.clear();
}

/**
 * Existing callers default to fail-open. Strict policies preserve the original error.
 */
export function runFailOpenSync(fn, fallbackValue, logger, label = 'governor', policy) {
  try {
    return fn();
  } catch (error) {
    if (policy?.fail_open === false || policy === false) throw error;
    logger?.warn?.(`dsh-context-governor: ${label} failed (${error?.message ?? error}); passing original context through (fail-open).`);
    return fallbackValue;
  }
}

export async function runFailOpenAsync(fn, fallbackValue, logger, label = 'governor', policy) {
  try {
    return await fn();
  } catch (error) {
    if (policy?.fail_open === false || policy === false) throw error;
    logger?.warn?.(`dsh-context-governor: ${label} failed (${error?.message ?? error}); passing original context through (fail-open).`);
    return fallbackValue;
  }
}
