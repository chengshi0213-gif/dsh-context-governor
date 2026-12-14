import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, ColdArchive, createContextRecallTool, foldOlderReadOnlyToolOutputs, maskSessionMessages } from '../index.mjs';
import { applyStructuredUpdates, extractIncrementalUpdates, runGovernanceCycle } from '../governor.mjs';
import { validateContextPolicy } from '../policy.mjs';
import { createEmptyState, dropItem, listActiveItems, pinItem, restoreItem, syncStateFromDisk } from '../state.mjs';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'governor-pilot-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const article = '书稿已完成第一次校对，插图、脚注和目录还需要再次核对。\n'.repeat(70);
const pair = (id, name, args, text = article, flags = {}) => [
  { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
  { role: 'tool', toolCallId: id, content: [{ type: 'text', text }], ...flags },
];
const shell = (id, command, output, flags = {}) => [
  { type: 'function_call', call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd: command }) },
  { type: 'function_call_output', call_id: id, output, ...flags },
];
const freeze = rounds => validateContextPolicy({ observation_masking: { freeze_generation_rounds: rounds } });
const ledger = (max = 3) => validateContextPolicy({
  governance: { negative_experience_ledger: true, negative_experience_max_items: max },
});
const failures = state => state.blocks.decisions_pitfalls.filter(item => item.meta?.negativeExperience);
const interval = item => [item.validFrom, item.validUntil];
const decision = (id, text) => ({ id, text, block: 'decisions_pitfalls', topicKey: 'storage' });

test('pilot switches are opt-in and invalid policy values are rejected', () => {
  const policy = validateContextPolicy({});
  assert.equal(policy.observation_masking.freeze_generation_rounds, 0);
  assert.equal(policy.governance.negative_experience_ledger, false);
  assert.equal(policy.governance.negative_experience_max_items, 3);
  for (const value of [-1, 1.5, '6', null]) assert.throws(() => freeze(value), /freeze_generation_rounds/);
  for (const value of [0, -1, 2.5, '3']) assert.throws(() => ledger(value), /negative_experience_max_items/);
  assert.throws(() => validateContextPolicy({ governance: { negative_experience_ledger: 'false' } }), /negative_experience_ledger/);
  assert.deepEqual(extractIncrementalUpdates(shell('a', 'npm install', 'Error: unavailable', { exitCode: 1 })), []);
});

test('18 turns produce 2 prefix rewrites with generations of 6 versus 15 rolling rewrites', async t => {
  const root = workspace(t);
  const policyPath = join(root, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(freeze(6)));
  const api = apply({
    workingDirectory: { current: () => root }, tools: { register() {} }, systemPrompt: { section() {} }, on() {},
  }, { archiveRoot: join(root, 'cold'), policyPath });
  let rolling = [], frozen = [], rollingChanges = 0, frozenChanges = 0;
  const messages = [];
  for (let n = 1; n <= 18; n++) {
    messages.push(user('查看书稿。'), ...pair('r' + n, 'read_file', { path: '正文.md' }, article + n));
    const next = (await api.prepareRequest({
      sessionId: 'book', appendOnlyHistory: true, messages: [...messages],
    })).messages;
    const legacy = maskSessionMessages(messages, { policy: freeze(0) }).messages;
    const changed = (prev, current) => JSON.stringify(prev) !== JSON.stringify(current.slice(0, prev.length));
    if (changed(rolling, legacy)) rollingChanges++;
    if (changed(frozen, next)) frozenChanges++;
    const ids = next.filter(m => m.role === 'tool' && m.content[0].text.startsWith('[Folded ')).map(m => m.toolCallId);
    const expected = n < 9 ? 0 : n < 15 ? 6 : 12;
    assert.deepEqual(ids, Array.from({ length: expected }, (_, i) => 'r' + (i + 1)));
    rolling = legacy;
    frozen = next;
  }
  assert.deepEqual([frozenChanges, rollingChanges], [2, 15]);
  assert.equal(messages[2].content[0].text, article + 1);
  assert.equal(api.recall('book', { kind: 'tool_output', maxHits: 30 }).hits.length, 12);
});

