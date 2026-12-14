import { deduplicateToolResults } from './tool-dedup.mjs';
import { retireHistory } from './retired-history.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadContextPolicy, runFailOpenAsync, runFailOpenSync } from './policy.mjs';
import { foldOlderReadOnlyToolOutputs, limitToolResults, compactReadOnlyHistory, maskSessionMessages, serializedMessageLength } from './masking.mjs';
import { ColdArchive, createContextRecallTool } from './recall.mjs';
import {
  applyStateAction,
  createStateDraft,
  persistStateToDisk,
  resolveStatePaths,
  syncStateFromDisk,
} from './state.mjs';
import {
  classifyTaskPhase,
  evaluateGovernanceTrigger,
  formatBriefForPrompt,
  routeIncrementalCompaction,
  runGovernanceCycle,
} from './governor.mjs';
import { foldSubagentResult, prepareSubagentInput } from './subagent-bridge.mjs';
import { probeContextInsightCapability } from './insight-bridge.mjs';
import { childIdentity, nativeDelegationTools, toolChildId } from '../dsh-subagent-events.mjs';

export const name = 'dsh-context-governor';
export const inject = ['tools', 'systemPrompt', 'llm'];

export {
  loadContextPolicy,
  foldOlderReadOnlyToolOutputs,
  limitToolResults,
  compactReadOnlyHistory,
  maskSessionMessages,
  ColdArchive,
  createContextRecallTool,
  applyStateAction,
  syncStateFromDisk,
  persistStateToDisk,
  classifyTaskPhase,
  evaluateGovernanceTrigger,
  routeIncrementalCompaction,
  runGovernanceCycle,
  prepareSubagentInput,
  foldSubagentResult,
  probeContextInsightCapability,
};

function resolveArchiveRoot(ctx) {
  const fn = ctx.get?.('dshHomePath');
  if (typeof fn === 'function') return fn('context-governor-cold');
  const dshHome = process.env.DSH_HOME;
  if (dshHome) return join(dshHome, 'context-governor-cold');
  return join(process.cwd(), '.dsh-context', 'cold-archive');
}

function resolveWorkspaceRoot(ctx, agent) {
  const headerCwd = agent?.session?.header?.cwd;
  if (typeof headerCwd === 'string' && headerCwd.trim() && existsSync(headerCwd)) return headerCwd;
  const workingDirectory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory;
  const wd = workingDirectory?.current?.();
  if (typeof wd === 'string' && wd.trim() && existsSync(wd)) return wd;
  return process.cwd();
}

function makeLlmCompactBridge(ctx) {
  const llm = ctx.llm;
  if (!llm || typeof llm.stream !== 'function') return undefined;
  return async (promptPayload, signal) => {
    const candidates = promptPayload.bypassModels ?? [];
    for (const modelId of candidates) {
      if (modelId.startsWith('codex-native/') || modelId === 'subscription-auto') continue;
      try {
        const chunks = [];
        for await (const chunk of llm.stream({
          provider: 'subscription',
          model: modelId,
          purpose: 'compaction',
          maxTokens: 512,
          messages: [{ role: 'user', content: [{ type: 'text', text: [promptPayload.instructions, promptPayload.input?.[0]?.content?.[0]?.text].filter(Boolean).join('\n\n') }] }],
          tools: [],
          signal,
        })) {
          chunks.push(chunk);
        }
        const text = chunks
          .filter(c => c.type === 'text-delta')
          .map(c => c.text ?? c.block?.text ?? '')
          .join('');
        const finish = chunks.findLast(chunk => chunk.type === 'finish');
        if (finish?.reason?.kind === 'stop' && text.trim()) return { model: modelId, text };
      } catch {
        signal?.throwIfAborted?.();
      }
    }
    return undefined;
  };
}

function isLocalHttpAllowed(req) {
  const address = req.socket?.remoteAddress;
  const authority = req.headers?.host ?? '';
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority) &&
    req.headers?.['sec-fetch-site'] !== 'cross-site';
}

