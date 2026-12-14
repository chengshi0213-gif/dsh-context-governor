import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeFileAtomic } from '../disk.mjs';
import { extractIncrementalUpdates, runGovernanceCycle } from '../governor.mjs';
import { apply, ColdArchive, createContextRecallTool, foldOlderReadOnlyToolOutputs, maskSessionMessages } from '../index.mjs';
import { loadContextPolicy, runFailOpenAsync, runFailOpenSync, validateContextPolicy } from '../policy.mjs';
import { applyStateAction, resolveStatePaths } from '../state.mjs';

function workspace(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'governor-wave12-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function mockFs(t, name, implementation) {
  const fn = t.mock.method(fs, name, implementation ?? fs[name]);
  syncBuiltinESMExports();
  t.after(() => {
    fn.mock.restore();
    syncBuiltinESMExports();
  });
  return fn;
}

function plugin(root, extra = {}, policyPath) {
  const hooks = {}, routes = {}, tools = {};
  const api = apply({
    workingDirectory: { current: () => root },
    on(name, hook) { hooks[name] = hook; },
    tools: { register(tool) { tools[tool.name] = tool; } },
    systemPrompt: { section() {}, context({ text }) { hooks.prompt = text; } },
    inject(_, register) {
      register({ webServer: { register({ path, handler }) { routes[path] = handler; } } });
    },
    ...extra,
  }, { archiveRoot: join(root, 'cold'), policyPath });
  return { api, hooks, routes, tools };
}

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const goal = state => state.blocks.goals_constraints.find(item => item.topicKey === 'current_goal');
const output = '请检查目录中的章节顺序，并保留插图和脚注。\n'.repeat(80);
const actionPair = (id, name, args, text = output) => [
  { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
  { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] },
];
const functionPair = (id, name, args, text = output) => [
  { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) },
  { type: 'function_call_output', call_id: id, output: text },
];

test('strict policy rethrows the original error in both guards and the actual request hook', async t => {
  const failure = new Error('invalid history');
  const fail = () => { throw failure; };
  const fallback = {};
  assert.equal(runFailOpenSync(fail, fallback), fallback);
  assert.equal(await runFailOpenAsync(fail, fallback), fallback);
  const policy = { fail_open: false };
  assert.throws(() => runFailOpenSync(fail, fallback, null, 'sync', policy), e => e === failure);
  await assert.rejects(runFailOpenAsync(fail, fallback, null, 'async', policy), e => e === failure);
  const root = workspace(t);
  const path = join(root, 'strict.json');
  fs.writeFileSync(path, JSON.stringify(policy));
  const { api } = plugin(root, {}, path);
  const bad = { sessionId: 'strict', messages: [{ role: 'user', get content() { return fail(); } }] };
  const rejected = api.prepareRequest(bad);
  const next = api.prepareRequest({ sessionId: 'strict', messages: [user('检查校订记录。')] });
  await assert.rejects(rejected, e => e === failure);
  await next;
  assert.equal(api.getState('strict').lastGovernedSeq, 1);
});

test('policy coalesces stat calls and honors forced and next-turn reloads', async t => {
  const policyPath = join(workspace(t), 'policy.json');
  fs.writeFileSync(policyPath, '{}');
  const stat = mockFs(t, 'statSync');
  const read = force => loadContextPolicy({ policyPath, force }).policy;
  const initial = read();
  for (let i = 0; i < 20; i++) assert.equal(read(), initial);
  assert.equal(stat.mock.calls.filter(c => c.arguments[0] === policyPath).length, 1);
  fs.writeFileSync(policyPath, '{"fail_open":false}');
  assert.equal(read(true).fail_open, false);
  await Promise.resolve();
  fs.writeFileSync(policyPath, '{"enabled":false}');
  assert.equal(read().enabled, false);
});

test('topic shift compares against the old goal, and continuation turns retain the replacement', async t => {
  const opts = { sessionId: 'topics', workspaceRoot: workspace(t) };
  const messages = [user('整理长篇小说章节的校对记录。'), ...actionPair('r', 'read_file', { path: '章节.md' })];
  const first = await runGovernanceCycle({ ...opts, messages });
  messages.push(user('分析支付服务在高并发环境下的延迟曲线。'));
  let cycle = await runGovernanceCycle({ ...opts, currentState: first.state, messages });
  assert.equal(cycle.triggerReason, 'topic_shift');
  const replacement = goal(cycle.state).text;
  assert.match(replacement, /支付服务/u);
  for (const cue of ['继续', '接着做。', '按刚才的方案', 'Continue!', 'go on']) {
    messages.push(user(cue));
    cycle = await runGovernanceCycle({ ...opts, messages, currentState: cycle.state });
    assert.equal(cycle.triggered, false);
    assert.equal(goal(cycle.state).text, replacement);
  }
});