test('generation boundaries group tools per user and defer edit invalidation and live phase changes', () => {
  const options = { policy: freeze(3), keepRecentRounds: 1 };
  const rows = [
    user('核对章节。'), ...pair('a', 'read_file', { path: '章节.md' }),
    ...pair('b', 'read_file', { path: '构建.log' }, 'TypeError: missing export\n' + article),
    user('修订章节。'), ...pair('w', 'edit_file', { path: '章节.md' }, '保存完成。'),
    user('查看目录。'), ...pair('c', 'read_file', { path: '目录.md' }),
  ];
  assert.equal(maskSessionMessages(rows, options).foldedCount, 0);
  assert.equal(maskSessionMessages(rows, { keepRecentRounds: 5, policy: freeze(0) }).foldedCount, 1);
  rows.push(user('继续查看。'), ...pair('d', 'read_file', { path: '封面.md' }));
  const first = maskSessionMessages(rows, options);
  assert.deepEqual(first.maskedItems.map(item => item.callId), ['a', 'b', 'c']);
  const more = [...rows, user('排查崩溃原因。'), ...pair('edit', 'edit_file', { path: '封面.md' }, '已修改。')];
  assert.deepEqual(maskSessionMessages(more, options).messages.slice(0, rows.length), first.messages);
});

test('function streams without user markers step by completed tool results', () => {
  const rows = [];
  for (let i = 1; i <= 10; i++) {
    rows.push(...shell('s' + i, 'git status', article + i));
    const result = foldOlderReadOnlyToolOutputs(rows, { policy: freeze(4), keepRecentRounds: 2 });
    assert.equal(result.foldedCount, i < 6 ? 0 : i < 10 ? 4 : 8);
    assert.equal(result.input.at(-1), rows.at(-1));
  }
});

test('ledger filters no-match and clean logs, but records real search errors and diagnostic-only failures', () => {
  const policy = ledger();
  const messages = [
    ...shell('g', 'grep archive notes.md', '', { exitCode: 1, isError: true }),
    ...shell('r', 'rg "替代" docs', 'Process exited with code 1'),
    ...pair('find', 'grep', { pattern: '存档' }, 'No matches found', { exit_code: 1 }),
    ...shell('t', 'npm test', '28 passed, 0 failed, no errors'),
    ...shell('clean', 'npm test', '0 tests failed\nErrors: 0\nAll passed'),
    ...pair('example', 'read_file', { path: 'docs.md' }, 'Error: command returned exit code 1', { isError: false }),
    ...pair('src', 'read_file', { path: 'src/main.js' }, 'throw new Error("missing")'),
    ...shell('e', 'rg archive docs', 'rg: docs: Permission denied', { exit_code: 2 }),
    ...pair('bad', 'read_file', { path: '目录.md' }, '无法打开目录。', { isError: true }),
    ...shell('b', 'npm run build', 'Starting compilation\nsrc/main.ts:3: error TS2304: Cannot find name config\n'),
    ...shell('x', 'python report.py', '', { exitCode: 7 }),
  ];
  const updates = extractIncrementalUpdates(messages, 0, { policy }).filter(u => u.meta?.negativeExperience);
  assert.equal(updates.length, 4);
  for (const [i, expected] of [/Permission denied/, /无法打开目录/, /TS2304/, /exit code 7/].entries()) {
    const item = updates[i];
    assert.equal(item.block, 'decisions_pitfalls');
    assert.match(item.text, /^\[FAILED\] .+ -> .+$/u);
    assert.match(item.text, expected);
    assert.equal(item.meta.resolved, false);
    assert.ok(item.meta.fingerprint);
  }
});

