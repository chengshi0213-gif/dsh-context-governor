import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  apply,
  applyStateAction,
  ColdArchive,
  createContextRecallTool,
  evaluateGovernanceTrigger,
  foldOlderReadOnlyToolOutputs,
  foldSubagentResult,
  loadContextPolicy,
  maskSessionMessages,
  prepareSubagentInput,
  probeContextInsightCapability,
  runGovernanceCycle,
  syncStateFromDisk,
} from '../index.mjs';
import { clearPolicyCache } from '../policy.mjs';

const TEMP_BASE = tmpdir();

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(TEMP_BASE, prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('1. 3 轮外 Observation Masking：保留最近 3 轮完整输出，折叠更早长文件/网页/只读日志且前缀稳定', async () => {
  await withTempDir('cg-mask-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));
    const longFile = 'FILE_START\n' + 'const value = 42; // 详细源码行\n'.repeat(80) + 'FILE_END';
    const longWeb = 'WEB_START\n' + '官方接口文档正文段落内容说明。\n'.repeat(80) + 'WEB_END';
    const longLog = 'LOG_START\n' + '[PASS] test case executed cleanly\n'.repeat(80) + 'LOG_END';

    const input = [
      { role: 'user', content: [{ type: 'input_text', text: 'R1 读源码' }] },
      { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/core.mjs' }) },
      { type: 'function_call_output', call_id: 'c1', output: longFile },

      { role: 'user', content: [{ type: 'input_text', text: 'R2 查网页' }] },
      { type: 'function_call', call_id: 'c2', name: 'fetch_url', arguments: JSON.stringify({ url: 'https://example.com/spec' }) },
      { type: 'function_call_output', call_id: 'c2', output: longWeb },

      { role: 'user', content: [{ type: 'input_text', text: 'R3 跑只读测试日志' }] },
      { type: 'function_call', call_id: 'c3', name: 'pwsh', arguments: JSON.stringify({ command: 'node --test tests/core.test.mjs' }) },
      { type: 'function_call_output', call_id: 'c3', output: longLog },

      // Mutating shell command older than 3 rounds must NOT be masked.
      { role: 'user', content: [{ type: 'input_text', text: 'R4 写文件' }] },
      { type: 'function_call', call_id: 'c4', name: 'pwsh', arguments: JSON.stringify({ command: 'Set-Content a.txt "ok"' }) },
      { type: 'function_call_output', call_id: 'c4', output: longLog },

      // Recent 3 rounds (R5, R6, R7) remain completely untouched.
      { role: 'user', content: [{ type: 'input_text', text: 'R5' }] },
      { type: 'function_call', call_id: 'c5', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/r5.mjs' }) },
      { type: 'function_call_output', call_id: 'c5', output: longFile },

      { role: 'user', content: [{ type: 'input_text', text: 'R6' }] },
      { type: 'function_call', call_id: 'c6', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/r6.mjs' }) },
      { type: 'function_call_output', call_id: 'c6', output: longFile },

      { role: 'user', content: [{ type: 'input_text', text: 'R7' }] },
      { type: 'function_call', call_id: 'c7', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/r7.mjs' }) },
      { type: 'function_call_output', call_id: 'c7', output: longFile },
    ];

    const res = foldOlderReadOnlyToolOutputs(input, {
      onMasked: ({ callId, toolName, target, excerpt, output }) =>
        archive.archiveEntry('sess-mask', { kind: 'tool_output', title: toolName, target: target || callId, summary: excerpt, content: output }).id,
    });

    assert.equal(res.foldedCount, 3);
    assert.ok(res.removedBytes > 4000);

    const out1 = res.input.find(r => r.call_id === 'c1' && r.type === 'function_call_output').output;
    const out2 = res.input.find(r => r.call_id === 'c2' && r.type === 'function_call_output').output;
    const out3 = res.input.find(r => r.call_id === 'c3' && r.type === 'function_call_output').output;
    const out4 = res.input.find(r => r.call_id === 'c4' && r.type === 'function_call_output').output;

    for (const masked of [out1, out2, out3]) {
      assert.doesNotMatch(masked, /\n/u);
      assert.match(masked, /chars,/u);
      assert.match(masked, /recall=rec_/u);
    }
    assert.match(out1, /read_file\(src\/core\.mjs\)/u);
    assert.match(out2, /fetch_url\(https:\/\/example\.com\/spec\)/u);
    assert.match(out3, /pwsh\(node --test tests\/core\.test\.mjs\)/u);
    assert.equal(out4, longLog);

    for (const id of ['c5', 'c6', 'c7']) {
      assert.equal(res.input.find(r => r.call_id === id && r.type === 'function_call_output').output, longFile);
    }

    // Prefix stability check: appending an 8th round produces identical placeholders for c1..c3.
    const nextInput = [
      ...input,
      { role: 'user', content: [{ type: 'input_text', text: 'R8' }] },
      { type: 'function_call', call_id: 'c8', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/r8.mjs' }) },
      { type: 'function_call_output', call_id: 'c8', output: longFile },
    ];
    const resNext = foldOlderReadOnlyToolOutputs(nextInput, {
      onMasked: ({ callId, toolName, target, excerpt, output }) =>
        archive.archiveEntry('sess-mask', { kind: 'tool_output', title: toolName, target: target || callId, summary: excerpt, content: output }).id,
    });
    assert.equal(resNext.input.find(r => r.call_id === 'c1' && r.type === 'function_call_output').output, out1);
    assert.equal(resNext.input.find(r => r.call_id === 'c2' && r.type === 'function_call_output').output, out2);
    assert.equal(resNext.input.find(r => r.call_id === 'c3' && r.type === 'function_call_output').output, out3);

    // Original content is fully preserved in ColdArchive (0 active tokens).
    const recallHit = archive.search('sess-mask', { query: 'FILE_END' });
    assert.equal(recallHit.found, true);
    assert.ok(recallHit.hits[0].content.includes('FILE_START'));
  });
});

test('2. 45%–50% 水位、100K 上限与任务边界治理：路由至低耗旁路（不回落原生 Codex）并增量维护 5 块结构', async () => {
  await withTempDir('cg-gov-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));
    const triggerAt46 = evaluateGovernanceTrigger({ activeTokens: 46000, contextWindow: 100000 });
    assert.equal(triggerAt46.shouldTrigger, true);
    assert.equal(triggerAt46.reason, 'watermark_soft');

    const triggerAt52 = evaluateGovernanceTrigger({ activeTokens: 52000, contextWindow: 100000 });
    assert.equal(triggerAt52.shouldTrigger, true);
    assert.equal(triggerAt52.reason, 'watermark_hard');

    const triggerAt100K = evaluateGovernanceTrigger({ activeTokens: 105000, contextWindow: 272000 });
    assert.equal(triggerAt100K.shouldTrigger, true);
    assert.equal(triggerAt100K.reason, 'watermark_hard');

    const bypassModel = 'fixture/compact-model';
    const policyPath = join(dir, 'context-policy.json');
    await writeFile(policyPath, JSON.stringify({
      governance: { compact_bypass_models: [bypassModel] },
    }), 'utf8');
    const bypassCalls = [];
    const cycle = await runGovernanceCycle({
      policyPath,
      sessionId: 'sess-gov',
      workspaceRoot: dir,
      activeTokens: 67000,
      contextWindow: 100000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '必须实现用户认证模块并保留审计日志' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_file', arguments: JSON.stringify({ file_path: 'src/auth.mjs' }) }] },
        { role: 'tool', toolCallId: 't1', isError: false, content: [{ type: 'text', text: 'auth source' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 't2', name: 'pwsh', arguments: JSON.stringify({ command: 'node --test tests/auth.test.mjs' }) }] },
        { role: 'tool', toolCallId: 't2', isError: false, content: [{ type: 'text', text: 'all passed' }] },
      ],
      archive,
      llmCompact: async payload => {
        bypassCalls.push(payload);
        assert.equal(payload.purpose, 'compaction');
        assert.equal(payload.allowFallbackToNativeCodex, false);
        assert.ok(payload.bypassModels.every(m => !m.startsWith('codex-native/')));
        return {
          model: payload.bypassModels[0],
          text: JSON.stringify({
            updates: [
              { block: 'remaining_steps', topicKey: 'step_audit', text: '补充审计日志持久化单测' },
            ],
          }),
        };
      },
    });

    assert.equal(cycle.triggered, true);
    assert.equal(cycle.usedLlm, true);
    assert.equal(cycle.model, 'fixture/compact-model');
    assert.equal(bypassCalls.length, 1);

    const { blocks } = cycle.state;
    assert.ok(blocks.goals_constraints.some(i => i.text.includes('用户认证模块')));
    assert.ok(blocks.files_status.some(i => i.text.includes('src/auth.mjs') && i.text.includes('verified')));
    assert.ok(blocks.remaining_steps.some(i => i.text.includes('审计日志持久化单测')));
    assert.ok(blocks.verification_commands.some(i => i.text.includes('node --test tests/auth.test.mjs') && i.text.includes('passed')));
    assert.equal(existsSync(join(dir, '.dsh-context', 'active-brief.md')), true);
    assert.equal(existsSync(join(dir, '.dsh-context', 'state.json')), true);
  });
});

test('3. 冲突主动废止（Supersede）与 context_recall 冷检索', async () => {
  await withTempDir('cg-sup-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));

    await runGovernanceCycle({
      sessionId: 'sess-sup',
      workspaceRoot: dir,
      archive,
      explicitUpdates: [
        { id: 'dec-cache-v1', block: 'decisions_pitfalls', topicKey: '缓存方案', text: '缓存方案：使用 InMemoryLRU 缓存会话数据' },
      ],
    });

    // New decision overrides old decision on same topic & supersede cue.
    const second = await runGovernanceCycle({
      sessionId: 'sess-sup',
      workspaceRoot: dir,
      archive,
      explicitUpdates: [
        { id: 'dec-cache-v2', block: 'decisions_pitfalls', topicKey: '缓存方案', text: '缓存方案：改用 SQLite WAL 持久化' },
      ],
    });

    const activeDecisions = second.state.blocks.decisions_pitfalls;
    assert.equal(activeDecisions.length, 1);
    assert.equal(activeDecisions[0].id, 'dec-cache-v2');
    assert.doesNotMatch(second.promptSection, /InMemoryLRU/u);
    assert.match(second.promptSection, /SQLite WAL/u);

    assert.equal(second.state.foldedOrSuperseded.length, 1);
    assert.equal(second.state.foldedOrSuperseded[0].id, 'dec-cache-v1');
    assert.equal(second.state.foldedOrSuperseded[0].status, 'superseded');
    assert.equal(second.state.foldedOrSuperseded[0].supersededBy, 'dec-cache-v2');

    // context_recall retrieves superseded item accurately from cold index.
    const recallTool = createContextRecallTool({ archive, getSessionId: () => 'sess-sup' });
    const recallRes = await recallTool.execute({ query: 'InMemoryLRU', kind: 'superseded' }, { agent: { session: { id: 'sess-sup' } } });
    assert.equal(recallRes.found, true);
    assert.equal(recallRes.hits.length, 1);
    assert.match(recallRes.hits[0].content, /InMemoryLRU/u);
    assert.equal(recallRes.hits[0].supersededBy, 'dec-cache-v2');

    // Exact entryId recall with pagination.
    const exactId = recallRes.hits[0].id;
    const page1 = await recallTool.execute({ entryId: exactId, offset: 0, limit: 6 }, { agent: { session: { id: 'sess-sup' } } });
    assert.equal(page1.found, true);
    assert.equal(page1.hits[0].hasMore, true);
  });
});

test('context_recall 的查询、分页和缺失条目都符合宿主 JSON 契约', async () => {
  await withTempDir('cg-recall-json-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));
    const saved = archive.archiveEntry('sess-recall', {
      kind: 'tool_output', title: '副业调研', content: '先核对收入和支出，再估算每月利润。',
    });
    const tool = createContextRecallTool({ archive, getSessionId: () => 'sess-recall' });
    for (const args of [{}, { query: '副业' }, { entryId: saved.id, limit: 4 }]) {
      const value = await tool.execute(args);
      assert.equal(value.found, true);
      assert.equal(Object.hasOwn(value.hits[0], 'supersededBy'), false);
      assert.deepEqual(value, JSON.parse(JSON.stringify(value)));
    }
    const missing = await tool.execute({ entryId: 'rec_missing' });
    assert.deepEqual(Object.keys(missing).sort(), ['found', 'hits', 'note']);
    assert.equal(missing.found, false);
    assert.match(missing.note, /rec_missing/u);
  });
});

test('context_recall 清理嵌套的非 JSON 元数据', async () => {
  const archive = { search: () => ({ found: true, hits: [{
    title: '副业调研', metadata: { missing: undefined, score: NaN, duration: Infinity, count: 3n, offset: -0 },
  }] }) };
  const value = await createContextRecallTool({ archive }).execute();
  assert.deepEqual(value, { found: true, hits: [{ title: '副业调研', metadata: { offset: 0 } }] });
});

test('4. 多子智能体上下游信息分发：仅注 AGENTS.md 与冻结契约，回执自动收口 <=400 字并归档原文', async () => {
  await withTempDir('cg-sub-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));
    await writeFile(join(dir, 'AGENTS.md'), '# 项目地图\n- 核心目录: src/\n- 测试命令: node --test\n', 'utf8');

    const upstream = prepareSubagentInput({
      workspaceRoot: dir,
      taskBrief: '只读核查 src/router.mjs 的熔断阈值逻辑。',
      frozenContracts: ['接口契约: evaluateRoute(ctx) 返回 { model, fallback }'],
      activeState: {
        blocks: {
          goals_constraints: [{ status: 'active', text: '硬约束: 禁止回落 codex-native' }],
          decisions_pitfalls: [{ status: 'superseded', text: '旧噪音: 已废止的旧路由方案' }],
        },
      },
    });

    assert.match(upstream.prompt, /\[项目全局地图 AGENTS\.md\]/u);
    assert.match(upstream.prompt, /evaluateRoute/u);
    assert.match(upstream.prompt, /禁止回落 codex-native/u);
    assert.doesNotMatch(upstream.prompt, /已废止的旧路由方案/u);
    assert.equal(upstream.strippedParentNoise, true);

    const longRawOutput = '已完成 src/router.mjs 与 tests/router.test.mjs 检查。\n' +
      '详细逐行分析：'.repeat(80) + '\n最终结论：所有 12 项用例全部通过 (all passed)。';
    const folded = foldSubagentResult({
      sessionId: 'sess-sub',
      subagentId: 'child-99',
      agentName: '执行组',
      rawOutput: longRawOutput,
      changedFiles: ['src/router.mjs', 'tests/router.test.mjs'],
      testStatus: '12/12 通过',
      archive,
    });

    assert.ok(Array.from(folded.receipt).length <= 400, `receipt chars ${folded.chars} > 400`);
    assert.match(folded.receipt, /改动文件:/u);
    assert.match(folded.receipt, /测试状态:/u);
    assert.match(folded.receipt, /落盘:/u);
    assert.match(folded.receipt, /核心结论:/u);
    assert.ok(folded.archiveId);
    assert.ok(folded.archivePath);

    const recalled = archive.search('sess-sub', { entryId: folded.archiveId });
    assert.equal(recalled.found, true);
    assert.equal(recalled.hits[0].content, longRawOutput);
  });
});