test('generic use phrases stay out of decisions, explicit choices survive', () => {
  const decisions = text => extractIncrementalUpdates([user(text)]).filter(u => u.block === 'decisions_pitfalls');
  assert.equal(decisions('Can I use this file to reproduce the issue?').length, 0);
  assert.equal(decisions('Use the logs to explain the delay.').length, 0);
  assert.equal(decisions('We decided to use SQLite.').length, 1);
  assert.equal(decisions('确认方案后，决定采用本地缓存。').length, 1);
});

test('file evidence distinguishes reads, changes, successful checks and failed checks across deltas', () => {
  const args = { file_path: 'src/main.mjs' };
  for (const [tool, text, status] of [
    ['read_file', 'export function main() {}', 'read'],
    ['edit_file', '修改已保存。', 'modified'],
    ['verify_file', '检查通过。', 'verified'],
    ['verify_file', 'Error: missing export', 'failed'],
  ]) {
    const pair = actionPair('file', tool, args, text);
    const [update] = extractIncrementalUpdates(pair, 1);
    assert.equal(update.topicKey, args.file_path);
    assert.equal(update.meta.status, status);
    assert.equal(update.text.includes('[verified]'), status === 'verified');
  }
});

test('atomic writes retry transient locks and clean up after permanent or partial failure', t => {
  const root = workspace(t);
  const file = join(root, 'state.json');
  const rename = fs.renameSync;
  let attempts = 0;
  mockFs(t, 'renameSync', (...args) => {
    const code = ['EPERM', 'EBUSY'][attempts++];
    if (code) throw Object.assign(new Error(code), { code });
    return rename(...args);
  });
  writeFileAtomic(file, '原始记录');
  assert.equal(attempts, 3);
  const write = fs.writeFileSync;
  const failing = mockFs(t, 'writeFileSync', (path, ...args) => {
    write(path, ...args);
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
  assert.throws(() => writeFileAtomic(file, '临时记录'), /locked/);
  assert.ok(failing.mock.callCount() > 1 && failing.mock.callCount() <= 5);
  assert.deepEqual(fs.readdirSync(root), ['state.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), '原始记录');
});

test('failed actions report failure and a failed cycle retries its entire delta', async t => {
  const root = workspace(t);
  const opts = { workspaceRoot: root, sessionId: 'retry', messages: [user('梳理出库清单。')] };
  const { state } = await runGovernanceCycle(opts);
  const paths = resolveStatePaths(root);
  const beforeBrief = fs.readFileSync(paths.activeBriefPath, 'utf8');
  let blocked = paths.stateJsonPath;
  const rename = fs.renameSync;
  mockFs(t, 'renameSync', (src, dest) => {
    if (dest === blocked) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(src, dest);
  });
  const result = applyStateAction(root, { action: 'pin', sessionId: opts.sessionId, itemId: goal(state).id });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'persist-failed');
  const saved = () => JSON.parse(fs.readFileSync(paths.stateJsonPath, 'utf8'));
  assert.equal(goal(saved()).pinned, false);
  assert.equal(fs.readFileSync(paths.activeBriefPath, 'utf8'), beforeBrief);
  opts.messages.push(user('必须保留入库时间。'));
  blocked = paths.activeBriefPath;
  const failed = await runGovernanceCycle({ ...opts, currentState: state });
  assert.equal(failed.reason, 'fail-open');
  assert.equal(state.lastGovernedSeq, 1);
  assert.equal(saved().lastGovernedSeq, 1);
  assert.equal(fs.readdirSync(paths.dir).some(name => name.includes('.tmp-')), false);
  blocked = null;
  const retry = await runGovernanceCycle({ ...opts, currentState: state });
  assert.equal(retry.state.lastGovernedSeq, 2);
  assert.ok(saved().blocks.goals_constraints.some(item => item.text.includes('入库时间')));
});

test('strict compaction exception leaves the previous state unpublished and retryable', async t => {
  const opts = { workspaceRoot: workspace(t), sessionId: 'abort', messages: [user('编写导出模块。')] };
  const { state } = await runGovernanceCycle(opts);
  const before = structuredClone(state);
  opts.messages.push(user('实现文档下载功能。'));
  await assert.rejects(runGovernanceCycle({
    ...opts, syncedState: state, activeTokens: 120000,
    policy: validateContextPolicy({ fail_open: false, governance: { compact_bypass_models: ['fixture'] } }),
    llmCompact: async () => { throw new Error('interrupted'); },
  }), /interrupted/);
  assert.deepEqual(state, before);
  assert.match(goal((await runGovernanceCycle({ ...opts, syncedState: state })).state).text, /下载/u);
});

test('one session serializes requests, actions and receipts while another can finish independently', async t => {
  const root = workspace(t);
  const path = join(root, 'policy.json');
  fs.writeFileSync(path, JSON.stringify({ governance: { compact_bypass_models: ['fixture'] } }));
  let resume, notify;
  const paused = new Promise(resolve => { notify = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const { api, hooks } = plugin(root, { llm: {
    async *stream() {
      notify();
      await gate;
      yield { type: 'text-delta', text: '{"updates":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  } }, path);
  const messages = [user('核对订单的付款时间。')];
  await api.prepareRequest({ sessionId: 'a', messages });
  const itemId = goal(api.getState('a')).id;
  const more = [...messages, user('必须保留收据编号。')];
  const first = api.prepareRequest({ sessionId: 'a', messages: more, contextWindow: 2 });
  await paused;
  const pin = api.action({ sessionId: 'a', action: 'pin', itemId });
  const receipt = hooks['subagent/end']({ parentSessionId: 'a', childId: 'job', output });
  const second = api.prepareRequest({ sessionId: 'a', messages: [...more, user('继续')], contextWindow: 128000 });
  assert.equal(api.getState('a').lastGovernedSeq, 1);
  await api.prepareRequest({ sessionId: 'b', messages: [user('统计图书馆藏书。')] });
  assert.match(goal(api.getState('b')).text, /图书馆/u);
  resume();
  await Promise.all([first, second, receipt]);
  assert.equal((await pin).ok, true);
  const state = api.getState('a');
  assert.equal(state.lastGovernedSeq, 3);
  assert.equal(state.stats.compactionCount, 1);
  assert.equal(goal(state).pinned, true);
  assert.equal(state.subagentReceipts.length, 1);
  assert.ok(state.blocks.goals_constraints.some(item => item.text.includes('收据编号')));
  assert.equal(api.action({ sessionId: 'a', action: 'pin', itemId }).ok, true);
  const fresh = plugin(root).api;
  assert.equal(goal(fresh.getState('b')).pinned, false);
  assert.equal(goal(fresh.getState('a')).pinned, true);
  assert.equal(fresh.getState('b').subagentReceipts.length, 0);
});

test('workspace cache follows agent cwd changes, explicit sessions isolate state, HTTP and recall', async t => {
  const root = workspace(t);
  const first = fs.mkdtempSync(join(root, 'first-'));
  const second = fs.mkdtempSync(join(root, 'second-'));
  const { api, hooks, routes, tools } = plugin(root);
  const agent = { session: { id: 'one', header: { cwd: first } } };
  const exists = mockFs(t, 'existsSync');
  const enter = () => hooks['agent/pre-step']({ agent }, async () => ({}));
  await enter();
  await enter();
  const messages = [user('检查新项目的说明文档。')];
  await api.prepareRequest({ sessionId: 'one', messages });
  assert.equal(exists.mock.calls.filter(c => c.arguments[0] === first).length, 1);
  assert.ok(fs.existsSync(resolveStatePaths(first).stateJsonPath));
  await hooks['subagent/end']({ childId: 'child', parentSessionId: 'one', output });
  await api.prepareRequest({ sessionId: 'two', messages: [user('核对演示文稿页数。')] });
  assert.match(hooks.prompt({ agent, sessionId: 'two' }), /演示文稿/u);
  assert.equal(hooks.prompt({ agent, sessionId: 'unknown' }), '');
  const tool = tools.context_recall;
  const hit = await tool.execute({}, { sessionId: 'one' });
  assert.equal(hit.found, true);
  assert.equal((await tool.execute({}, { sessionId: 'two', agent })).found, false);
  assert.equal((await tool.execute({}, { sessionId: 'unknown' })).found, false);
  assert.equal(api.getState('unknown').blocks.goals_constraints.length, 0);
  assert.equal(api.getState().sessionId, 'two');
  const itemId = goal(api.getState('one')).id;
  const route = '/dsh-context-governor/action';
  let response;
  await routes[route]({
    method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ sessionId: 'one', action: 'pin', itemId })); },
  }, { writeHead(code) { assert.equal(code, 200); }, end(text) { response = JSON.parse(text); } });
  assert.equal(goal(response.state).pinned, true);
  assert.equal(goal(api.getState('two')).pinned, false);
  agent.session.header.cwd = second;
  await enter();
  assert.equal(api.getState('one').lastGovernedSeq, 0);
  assert.equal(hooks.prompt({ agent }), '');
});

test('both subagent hook orders share one fold per parent, including call-only results and delegate attempts', async t => {
  const { api, hooks } = plugin(workspace(t));
  const spy = t.mock.method(ColdArchive.prototype, 'archiveEntry');
  const end = (parentSessionId, childId, callId) =>
    hooks['subagent/end']({ parentSessionId, childId, callId, output, label: '校对组' });
  const post = (parentSessionId, childId, callId, raw = output, name = 'subagent') =>
    hooks['tools/post-execute']({ name, parentSessionId, childId, callId }, {},
      async () => ({ kind: 'accept', content: [{ type: 'text', text: raw }] }));
  await end('p', 'a', 'call-a');
  const first = await post('p', 'a', 'call-a');
  await end('p', 'a', 'call-a');
  assert.equal(api.getState('p').subagentReceipts.length, 1);
  assert.equal(api.getState('p').subagentReceipts[0].receipt, first.content[0].text);
  await post('p', undefined, 'call-b');
  await end('p', 'b', 'call-b');
  await end('q', 'a', 'call-a');
  const raw = JSON.stringify({ work: [{ attempts: [{ childId: 'c', output }, { childId: 'd', output }] }] });
  const result = await post('p', undefined, 'batch', raw, 'dsh_delegate_role');
  const [c, d] = JSON.parse(result.content[0].text).work[0].attempts;
  assert.notEqual(c.archiveId, d.archiveId);
  await end('p', 'c');
  await end('p', 'd');
  assert.equal(spy.mock.callCount(), 5);
  assert.equal(api.getState('p').subagentReceipts.length, 4);
  assert.equal(api.getState('q').subagentReceipts.length, 1);
  assert.ok(api.recall('q', { entryId: api.getState('q').subagentReceipts[0].archiveId }).found);
});

test('legacy JSON and append-only JSONL survive restart, lineage, duplicate appends and a torn row', t => {
  const root = workspace(t);
  const archive = new ColdArchive(root);
  const path = archive.sessionFile('s');
  const log = archive.sessionLogFile('s');
  const legacy = JSON.stringify({ version: 1, sessionId: 's', entries: [{ id: 'old', content: '旧版原始稿件。' }] });
  fs.mkdirSync(join(path, '..'), { recursive: true });
  fs.writeFileSync(path, legacy);
  archive.archiveEntry('s', { id: 'one', content: '增补第一段。\n换行。' });
  const prefix = fs.readFileSync(log, 'utf8');
  assert.match(log, /\.jsonl$/u);
  archive.archiveEntry('s', { id: 'two', content: '增补第二段。' });
  archive.archiveEntry('s', { id: 'two', content: '重复提交。' });
  const rows = fs.readFileSync(log, 'utf8');
  assert.ok(rows.startsWith(prefix));
  assert.deepEqual(rows.trim().split('\n').map(line => JSON.parse(line).id), ['one', 'two']);
  assert.equal(fs.readFileSync(path, 'utf8'), legacy);
  fs.appendFileSync(log, '{"id":"interrupted"');
  archive.archiveEntry('s', { id: 'three', content: '恢复后的稿件。' });
  archive.recordLineage('fork', 's');
  const fresh = new ColdArchive(root);
  assert.deepEqual(fresh.listEntries('fork').map(e => e.id), ['old', 'one', 'two', 'three']);
  assert.equal(fresh.getEntry('fork', 'two').content, '增补第二段。');
  assert.equal(JSON.parse(fs.readFileSync(fresh.sessionFile('s'), 'utf8')).entries.length, 4);
  fresh.archiveEntry('s', { id: 'four', content: '补充索引。' });
  assert.equal(new ColdArchive(root).countEntries('fork'), 5);
});

test('LRU recency is refreshed on reads and evicted sessions reload on demand', t => {
  const archive = new ColdArchive(workspace(t), undefined, { maxSessions: 2 });
  const add = id => archive.archiveEntry(id, { id, content: '保存校对进度。' });
  add('a');
  add('b');
  assert.ok(archive.getEntry('a', 'a'));
  add('c');
  const read = mockFs(t, 'readFileSync');
  assert.equal(archive.countEntries('a'), 1);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(archive.countEntries('b'), 1);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [archive.sessionLogFile('b')]);
});

test('Chinese words, exact paths, identifiers and error codes outrank partial hits with mild recency weighting', t => {
  const archive = new ColdArchive(workspace(t));
  const recent = Date.now();
  const add = (content, id, createdAt = recent) =>
    archive.archiveEntry('rank', { id, content, createdAt, summary: '', title: '' });
  const search = query => archive.search('rank', { query }).hits;
  for (const [term, partial] of [
    ['数据库', '这批数据明天入库。'],
    ['src/cache/key.ts', 'src/key.ts cache'],
    ['Session', 'resolveSessionKey'],
    ['HTTP 504', 'HTTP 502'],
  ]) {
    add(term, term, 1);
    add(partial, partial);
    const ranked = search(term);
    assert.equal(ranked[0].id, term);
    assert.ok(ranked.some(hit => hit.id === partial), term);
  }
  add('文稿编校', 'earlier', 1);
  add('文稿编校', 'later');
  const [later, earlier] = search('文稿编校');
  assert.equal(later.id, 'later');
  assert.ok(later.score > earlier.score && later.score < 1.2 * earlier.score);
});

test('deep Unicode keyword windows honor explicit offsets and the shared tool response budget', async t => {
  const root = workspace(t);
  const archive = new ColdArchive(root);
  const body = '📄检查中。\n'.repeat(900) + 'ERR_CACHE_MISS 缓存未命中。' + output;
  for (let i = 0; i < 3; i++) archive.archiveEntry('doc', { id: String(i), content: body });
  const query = 'ERR_CACHE_MISS';
  const hit = archive.search('doc', { query, limit: 80 }).hits[0];
  assert.ok(hit.offset > 4000);
  assert.match(hit.content, /ERR_CACHE_MISS/u);
  assert.equal(hit.content, Array.from(body).slice(hit.offset, hit.offset + 80).join(''));
  assert.equal(archive.search('doc', { query, limit: 1, offset: 0 }).hits[0].content, '📄');
  const policyPath = join(root, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ cold_archive: { max_recall_chars: 300 } }));
  const tool = createContextRecallTool({ archive, policyPath, getSessionId: () => 'doc' });
  const value = await tool.execute({ query });
  assert.equal(value.hits.length, 3);
  assert.ok(value.hits.every(h => h.content.includes(query) && h.hasMore));
  assert.ok(value.hits.reduce((sum, h) => sum + Array.from(h.content).length, 0) <= 300);
  assert.ok(Array.from(tool.output.render({}, value)[0].text).length <= 300);
});

test('a successful edit invalidates only the previous read of the matching file in either representation', () => {
  for (const session of [true, false]) {
    const pair = session ? actionPair : functionPair;
    // Keep all rounds so only invalidation, not the ordinary age boundary, can fold a read.
    const fold = rows => (session ? maskSessionMessages : foldOlderReadOnlyToolOutputs)(rows, { keepRecentRounds: 8 });
    const path = 'E:\\书稿\\章节.md';
    const rows = [
      user('校对书稿。'),
      ...pair('original', 'read_file', { path }),
      ...pair('other', 'read_file', { path: 'E:\\附录\\章节.md' }),
      ...pair('change', 'edit_file', { file_path: 'e:/书稿/章节.md' }, '段落已经更新。'),
      ...pair('current', 'read_file', { path }),
    ];
    const before = structuredClone(rows);
    const result = fold(rows);
    assert.deepEqual(result.maskedItems.map(item => item.callId), ['original']);
    assert.deepEqual(rows, before);
    rows[6].isError = true;
    assert.equal(fold(rows).foldedCount, 0);
    assert.equal(fold(rows.slice(0, 6)).foldedCount, 0);
    assert.equal(fold([...rows, ...pair('write', 'write_file', { path }, '保存成功。')]).foldedCount, 2);
  }
});

test('phase-aware folding protects debug evidence and verification logs without suppressing ordinary reads', () => {
  const history = [
    user('查看上次运行的日志。'),
    ...actionPair('exception', 'read_file', { path: 'build.log' }, 'TypeError: invalid export\n' + output),
    ...actionPair('tests', 'pwsh', { command: 'node --test tests/core.test.mjs' }, '32 tests passed\n' + output),
    ...actionPair('doc', 'read_file', { path: '设计.md' }),
  ];
  const masked = text => maskSessionMessages([...history, user(text)], {
    keepRecentRounds: 1, preserveErrors: false,
  }).maskedItems.map(item => item.callId);
  assert.deepEqual(masked('排查导出模块崩溃的原因。'), ['tests', 'doc']);
  assert.deepEqual(masked('运行测试并验证导出功能。'), ['exception', 'doc']);
  assert.deepEqual(masked('查看设计说明。'), ['exception', 'tests', 'doc']);
});

test('tool-set cache respects policy replacement and in-place edits', () => {
  const policy = validateContextPolicy({ observation_masking: { foldable_tools: ['preview_chapter'] } });
  const history = [
    ...functionPair('preview', 'preview_chapter', { path: '初稿.md' }),
    ...functionPair('log', 'trace_log', { command: 'git status' }),
    ...functionPair('save', 'write_file', { path: '定稿.md' }),
  ];
  const ids = () => foldOlderReadOnlyToolOutputs(history, { policy, keepRecentRounds: 0 }).maskedItems.map(i => i.callId);
  assert.deepEqual(ids(), ['preview']);
  assert.deepEqual(ids(), ['preview']);
  policy.observation_masking.foldable_tools[0] = 'write_file';
  policy.observation_masking.shell_log_tools = ['trace_log'];
  assert.deepEqual(ids(), ['log']);
  policy.observation_masking.shell_log_tools.length = 0;
  assert.deepEqual(ids(), []);
});

test('request projection archives stale snapshots for recovery without mutating the original transcript', async t => {
  const { api } = plugin(workspace(t));
  const path = 'docs/目录.md';
  const messages = [
    user('更新目录。'), ...actionPair('read', 'read_file', { path }),
    ...actionPair('write', 'write_file', { path }, '写入成功。'),
  ];
  const request = { sessionId: 'projection', messages };
  const projected = await api.prepareRequest(request);
  const id = /recall=(rec_\w+)/u.exec(projected.messages[2].content[0].text)?.[1];
  assert.ok(id);
  assert.equal(api.recall('projection', { entryId: id }).hits[0].content, output);
  assert.equal(api.recall('other', { entryId: id }).found, false);
  assert.equal(messages[2].content[0].text, output);
  assert.equal(api.getState('projection').stats.taskPhase, 'implement');
});

test('archive write failure leaves neither a phantom hit nor a folded message', async t => {
  const root = workspace(t);
  const archive = new ColdArchive(join(root, 'cold'));
  const { api } = plugin(root);
  const append = fs.appendFileSync;
  let blocked = true;
  mockFs(t, 'appendFileSync', (...args) => {
    if (blocked) throw Object.assign(new Error('quota exceeded'), { code: 'ENOSPC' });
    return append(...args);
  });
  assert.equal(archive.archiveEntry('failed', { id: 'not-written', content: '尚未落盘。' }), null);
  assert.equal(archive.getEntry('failed', 'not-written'), null);
  const path = '目录.md';
  const messages = [user('更新目录。'), ...actionPair('r', 'read_file', { path }),
    ...actionPair('w', 'edit_file', { path }, '写入成功。')];
  const request = { sessionId: 'retry', messages };
  assert.equal((await api.prepareRequest(request)).messages[2], messages[2]);
  blocked = false;
  assert.match((await api.prepareRequest(request)).messages[2].content[0].text, /recall=rec_/u);
  assert.equal(archive.countEntries('retry'), 1);
});

test('multi-word Chinese query prioritizes a deep phrase over earlier partial matches', t => {
  const archive = new ColdArchive(workspace(t));
  const content = '会话同步完成。\n'.repeat(600) + '会话缓存失效，需要重新登录。' + output;
  archive.archiveEntry('s', { content });
  const [hit] = archive.search('s', { query: '会话缓存失效', limit: 18 }).hits;
  assert.match(hit.content, /会话缓存失效/u);
  assert.ok(hit.offset > 4000);
});