test('ledger deduplicates across deltas, caps oldest failures and resolves only a successful retry', async t => {
  const workspaceRoot = workspace(t);
  const archive = new ColdArchive(join(workspaceRoot, 'cold'));
  const messages = [];
  const run = async (...delta) => {
    messages.push(...delta);
    const result = await runGovernanceCycle({ workspaceRoot, sessionId: 'checks', messages, policy: ledger(2), archive });
    assert.equal(result.skipped, false);
    return result.state;
  };
  const failed = (id, file) => shell(id, 'node --test ' + file, 'AssertionError: missing title', { exitCode: 1 });
  const first = await run(user('决定采用本地缓存。'), ...failed('a1', 'a.js'));
  const second = await run(...failed('a2', 'a.js'), ...failed('b', 'b.js'));
  assert.equal(failures(second).length, 2);
  assert.equal(failures(first)[0].validFrom, failures(second)[0].validFrom);
  const third = await run(...failed('c', 'c.js'));
  assert.deepEqual(failures(third).map(i => i.text.split(' -> ')[0].slice(-4)), ['b.js', 'c.js']);
  assert.equal(third.blocks.decisions_pitfalls.length, 3);
  assert.equal(third.foldedOrSuperseded[0].validUntil, third.revision);
  const retry = pair('ok', 'pwsh', { command: 'node --test b.js' }, 'All tests passed', { exitCode: 0 });
  await run(retry[0]);
  const last = await run(retry[1]);
  assert.equal(failures(last).length, 1);
  assert.match(failures(last)[0].text, /c\.js/);
  const resolved = last.foldedOrSuperseded.find(item => item.meta?.resolved);
  assert.deepEqual(interval(resolved), [second.revision, last.revision]);
  assert.equal(archive.search('checks', { entryId: resolved.archiveId, asOf: last.revision }).found, false);
});

test('the global soft cap retains the latest three failures alongside pinned commands', () => {
  const state = createEmptyState();
  const policy = ledger();
  const messages = Array.from({ length: 10 }, (_, i) =>
    shell('run-' + i, 'node --test suite-' + i + '.js', 'AssertionError: missing title', { exitCode: 1 })).flat();
  applyStructuredUpdates(state, [
    { block: 'verification_commands', id: 'required', text: 'npm run lint', pinned: true },
    ...extractIncrementalUpdates(messages, 0, { policy }),
  ], { policy });
  assert.equal(listActiveItems(state).length, 8);
  assert.equal(state.blocks.verification_commands[0].id, 'required');
  assert.deepEqual(failures(state).map(item => /suite-(\d+)/u.exec(item.text)[1]), ['7', '8', '9']);
});

test('same-cycle retry order matters and secrets stay out of brief, state and ledger archive', async t => {
  const workspaceRoot = workspace(t);
  const archive = new ColdArchive(join(workspaceRoot, 'cold'));
  const sample = 'synthetic' + 'FixtureValue';
  const cmd = 'npm test -- --token=' + sample;
  const fail = id => shell(id, cmd, 'Error: Authorization: Bearer ' + sample + ' password=' + sample, { exitCode: 1 });
  const messages = [...fail('first'), ...shell('ok', cmd, 'all passed', { exitCode: 0 }), ...fail('again')];
  const result = await runGovernanceCycle({ sessionId: 'retry', workspaceRoot, messages, archive, policy: ledger() });
  assert.equal(failures(result.state).length, 1);
  assert.match(result.promptSection, /\[FAILED\].*\[redacted\]/);
  for (const text of [result.promptSection, JSON.stringify(archive.listEntries('retry')),
    ...['state.json', 'active-brief.md'].map(file => readFileSync(join(workspaceRoot, '.dsh-context', file), 'utf8'))]) {
    assert.ok(!text.includes(sample), 'sensitive argument or diagnostic escaped redaction');
  }
  assert.equal(new Set([...listActiveItems(result.state), ...result.state.foldedOrSuperseded].map(i => i.id)).size,
    listActiveItems(result.state).length + result.state.foldedOrSuperseded.length);
});