test('5. 状态文件暴露、人工 pin/drop/restore 与「上下文洞察」能力探测', async () => {
  await withTempDir('cg-state-', async dir => {
    const archive = new ColdArchive(join(dir, 'cold'));

    // Populate > 8 items to test soft cap + pin protection.
    const updates = [];
    for (let i = 1; i <= 10; i++) {
      updates.push({
        id: `step-${i}`,
        block: 'remaining_steps',
        text: `待办步骤 ${i}`,
      });
    }
    const initCycle = await runGovernanceCycle({
      sessionId: 'sess-state',
      workspaceRoot: dir,
      archive,
      explicitUpdates: updates,
    });

    // Soft cap 8 enforced automatically.
    const activeAfterInit = Object.values(initCycle.state.blocks).flat().filter(x => x.status === 'active');
    assert.ok(activeAfterInit.length <= 8);
    assert.ok(initCycle.state.foldedOrSuperseded.length >= 2);

    // Pin an item, drop another, and restore a folded item via API.
    const targetToPin = activeAfterInit[0].id;
    const targetToDrop = activeAfterInit[1].id;
    const foldedId = initCycle.state.foldedOrSuperseded[0].id;

    assert.equal(applyStateAction(dir, { action: 'pin', itemId: targetToPin, sessionId: 'sess-state', archive }).ok, true);
    assert.equal(applyStateAction(dir, { action: 'drop', itemId: targetToDrop, sessionId: 'sess-state', archive }).ok, true);
    assert.equal(applyStateAction(dir, { action: 'restore', itemId: foldedId, sessionId: 'sess-state', archive }).ok, true);

    // Simulate human manual edit in active-brief.md ([DROP] on targetToPin -> next turn picks it up!).
    const briefPath = join(dir, '.dsh-context', 'active-brief.md');
    let briefMd = await readFile(briefPath, 'utf8');
    briefMd = briefMd.replace(`[${targetToPin}] 待办步骤`, `[${targetToPin}] [DROP] 待办步骤`);
    await writeFile(briefPath, briefMd, 'utf8');

    const syncedNextTurn = syncStateFromDisk(null, dir, { archive, sessionId: 'sess-state' });
    assert.equal(syncedNextTurn.changed, true);
    assert.ok(syncedNextTurn.state.foldedOrSuperseded.some(x => x.id === targetToPin));

    // Probe Context Insight plugin capability against a self-hosted fixture (no host install required).
    const fakeDshHome = join(dir, 'fake-dsh-home');
    const fakePkgDir = join(fakeDshHome, 'profiles', 'desktop', 'node_modules', 'dsh-context');
    await mkdir(fakePkgDir, { recursive: true });
    await writeFile(join(fakePkgDir, 'package.json'), JSON.stringify({ name: 'dsh-context', version: '0.0.0-test' }), 'utf8');
    const insight = probeContextInsightCapability({ workspaceRoot: dir, dshHome: fakeDshHome });
    assert.equal(insight.installed, true);
    assert.equal(insight.version, '0.0.0-test');
    assert.equal(insight.supportsThirdPartyDataSource, false);
    assert.equal(insight.mode, 'state-files');
    assert.equal(insight.statePaths.activeBriefPath, join(dir, '.dsh-context', 'active-brief.md'));
    const notInstalled = probeContextInsightCapability({ workspaceRoot: dir, dshHome: join(dir, 'missing-dsh-home') });
    assert.equal(notInstalled.installed, false);
    assert.equal(notInstalled.version, null);
    const bridged = probeContextInsightCapability({ workspaceRoot: dir, ctx: { get: () => ({ register() {} }) } });
    assert.equal(bridged.supportsThirdPartyDataSource, true);
    assert.equal(bridged.mode, 'plugin-bridge');
  });
});

