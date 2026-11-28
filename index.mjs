import { deduplicateToolResults } from './tool-dedup.mjs';
import { retireHistory } from './retired-history.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadContextPolicy, runFailOpenAsync, runFailOpenSync } from './policy.mjs';
import { foldOlderReadOnlyToolOutputs, limitToolResults, compactReadOnlyHistory, maskSessionMessages } from './masking.mjs';
import { ColdArchive, createContextRecallTool } from './recall.mjs';
import {
  applyStateAction,
  createEmptyState,
  persistStateToDisk,
  resolveStatePaths,
  syncStateFromDisk,
} from './state.mjs';
import {
  evaluateGovernanceTrigger,
  formatBriefForPrompt,
  routeIncrementalCompaction,
  runGovernanceCycle,
} from './governor.mjs';
import { foldSubagentResult, prepareSubagentInput } from './subagent-bridge.mjs';
import { probeContextInsightCapability } from './insight-bridge.mjs';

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
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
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
  let lastSessionId = 'default';

  const getRuntimeState = (sessionId, workspaceRoot, policy) => {
    const key = String(sessionId || 'default');
    lastSessionId = key;
    const synced = syncStateFromDisk(sessionStates.get(key), workspaceRoot, {
      archive,
      sessionId: key,
      policy,
      logger,
    });
    sessionStates.set(key, synced.state);
    return synced.state;
  };

  // Expose lightweight recall tool (read-only).
  const disposeRecall = ctx.tools.register(createContextRecallTool({
    archive,
    getSessionId: () => lastSessionId,
    policyPath,
    logger,
  }));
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
    text: ({ agent }) => runFailOpenSync(() => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled) return '';
      const sessionId = agent?.session?.id ?? lastSessionId;
      const workspaceRoot = resolveWorkspaceRoot(ctx, agent);
      const state = getRuntimeState(sessionId, workspaceRoot, policy);
      return formatBriefForPrompt(state);
    }, '', logger, 'system_prompt_context'),
  });

  const workspaces = new Map();
  const projectedPrefixes=new Map();

  // The host pre-step waterfall only contains newly claimed user inputs.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next();
    return runFailOpenSync(() => {
      if (agent?.session?.id) {
        const sessionId = String(agent.session.id);
        workspaces.set(sessionId, resolveWorkspaceRoot(ctx, agent));
        lastSessionId = sessionId;
      }
      return decision;
    }, decision, logger, 'agent_pre_step');
  });

  async function prepareRequest(request) {
    if (!request.sessionId || request.purpose === 'compaction') return request;
    return runFailOpenAsync(async () => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled) return request;
      const sessionId = String(request.sessionId);
      const workspaceRoot = workspaces.get(sessionId) ?? resolveWorkspaceRoot(ctx);
      const previous = getRuntimeState(sessionId, workspaceRoot, policy);
      const mask=()=>maskSessionMessages(request.messages, {
        policy,
        logger,
        onMasked: ({ callId, toolName, target, excerpt, output }) => {
          if (!policy.cold_archive.enabled) throw new Error('cold archive disabled');
          const entry = archive.archiveEntry(sessionId, {
            kind: 'tool_output', title: toolName, target: target || callId || toolName,
            summary: excerpt, tags: ['masked', toolName], content: output,
          });
          if (!entry?.id) throw new Error('cold archive write failed');
          return entry.id;
        },
      });
      const masked=request.appendOnlyHistory?{messages:request.messages}:mask();
      const messages = masked.messages.filter(message => !['runtime-context', 'skill-invocation'].includes(message.source?.kind));
      const latestUser = messages.findLast(message => message.role === 'user' && (!message.source || message.source.kind === 'user'));
      const freshUserInput = latestUser && !seenUserMessages.has(latestUser);
      const boundary = freshUserInput && /(?:任务收尾|里程碑完成|结束当前任务|task complete|milestone complete)/iu.test(
        latestUser.content?.map(block => block.text ?? '').join(' ') ?? '',
      ) ? 'task' : undefined;
      const contextWindow = request.contextWindow ?? previous.clarity?.contextWindow ?? policy.governance.default_context_window;
      const serialized=JSON.stringify(masked.messages);
      const activeTokens=Math.ceil((request.appendOnlyHistory?Buffer.byteLength(serialized,'utf8'):serialized.length)/4);
      const cycle = await runGovernanceCycle({
        sessionId, workspaceRoot, messages, activeTokens, contextWindow, boundary,
        llmCompact: makeLlmCompactBridge(ctx),
        archive, policyPath, signal: request.signal, logger,
        allowSummary: Boolean(freshUserInput || !previous.clarity?.compactionRecommended),
      });
      if (cycle?.reason === 'fail-open') return request;
      if (latestUser) seenUserMessages.add(latestUser);
      if (cycle?.state) sessionStates.set(sessionId, cycle.state);
      if(request.appendOnlyHistory){
        const raw=request.messages.filter(message=>message.source?.kind!=='runtime-context');
        const dynamics=request.messages.findLast(message=>message.source?.kind==='runtime-context');
        const dshTailContext=dynamics?.content?.map(block=>block.text??'').filter(Boolean).join('\n');
        const canProject=['watermark_soft','watermark_hard','task_boundary'].includes(cycle?.triggerReason);
        let outgoing=raw;
        if(canProject){
          // Keep the post-archive projection stable when later requests append more raw history.
          outgoing=retireHistory(mask().messages.filter(message=>message.source?.kind!=='runtime-context'),cycle.state??previous);
          projectedPrefixes.delete(sessionId);
          projectedPrefixes.set(sessionId,{raw:raw.map(message=>JSON.stringify(message)),outgoing});
          if(projectedPrefixes.size>64)projectedPrefixes.delete(projectedPrefixes.keys().next().value);
        }else{
          const prior=projectedPrefixes.get(sessionId);
          if(prior&&raw.length>=prior.raw.length&&prior.raw.every((entry,index)=>entry===JSON.stringify(raw[index])))
            outgoing=[...prior.outgoing,...raw.slice(prior.raw.length)];
          else if(prior)projectedPrefixes.delete(sessionId);
        }
        return {...request,messages:outgoing,dshTailContext};
      }
      const outgoing = deduplicateToolResults(retireHistory(masked.messages, cycle?.state ?? previous));
      return outgoing !== request.messages ? { ...request, messages: outgoing } : request;
    }, request, logger, 'prepare_request');
  }

  const seenUserMessages = new WeakSet();

  // Record subagent lineage and fold subagent completion outputs into <=400 char receipts.
  ctx.on('subagent/start', (identity, parent) => {
    runFailOpenSync(() => {
      const childId = identity?.childId ?? identity?.sessionId;
      const parentId = parent?.session?.id ?? identity?.parentSessionId;
      if (childId && parentId) archive.recordLineage(String(childId), String(parentId));
    }, undefined, logger, 'subagent_start');
  });

  ctx.on('subagent/end', payload => {
    runFailOpenSync(() => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled || !policy.subagent_bridge.enabled) return;
      const sessionId = String(payload?.parentSessionId ?? lastSessionId);
      const rawOutput = Array.isArray(payload?.lastAssistantMessage)
        ? payload.lastAssistantMessage.filter(b => b?.type === 'text').map(b => b.text).join('\n')
        : String(payload?.output ?? '');
      if (!rawOutput.trim()) return;

      const workspaceRoot = resolveWorkspaceRoot(ctx);
      const state = getRuntimeState(sessionId, workspaceRoot, policy);
      const folded = foldSubagentResult({
        sessionId,
        subagentId: payload?.childId,
        agentName: payload?.label ?? payload?.role,
        rawOutput,
        archive,
        policy,
        logger,
      });
      state.subagentReceipts = [...(state.subagentReceipts ?? []).slice(-19), {
        subagentId: payload?.childId,
        receipt: folded.receipt,
        archiveId: folded.archiveId,
        createdAt: Date.now(),
      }];
      persistStateToDisk(state, workspaceRoot, { policy, logger });
    }, undefined, logger, 'subagent_end');
  });

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'accept' || result?.isError) return decision;
    if (!['dsh_delegate_role', 'subagent', 'subagent_fork'].includes(exec?.name)) return decision;
    return runFailOpenSync(() => {
      const { policy, error } = loadContextPolicy({ policyPath, logger });
      if (error || !policy.enabled || !policy.subagent_bridge.enabled) return decision;
      const raw = (decision.content ?? result.content ?? [])
        .filter(b => b?.type === 'text')
        .map(b => b.text)
        .join('\n');
      if (!raw || raw.length <= policy.subagent_bridge.receipt_max_chars) return decision;

      const sessionId = String(exec.agent?.session?.id ?? lastSessionId);
      if (exec.name === 'dsh_delegate_role') {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.work)) {
            let changed = false;
            for (const item of parsed.work) {
              for (const attempt of item?.attempts ?? []) {
                if (typeof attempt?.output === 'string' && attempt.output.length > policy.subagent_bridge.receipt_max_chars) {
                  const folded = foldSubagentResult({
                    sessionId,
                    subagentId: attempt.childId || exec.callId,
                    agentName: attempt.role || attempt.name || item.description,
                    rawOutput: attempt.output,
                    changedFiles: attempt.workScope,
                    archive,
                    policy,
                    logger,
                  });
                  attempt.output = folded.receipt;
                  if (folded.archiveId) attempt.archiveId = folded.archiveId;
                  changed = true;
                }
              }
            }
            if (changed) {
              return { ...decision, content: [{ type: 'text', text: JSON.stringify(parsed) }] };
            }
            return decision;
          }
        } catch {
          // Non-JSON delegate output falls through to standard subagent receipt folding.
        }
      }

      const folded = foldSubagentResult({
        sessionId,
        subagentId: exec.callId,
        agentName: exec.name,
        rawOutput: raw,
        archive,
        policy,
        logger,
      });
      return {
        ...decision,
        content: [{ type: 'text', text: folded.receipt }],
      };
    }, decision, logger, 'tools_post_execute_subagent');
  });

  ctx.on('session/disposed', session => {
    projectedPrefixes.delete(String(session.id));
    if (session?.id) {
      sessionStates.delete(String(session.id));
      workspaces.delete(String(session.id));
    }
  });

  // Expose lightweight HTTP API & programmatic Cordis service.
  const insightCapability = probeContextInsightCapability({
    ctx,
    workspaceRoot: resolveWorkspaceRoot(ctx),
    dshHome: process.env.DSH_HOME,
    policy: loadContextPolicy({ policyPath, logger }).policy,
  });

  const api = {
    prepareRequest,
    getPolicy: () => loadContextPolicy({ policyPath, logger }).policy,
    getInsightCapability: () => insightCapability,
    getState: (sessionId = lastSessionId, workspaceRoot = resolveWorkspaceRoot(ctx)) =>
      getRuntimeState(sessionId, workspaceRoot, loadContextPolicy({ policyPath, logger }).policy),
    action: (opts) => applyStateAction(opts?.workspaceRoot ?? resolveWorkspaceRoot(ctx), {
      ...opts,
      sessionId: opts?.sessionId ?? lastSessionId,
      archive,
      logger,
    }),
    foldOlderReadOnlyToolOutputs: (input, opts) => foldOlderReadOnlyToolOutputs(input, { policyPath, logger, ...opts }),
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
        const sessionId = query.get('sessionId') || lastSessionId;
        const workspaceRoot = resolveWorkspaceRoot(ctx);
        const { policy } = loadContextPolicy({ policyPath, logger });
        const state = getRuntimeState(sessionId, workspaceRoot, policy);
        return send(res, 200, {
          ok: true,
          insightBridge: insightCapability,
          paths: resolveStatePaths(workspaceRoot, policy.state_exposure),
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
          const workspaceRoot = resolveWorkspaceRoot(ctx);
          const sessionId = payload.sessionId || lastSessionId;
          if (payload.action === 'recall') {
            return send(res, 200, { ok: true, ...archive.search(String(sessionId), payload) });
          }
          const resAction = applyStateAction(workspaceRoot, {
            action: payload.action,
            itemId: payload.itemId,
            sessionId,
            archive,
            logger,
          });
          if (resAction.ok) sessionStates.set(String(sessionId), resAction.state);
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