test('MVCC closes the previous decision at the exact revision of its replacement and reopens on restore', async t => {
  const dir = workspace(t);
  const archive = new ColdArchive(dir);
  const state = createEmptyState('s');
  applyStructuredUpdates(state, [decision('old', '采用 SQLite 存储。')], { archive });
  const old = state.blocks.decisions_pitfalls[0];
  assert.deepEqual(interval(old), [1, null]);
  applyStructuredUpdates(state, [decision('next', '改用 Redis 存储。')], { archive });
  const next = state.blocks.decisions_pitfalls[0];
  assert.equal(state.revision, 2);
  assert.deepEqual(interval(old), [1, 2]);
  assert.deepEqual(interval(next), [2, null]);
  assert.equal(old.supersededBy, next.id);
  const firstDrop = dropItem(state, next.id, { archive });
  assert.deepEqual(interval(next), [2, 3]);
  assert.equal(dropItem(state, next.id, { archive }).ok, true);
  assert.equal(state.revision, 3);
  assert.equal(restoreItem(state, next.id).ok, true);
  assert.deepEqual(interval(next), [4, null]);
  assert.equal(restoreItem(state, next.id).alreadyActive, true);
  const secondDrop = dropItem(state, next.id, { archive });
  assert.deepEqual(interval(next), [4, 5]);
  assert.notEqual(secondDrop.archiveId, firstDrop.archiveId);
  assert.equal(pinItem(state, 'old').ok, true);
  assert.deepEqual(interval(old), [6, null]);
  assert.equal(old.supersededBy, undefined);

  const fresh = new ColdArchive(dir);
  const versions = fresh.listEntries('s');
  assert.deepEqual(versions.map(interval), [[1, 2], [2, 3], [4, 5]]);
  const tool = createContextRecallTool({ archive: fresh, getSessionId: () => 's' });
  assert.equal(tool.parameters.properties.asOf.type, 'integer');
  for (const [asOf, expected] of [[], [old.archiveId], [firstDrop.archiveId], [], [secondDrop.archiveId], []].entries()) {
    const ids = result => result.hits.map(hit => hit.id);
    assert.deepEqual(ids(fresh.search('s', { asOf })), expected);
    assert.deepEqual(ids(fresh.search('s', { query: '存储', asOf })), expected);
    assert.deepEqual(ids(await tool.execute({ query: '存储', asOf })), expected);
    assert.deepEqual(ids(await tool.execute({ entryId: 'next', asOf })), asOf === 1 ? [] : expected);
  }
  assert.equal(fresh.search('s', { entryId: firstDrop.archiveId, asOf: 4 }).found, false);
  assert.equal(fresh.search('s', { entryId: 'next' }).hits[0].id, firstDrop.archiveId);
  assert.deepEqual(fresh.search('s', { asOf: null }), fresh.search('s'));
  assert.equal((await tool.execute({})).hits.length, 3);
});

test('asOf handles open intervals, lineage and pagination without changing reads of unversioned history', async t => {
  const archive = new ColdArchive(workspace(t));
  archive.recordLineage('child', 'base');
  archive.archiveEntry('base', { id: 'legacy', content: '旧日志没有修订号。' });
  archive.archiveEntry('base', { id: 'open', kind: 'dropped', content: '改用本地索引。', validFrom: 0, validUntil: null });
  archive.archiveEntry('child', { id: 'closed', kind: 'superseded', content: '启用分词索引。', validFrom: 2, validUntil: 3 });
  const search = opts => archive.search('child', opts);
  assert.equal(search({}).hits.length, 3);
  assert.deepEqual(search({ asOf: 0 }).hits.map(interval), [[0, null]]);
  assert.equal(search({ query: '索引', asOf: 2 }).hits.length, 2);
  assert.equal(search({ asOf: 3, kind: 'superseded' }).found, false);
  assert.equal(search({ entryId: 'open', asOf: 30, offset: 2, limit: 2 }).hits[0].content, '本地');
  const tool = createContextRecallTool({ archive, getSessionId: () => 'child' });
  for (const asOf of [-1, 1.25, '2']) {
    assert.equal(search({ asOf }).found, false);
    assert.equal((await tool.execute({ asOf })).found, false);
  }
});

test('in-place updates archive the previous text and archive-only restore starts a new interval', t => {
  const archive = new ColdArchive(workspace(t));
  const state = createEmptyState('s');
  const update = text => applyStructuredUpdates(state, [{ block: 'remaining_steps', id: 'check', text }], { archive });
  update('先核对章节编号。');
  update('然后检查插图顺序。');
  assert.deepEqual(interval(state.blocks.remaining_steps[0]), [2, null]);
  const dropped = dropItem(state, 'check', { archive });
  assert.equal(archive.search('s', { entryId: 'check', asOf: 1 }).hits[0].content, '先核对章节编号。');
  assert.equal(archive.search('s', { entryId: 'check', asOf: 2 }).hits[0].content, '然后检查插图顺序。');
  state.foldedOrSuperseded.length = 0;
  restoreItem(state, dropped.archiveId, { archive, sessionId: 's' });
  assert.equal(state.blocks.remaining_steps[0].text, '然后检查插图顺序。');
  assert.deepEqual(interval(state.blocks.remaining_steps[0]), [4, null]);
  assert.equal(state.manualOverrides.droppedIds.includes('check'), false);
});