export function apply(ctx, options = {}) {
  const logger = ctx.logger;
  const policyPath = options.policyPath;
  const archive = new ColdArchive(options.archiveRoot ?? resolveArchiveRoot(ctx), logger);
  const sessionStates = new Map();
  const maskedIds = new WeakMap();
  const pending = new Map();
  const workspaces = new Map();
  const seenUserMessages = new Map();
  const workingSets = new Map();
  let lastSessionId = 'default';

  // Synchronous actions stay synchronous when idle. A rejected cycle must not
  // poison the next mutation, and independent sessions never wait on each other.
  function serialize(id, run) {
    const previous = pending.get(id);
    const result = previous ? previous.then(run, run) : run();
    if (!result?.then) return result;
    pending.set(id, result);
    const release = () => { if (pending.get(id) === result) pending.delete(id); };
    result.then(release, release);
    return result;
  }

  function workspaceFor(sessionId, agent) {
    const key = String(sessionId);
    if (agent?.session?.id != null && String(agent.session.id) !== key) agent = undefined;
    const header = agent?.session?.header?.cwd;
    const cached = workspaces.get(key);
    if (cached && (!agent || header === cached.header) &&
        (cached.header === cached.root || performance.now() - cached.at < 250)) return cached.root;
    const root = resolveWorkspaceRoot(ctx, agent);
    workspaces.set(key, { root, header, at: performance.now() });
    return root;
  }

  const getRuntimeState = (sessionId, workspaceRoot, policy, deferPersist = false) => {
    const key = String(sessionId || 'default');
    const cached = sessionStates.get(key);
    const synced = syncStateFromDisk(cached?.root === workspaceRoot ? cached.state : undefined, workspaceRoot, {
      archive,
      deferPersist,
      sessionId: key,
      policy,
      logger,
    });
    sessionStates.set(key, { root: workspaceRoot, state: synced.state });
    return synced.state;
  };

  function readState(sessionId, root, policy) {
    const key = String(sessionId);
    if (pending.has(key)) {
      const cached = sessionStates.get(key);
      if (cached?.root === root) return cached.state;
      return syncStateFromDisk(null, root, { sessionId: key, policy, logger, deferPersist: true }).state;
    }
    return getRuntimeState(key, root, policy);
  }

  function action(opts) {
    const sessionId = String(opts?.sessionId ?? lastSessionId);
    const workspaceRoot = opts?.workspaceRoot ?? workspaceFor(sessionId);
    return serialize(sessionId, () => {
      const policy = opts?.policy ?? loadContextPolicy({ policyPath, logger }).policy;
      const result = applyStateAction(workspaceRoot, { ...opts, sessionId, policy, archive, logger });
      if (result.ok) sessionStates.set(sessionId, { root: workspaceRoot, state: result.state });
      return result;
    });
  }

  // Expose lightweight recall tool (read-only).
  const recallTool = createContextRecallTool({
    archive,
    getSessionId: () => lastSessionId,
    policyPath,
    logger,
  });
  const executeRecall = recallTool.execute;
  recallTool.execute = async (args, exec = {}) => {
    const id = String(exec.sessionId ?? exec.agent?.session?.id ?? lastSessionId);
    const result = await executeRecall(args, exec);
    // The host can request another projection before appending the tool result.
    const working = workingSets.get(id);
    if (working && result.found) {
      for (const hit of result.hits) {
        if (hit.kind === 'tool_output' && hit.target) working.recalls.set(hit.target, working.round);
      }
    }
    return result;
  };
  const disposeRecall = ctx.tools.register(recallTool);
  if (typeof disposeRecall === 'function') ctx.on('dispose', disposeRecall);

  // Static tool guidance only when context_recall is in the tool set (keeps prefix stable).
  const recallSectionOrder = ctx.systemPrompt.getSectionOrder?.('TOOL_WEB_SEARCH') ?? 100;
  ctx.systemPrompt.section({
    name: 'tool:context_recall',
    order: recallSectionOrder,
    text: ({ scope, toolSet }) => ctx.tools.get?.('context_recall', scope, toolSet)
      ? '历史长输出与已废止旧方案已沉降至本地冷归档（占 0 活跃 Token）。仅在确需原始细节时调用 context_recall(query/entryId) 按需检索。'
      : '',
  });

  // Dynamic runtime context block (never alters static system-prompt prefix).
  const baseContextOrder = ctx.systemPrompt.getContextOrder?.('TEAM_IDENTITY');
  const runtimeContextOrder = (Number.isFinite(baseContextOrder) ? baseContextOrder : 125) + 10;
  ctx.systemPrompt.context?.({
    name: 'context_governor',
    order: runtimeContextOrder,
    text: ({ agent, sessionId: explicitSessionId }) => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled) return '';
      return runFailOpenSync(() => {
        const sessionId = explicitSessionId ?? agent?.session?.id ?? lastSessionId;
        return formatBriefForPrompt(readState(sessionId, workspaceFor(sessionId, agent), policy));
      }, '', logger, 'system_prompt_context', policy);
    },
  });

  // The host pre-step waterfall only contains newly claimed user inputs.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    return runFailOpenSync(() => {
      if (agent?.session?.id) {
        const sessionId = String(agent.session.id);
        workspaceFor(sessionId, agent);
        lastSessionId = sessionId;
      }
      return decision;
    }, decision, logger, 'agent_pre_step', loadContextPolicy({ policyPath, logger }).policy);
  });

  function projectionOptions(sessionId, policy) {
    const obs = policy.observation_masking;
    if (!obs.adaptive_working_set) workingSets.delete(sessionId);
    else if (!workingSets.has(sessionId)) workingSets.set(sessionId, { round: 0, recalls: new Map() });
    const working = workingSets.get(sessionId);
    return {
      recentRecalls: working?.recalls,
      onRound(round, checkpoint) {
        working.round = round;
        for (const [target, at] of working.recalls) {
          if (at > round || checkpoint - at > 1) working.recalls.delete(target);
        }
      },
      resolveRecall: id => archive.getEntry(sessionId, id)?.target,
      resolveOutput: id => archive.getEntry(sessionId, id)?.content,
      archivedOutputs: () => archive.listEntries(sessionId, { kind: 'tool_output', includeParents: false }),
      onMaskedMessage({ callId, toolName, target, archiveTarget, excerpt, output, snapshotKey }, message) {
        if (!policy.cold_archive.enabled) throw new Error('cold archive disabled');
        const key = archiveTarget || target || callId || toolName;
        const cached = maskedIds.get(message);
        // Reuse only the content-derived id. The archive still validates the file on every lookup.
        const id = cached && cached.target === key && cached.output === output ? cached.id : undefined;
        const tags = ['masked', toolName];
        if (snapshotKey) tags.push(snapshotKey, 'source:' + callId);
        const entry = archive.archiveEntry(sessionId, {
          id, kind: 'tool_output', title: toolName, target: key,
          summary: excerpt, tags, content: output,
        });
        if (!entry?.id) throw new Error('cold archive write failed');
        if (!id && message) maskedIds.set(message, { target: key, output, id: entry.id });
        return entry.id;
      },
    };
  }

  async function prepareRequest(request) {
    if (!request.sessionId || request.purpose === 'compaction') return request;
    const { policy, error } = loadContextPolicy({ policyPath, logger });
    if (error || !policy.enabled) return request;
    const sessionId = String(request.sessionId);
    lastSessionId = sessionId;
    return serialize(sessionId, () => runFailOpenAsync(async () => {
      const workspaceRoot = workspaceFor(sessionId, request.agent);
      const previous = getRuntimeState(sessionId, workspaceRoot, policy, true);
      const taskPhase = classifyTaskPhase(request.messages);
      const masked = maskSessionMessages(request.messages, {
        taskPhase,
        policy,
        logger,
        ...projectionOptions(sessionId, policy),
      });
      const isHistory = message => !['runtime-context', 'skill-invocation'].includes(message.source?.kind);
      const messages = masked.messages.filter(isHistory);
      // A first request can already contain frozen results. Inspect originals
      // locally for diagnostics, keeping the compaction input masked.
      const observations = policy.governance.negative_experience_ledger && masked.foldedCount
        ? request.messages.filter(isHistory) : messages;
      const latestUser = messages.findLast(message => message.role === 'user' && (!message.source || message.source.kind === 'user'));
      const seen = seenUserMessages.get(sessionId) ?? new WeakSet();
      const freshUserInput = latestUser && !seen.has(latestUser);
      const boundary = freshUserInput && /(?:任务收尾|里程碑完成|结束当前任务|task complete|milestone complete)/iu.test(
        typeof latestUser.content === 'string' ? latestUser.content : latestUser.content?.map(block => block.text ?? '').join(' ') ?? '',
      ) ? 'task' : undefined;
      const contextWindow = request.contextWindow ?? previous.clarity?.contextWindow ?? policy.governance.default_context_window;
      const activeTokens = Math.ceil(serializedMessageLength(masked.messages, request.appendOnlyHistory) / 4);
      const cycle = await runGovernanceCycle({
        syncedState: previous, policy, taskPhase,
        sessionId, workspaceRoot, messages, observations, activeTokens, contextWindow, boundary,
        maskedStats: masked.foldedCount ? { count: masked.foldedCount, bytesSaved: masked.removedBytes } : undefined,
        llmCompact: makeLlmCompactBridge(ctx),
        archive, policyPath, signal: request.signal, logger,
        allowSummary: Boolean(freshUserInput || !previous.clarity?.compactionRecommended),
      });
      if (cycle?.reason === 'fail-open') return request;
      if (latestUser) {
        seen.add(latestUser);
        seenUserMessages.set(sessionId, seen);
      }
      if (cycle?.state) sessionStates.set(sessionId, { root: workspaceRoot, state: cycle.state });
      const mdl = policy.observation_masking.enabled && policy.observation_masking.mdl_diff_memory;
      if (request.appendOnlyHistory) {
        const dynamics = request.messages.findLast(message => message.source?.kind === 'runtime-context');
        const dshTailContext = dynamics?.content?.map(block => block.text ?? '').filter(Boolean).join('\n');
        const outgoing = deduplicateToolResults(retireHistory(
          masked.messages.filter(message => message.source?.kind !== 'runtime-context'),
          cycle?.state ?? previous,
        ), { mdl });
        return { ...request, messages: outgoing, dshTailContext };
      }
      const outgoing = deduplicateToolResults(retireHistory(masked.messages, cycle?.state ?? previous), { mdl });
      return outgoing !== request.messages ? { ...request, messages: outgoing } : request;
    }, request, logger, 'prepare_request', policy));
  }

  // Record subagent lineage and fold subagent completion outputs into <=400 char receipts.
  const parents = new Map();
  const receipts = new Map();
  function foldOnce(sessionId, childId, callId, policy, details) {
    const keys = [...new Set([childId, callId].filter(Boolean).map(String))];
    let cache = receipts.get(sessionId);
    if (!cache) receipts.set(sessionId, cache = new Map());
    const existing = keys.map(id => cache.get(id)).find(Boolean);
    const folded = existing ?? foldSubagentResult({
      ...details, sessionId, subagentId: childId || callId, archive, policy, logger,
    });
    if (folded.archiveId) {
      for (const key of keys) cache.set(key, folded);
      while (cache.size > 256) cache.delete(cache.keys().next().value);
    }
    return folded;
  }
  function rememberParent(childId, parentId) {
    if (!childId || !parentId || parents.get(childId) === parentId) return;
    parents.set(childId, parentId);
    if (parents.size > 1024) parents.delete(parents.keys().next().value);
    archive.recordLineage(String(childId), String(parentId));
  }
  ctx.on('subagent/start', (identity, parent) => {
    runFailOpenSync(() => {
      const {childId, parentId} = childIdentity(ctx, identity, parent);
      rememberParent(childId, parentId);
      if (parentId && parent?.session) workspaceFor(parentId, parent);
    }, undefined, logger, 'subagent_start', loadContextPolicy({ policyPath, logger }).policy);
  });

  ctx.on('subagent/end', payload => {
    const { policy, error } = loadContextPolicy({ policyPath, logger });
    if (error || !policy.enabled || !policy.subagent_bridge.enabled) return;
    return runFailOpenSync(() => {
      const childId = payload?.childId ?? payload?.id ?? payload?.sessionId;
      const parentId = payload?.parentSessionId ?? parents.get(childId);
      if (parentId === parents.get(childId)) parents.delete(childId);
      if (!parentId) {
        logger?.warn?.('subagent/end 缺少父会话，跳过回执持久化。');
        return;
      }
      const sessionId = String(parentId);
      const rawOutput = Array.isArray(payload?.lastAssistantMessage)
        ? payload.lastAssistantMessage.filter(b => b?.type === 'text').map(b => b.text).join('\n')
        : String(payload?.output ?? '');
      if (!rawOutput.trim()) return;

      const folded = foldOnce(sessionId, childId, payload.callId, policy, {
        agentName: payload?.label ?? payload?.role ?? payload?.provider,
        rawOutput,
      });
      const workspaceRoot = workspaceFor(sessionId);
      return serialize(sessionId, () => runFailOpenSync(() => {
        const previous = getRuntimeState(sessionId, workspaceRoot, policy, true);
        if (folded.archiveId && previous.subagentReceipts?.some(item => item.archiveId === folded.archiveId)) return;
        const state = createStateDraft(previous);
        state.subagentReceipts = [...(state.subagentReceipts ?? []).slice(-19), {
          subagentId: childId ?? payload.callId,
          receipt: folded.receipt,
          archiveId: folded.archiveId,
          createdAt: Date.now(),
        }];
        if (persistStateToDisk(state, workspaceRoot, { policy, logger }).ok) {
          sessionStates.set(sessionId, { root: workspaceRoot, state });
        }
      }, undefined, logger, 'persist_receipt', policy));
    }, undefined, logger, 'subagent_end', policy);
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'accept' || result?.isError) return decision;
    if (exec?.name !== 'dsh_delegate_role' && !nativeDelegationTools.has(exec?.name)) return decision;
    const { policy, error } = loadContextPolicy({ policyPath, logger });
    if (error || !policy.enabled || !policy.subagent_bridge.enabled) return decision;
    return runFailOpenSync(() => {
      const parentId = exec.parentSessionId ?? exec.sessionId ?? exec.agent?.session?.id;
      if (!parentId) return decision;
      const sessionId = String(parentId);
      const childId = toolChildId(exec, result, decision);
      rememberParent(childId, parentId);
      if (childId && exec.agent?.session?.id === parentId) workspaceFor(sessionId, exec.agent);
      const raw = (decision.content ?? result.content ?? [])
        .filter(b => b?.type === 'text')
        .map(b => b.text)
        .join('\n');
      if (!raw || raw.length <= policy.subagent_bridge.receipt_max_chars) return decision;

      if (exec.name === 'dsh_delegate_role') {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { /* Plain text receipt. */ }
        if (Array.isArray(parsed?.work)) {
          let changed = false;
          const single = parsed.work.length === 1 && parsed.work[0]?.attempts?.length === 1;
          for (const item of parsed.work) {
            for (const attempt of item?.attempts ?? []) {
              rememberParent(attempt?.childId, parentId);
              if (typeof attempt?.output === 'string' && attempt.output.length > policy.subagent_bridge.receipt_max_chars) {
                const callId = attempt.callId ?? (single ? exec.callId : undefined);
                const folded = foldOnce(sessionId, attempt.childId, callId, policy, {
                  agentName: attempt.role || attempt.name || item.description,
                  rawOutput: attempt.output,
                  changedFiles: attempt.workScope,
                });
                attempt.output = folded.receipt;
                if (folded.archiveId) attempt.archiveId = folded.archiveId;
                changed = true;
              }
            }
          }
          return changed ? { ...decision, content: [{ type: 'text', text: JSON.stringify(parsed) }] } : decision;
        }
      }

      const folded = foldOnce(sessionId, childId, exec.callId, policy, {
        agentName: exec.name,
        rawOutput: raw,
      });
      return {
        ...decision,
        content: [{ type: 'text', text: folded.receipt }],
      };
    }, decision, logger, 'tools_post_execute_subagent', policy);
  });

  ctx.on('session/disposed', session => {
    if (session?.id) {
      const key = String(session.id);
      return serialize(key, () => {
        sessionStates.delete(key);
        archive.releaseSession(key);
        workspaces.delete(key);
        receipts.delete(key);
        seenUserMessages.delete(key);
        workingSets.delete(key);
        if (lastSessionId === key) lastSessionId = 'default';
        for (const [childId, parentId] of parents) if (String(parentId) === key) parents.delete(childId);
      });
    }
  });

  // Expose lightweight HTTP API & programmatic Cordis service.
  const getInsightCapability = (policy = loadContextPolicy({ policyPath, logger }).policy) => probeContextInsightCapability({
    ctx,
    workspaceRoot: resolveWorkspaceRoot(ctx),
    dshHome: process.env.DSH_HOME,
    policy,
  });

  const api = {
    prepareRequest,
    getPolicy: () => loadContextPolicy({ policyPath, logger }).policy,
    getInsightCapability,
    getState: (sessionId = lastSessionId, workspaceRoot = workspaceFor(sessionId)) =>
      readState(sessionId, workspaceRoot, loadContextPolicy({ policyPath, logger }).policy),
    action,
    foldOlderReadOnlyToolOutputs(input, opts = {}) {
      const policy = opts?.policy ?? loadContextPolicy({ policyPath: opts?.policyPath ?? policyPath, logger }).policy;
      const obs = policy.observation_masking;
      if (opts?.sessionId && (obs?.mdl_diff_memory || obs?.adaptive_working_set)) {
        const hooks = projectionOptions(String(opts.sessionId), policy);
        return foldOlderReadOnlyToolOutputs(input, { policy, logger, ...hooks, onMasked: hooks.onMaskedMessage, ...opts });
      }
      return foldOlderReadOnlyToolOutputs(input, { policy, logger, ...opts });
    },
    limitToolResults,
    compactReadOnlyHistory,
    prepareSubagentInput: (opts) => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled) return { prompt: opts.taskBrief };
      return prepareSubagentInput({ policy, logger, ...opts });
    },
    foldSubagentResult: (opts) => foldSubagentResult({ archive, policyPath, logger, ...opts }),
    recall: (sessionId, query) => archive.search(String(sessionId ?? lastSessionId), query),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide('contextGovernor', api);
  }

  ctx.inject?.(['webServer'], host => {
    const send = (res, code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    const offState = host.webServer.register({
      kind: 'exact',
      path: '/dsh-context-governor/state',
      async handler(req, res) {
        if (!isLocalHttpAllowed(req)) return send(res, 403, {});
        if (req.method !== 'GET') return send(res, 405, {});
        const query = new URL(req.url, 'http://localhost').searchParams;
        const sessionId = query.get('sessionId') ?? lastSessionId;
        const workspaceRoot = workspaceFor(sessionId);
        const { policy } = loadContextPolicy({ policyPath, logger });
        const state = readState(sessionId, workspaceRoot, policy);
        return send(res, 200, {
          ok: true,
          insightBridge: getInsightCapability(policy),
          paths: resolveStatePaths(workspaceRoot, policy.state_exposure, sessionId),
          state,
        });
      },
    });
    if (typeof offState === 'function') host.on('dispose', offState);

    const offAction = host.webServer.register({
      kind: 'exact',
      path: '/dsh-context-governor/action',
      async handler(req, res) {
        if (!isLocalHttpAllowed(req)) return send(res, 403, {});
        if (req.method !== 'POST') return send(res, 405, {});
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 8192) return send(res, 413, {});
          chunks.push(chunk);
        }
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const sessionId = payload.sessionId ?? lastSessionId;
          if (payload.action === 'recall') {
            return send(res, 200, { ok: true, ...archive.search(String(sessionId), payload) });
          }
          const resAction = await action({
            action: payload.action,
            itemId: payload.itemId,
            sessionId,
          });
          return send(res, resAction.ok ? 200 : 400, resAction);
        } catch (error) {
          return send(res, 400, { ok: false, error: error?.message ?? 'invalid-request' });
        }
      },
    });
    if (typeof offAction === 'function') host.on('dispose', offAction);
  });

  return api;
}