test('6. 策略热读与异常 fail-open 透传原上下文', async () => {
  await withTempDir('cg-policy-', async dir => {
    const policyFile = join(dir, 'context-policy.json');
    const customPolicy = {
      version: '1.0',
      enabled: true,
      fail_open: true,
      observation_masking: { enabled: true, keep_recent_rounds: 2, min_bytes: 500 },
      governance: { trigger_ratio_min: 0.65, trigger_ratio_max: 0.70, compact_bypass_models: ['fixture/compact-model'], allow_fallback_to_native_codex: false },
    };
    await writeFile(policyFile, JSON.stringify(customPolicy), 'utf8');
    clearPolicyCache(policyFile);

    const loaded1 = loadContextPolicy({ policyPath: policyFile });
    assert.equal(loaded1.policy.observation_masking.keep_recent_rounds, 2);

    // Hot-update policy to keep_recent_rounds = 4.
    customPolicy.observation_masking.keep_recent_rounds = 4;
    await writeFile(policyFile, JSON.stringify(customPolicy), 'utf8');
    const loaded2 = loadContextPolicy({ policyPath: policyFile, force: true });
    assert.equal(loaded2.policy.observation_masking.keep_recent_rounds, 4);

    // Corrupt policy JSON -> must fail-open with warning and NOT throw!
    const warnings = [];
    const logger = { warn: msg => warnings.push(msg) };
    await writeFile(policyFile, '{ broken json !!!', 'utf8');
    const loadedBroken = loadContextPolicy({ policyPath: policyFile, logger, force: true });
    assert.equal(loadedBroken.fromFallback, true);
    assert.ok(warnings.length >= 1);

    // Runtime exception inside hook / Cordis plugin -> fail-open passthrough original messages.
    const registeredTools = [];
    const handlers = new Map();
    const httpRoutes = new Map();
    const fakeCtx = {
      logger,
      tools: { register: t => registeredTools.push(t), get: () => true },
      systemPrompt: {
        getSectionOrder: () => 2000,
        getContextOrder: () => 125,
        section() {},
        context() {},
      },
      on(ev, fn) { handlers.set(ev, fn); },
      inject(keys, fn) {
        if (keys.includes('webServer')) {
          fn({ on() {}, webServer: { register: r => httpRoutes.set(r.path, r.handler) } });
        }
      },
      provide() {},
    };

    apply(fakeCtx, { policyPath: join(dir, 'nonexistent-policy.json'), archiveRoot: join(dir, 'cold') });
    assert.ok(registeredTools.some(t => t.name === 'context_recall'));
    assert.ok(httpRoutes.has('/dsh-context-governor/state'));
    assert.ok(httpRoutes.has('/dsh-context-governor/action'));

    // Force an internal error inside agent/pre-step (broken session object) -> must pass through original decision!
    const preStep = handlers.get('agent/pre-step');
    const originalDecision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'raw untouched' }] }] };
    const result = await preStep({
      agent: {
        session: {
          id: 'err-sess',
          get deriveMessages() { throw new Error('simulated session fault'); },
        },
      },
      messages: originalDecision.messages,
    }, async () => originalDecision);
    assert.equal(result, originalDecision);

    // Masking on broken messages array fails open cleanly.
    const badMessages = [{ role: 'tool', get content() { throw new Error('corrupt message'); } }];
    const maskedRes = maskSessionMessages(badMessages, { logger });
    assert.equal(maskedRes.messages, badMessages);
    assert.equal(maskedRes.foldedCount, 0);
  });
});