test('one governance revision covers multiple supersessions, cap eviction and model updates', async t => {
  const workspaceRoot = workspace(t);
  const archive = new ColdArchive(join(workspaceRoot, 'cold'));
  const policy = validateContextPolicy({ governance: {
    active_items_soft_min: 1, active_items_soft_max: 2, compact_bypass_models: ['fixture'],
  } });
  const opts = { sessionId: 's', workspaceRoot, policy, archive };
  const first = await runGovernanceCycle({ ...opts, explicitUpdates: [
    decision('v1', '使用文件存储。'), { block: 'remaining_steps', id: 'step', text: '核对配置。' },
  ] });
  const second = await runGovernanceCycle({
    ...opts, currentState: first.state, boundary: 'task', messages: [user('必须保留审计记录。')],
    explicitUpdates: [decision('v2', '改用 SQLite。')],
    llmCompact: async () => ({ text: JSON.stringify({ updates: [decision('v3', '改用 Redis。')] }) }),
  });
  assert.equal(second.usedLlm, true);
  assert.equal(second.state.revision, 2);
  assert.deepEqual(listActiveItems(second.state).map(interval), [[2, null], [2, null]]);
  assert.deepEqual(archive.listEntries('s').map(interval), [[1, 2], [1, 2], [2, 2]]);
  assert.equal(archive.search('s', { asOf: 1 }).hits.length, 2);
  assert.equal(archive.search('s', { asOf: 2 }).hits.length, 0);
  assert.equal(first.state.revision, 1);
});

test('manual JSON and Markdown edits archive the previous version and clear stale source text', async t => {
  const workspaceRoot = workspace(t);
  const archive = new ColdArchive(join(workspaceRoot, 'cold'));
  const options = { sessionId: 'manual', archive };
  const { state } = await runGovernanceCycle({ ...options, workspaceRoot, messages: [user('决定采用蓝色封面。')] });
  const dir = join(workspaceRoot, '.dsh-context');
  const edit = (file, before, after) => {
    const path = join(dir, file);
    writeFileSync(path, readFileSync(path, 'utf8').replace(before, after));
  };
  edit('state.json', '蓝色封面', '绿色封面');
  const second = syncStateFromDisk(state, workspaceRoot, options).state;
  assert.deepEqual(interval(second.blocks.decisions_pitfalls[0]), [2, null]);
  edit('active-brief.md', '绿色封面。', '红色封面。 [PIN]');
  const third = syncStateFromDisk(second, workspaceRoot, options).state;
  const active = third.blocks.decisions_pitfalls[0];
  assert.equal(third.revision, 3);
  assert.deepEqual(interval(active), [3, null]);
  assert.equal(active.pinned, true);
  dropItem(third, active.id, options);
  assert.deepEqual(archive.listEntries('manual').map(item => item.content),
    ['决定采用蓝色封面。', '决定采用绿色封面。', '决定采用红色封面。']);
});

test('on initial projection the ledger reads diagnostics omitted by a frozen excerpt', async t => {
  const root = workspace(t);
  const policyPath = join(root, 'policy.json');
  const policy = ledger();
  policy.observation_masking.freeze_generation_rounds = 2;
  policy.observation_masking.keep_recent_rounds = 1;
  writeFileSync(policyPath, JSON.stringify(policy));
  const api = apply({
    workingDirectory: { current: () => root }, tools: { register() {} }, systemPrompt: { section() {} }, on() {},
  }, { archiveRoot: join(root, 'cold'), policyPath });
  const messages = [
    user('检查仓库。'), ...pair('logs', 'pwsh', { command: 'git status' }, article + 'fatal: bad index\n' + article),
    user('查看目录。'), ...pair('dir', 'read_file', { path: '目录.md' }),
    user('查看正文。'),
  ];
  const projected = await api.prepareRequest({ sessionId: 'combined', messages });
  assert.match(projected.messages[2].content[0].text, /^\[Folded/);
  assert.doesNotMatch(projected.messages[2].content[0].text, /bad index/);
  assert.match(failures(api.getState('combined'))[0].text, /fatal: bad index/);
});