test('7. Cordis 钩子集成：subagent/dsh_delegate_role 回执自动收口及 HTTP 状态接口 pin/drop/restore', async () => {
  await withTempDir('cg-hook-', async dir => {
    const handlers = new Map();
    const httpRoutes = new Map();
    const fakeCtx = {
      logger: { warn() {} },
      workingDirectory: { current: () => dir },
      tools: { register: () => () => {}, get: () => true },
      systemPrompt: {
        getSectionOrder: () => 2000,
        getContextOrder: () => 125,
        section() {},
        context() {},
      },
      on(ev, fn) { handlers.set(ev, fn); },
      inject(keys, fn) {
        if (keys.includes('webServer')) {
          fn({ on() {}, webServer: { register: r => httpRoutes.set(r.path, r.handler) } });
        }
      },
      provide() {},
    };

    const api = apply(fakeCtx, { archiveRoot: join(dir, 'cold') });
    await runGovernanceCycle({
      sessionId: 'sess-http',
      workspaceRoot: dir,
      archive: new ColdArchive(join(dir, 'cold')),
      explicitUpdates: [{ id: 'goal-1', block: 'goals_constraints', text: '约束: 保持稳定' }],
    });

    // Test tools/post-execute on dsh_delegate_role preserves JSON envelope while folding long attempt output.
    const postExec = handlers.get('tools/post-execute');
    const longAttemptOutput = '详细子智能体报告正文。'.repeat(120);
    const delegatePayload = {
      card: 'execute',
      work: [{
        description: '模块实现',
        attempts: [{ childId: 'child-1', status: 'completed', workScope: ['src/a.mjs'], output: longAttemptOutput }],
      }],
    };
    const postDecision = await postExec(
      { name: 'dsh_delegate_role', callId: 'call-del-1', agent: { session: { id: 'sess-http' } } },
      { isError: false, content: [{ type: 'text', text: JSON.stringify(delegatePayload) }] },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: JSON.stringify(delegatePayload) }] }),
    );
    const foldedDelegate = JSON.parse(postDecision.content[0].text);
    assert.equal(foldedDelegate.card, 'execute');
    assert.ok(Array.from(foldedDelegate.work[0].attempts[0].output).length <= 400);
    assert.ok(foldedDelegate.work[0].attempts[0].archiveId);

    // Cold archive holds full output.
    const recalled = api.recall('sess-http', { entryId: foldedDelegate.work[0].attempts[0].archiveId });
    assert.equal(recalled.found, true);
    assert.equal(recalled.hits[0].content, longAttemptOutput);

    // Test HTTP GET /dsh-context-governor/state and POST /dsh-context-governor/action.
    let statusCode = 0;
    let body = null;
    const res = {
      writeHead(code) { statusCode = code; },
      end(str) { body = JSON.parse(str); },
    };
    await httpRoutes.get('/dsh-context-governor/state')({
      method: 'GET',
      url: '/dsh-context-governor/state?sessionId=sess-http',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost' },
    }, res);
    assert.equal(statusCode, 200);
    assert.equal(body.ok, true);
    assert.equal(body.state.blocks.goals_constraints[0].id, 'goal-1');

    await httpRoutes.get('/dsh-context-governor/action')({
      method: 'POST',
      url: '/dsh-context-governor/action',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: 'localhost' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ action: 'pin', itemId: 'goal-1', sessionId: 'sess-http' }), 'utf8');
      },
    }, res);
    assert.equal(statusCode, 200);
    assert.equal(body.ok, true);
    assert.equal(body.state.blocks.goals_constraints[0].pinned, true);
  });
});
