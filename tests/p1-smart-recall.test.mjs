import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ColdArchive, createContextRecallTool } from '../recall.mjs';
import { applyStructuredUpdates, classifyTaskPhase, isSupersedeConflict, runGovernanceCycle } from '../governor.mjs';
import { createEmptyState } from '../state.mjs';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-p1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const ids = result => result.hits.map(hit => hit.id);
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const call = (name, args = {}) => ({ type: 'function_call', name, arguments: JSON.stringify(args) });

test('BM25 ranks by term frequency, document length and rarity across sessions', t => {
  const archive = new ColdArchive(workspace(t));
  const add = (id, content, session = 'child') => archive.archiveEntry(session, { id, content, summary: '', title: '', createdAt: 42 });
  add('once', 'queue idle idle');
  add('twice', 'queue queue idle', 'parent');
  add('long', 'queue queue ' + 'idle '.repeat(60));
  add('rare', 'retryBudget idle idle');
  archive.recordLineage('child', 'parent');
  archive.recordLineage('parent', 'child');
  const hits = archive.search('child', { query: 'queue' }).hits;
  assert.deepEqual(hits.map(hit => hit.id), ['twice', 'once', 'long']);
  assert.ok(hits[0].score > hits[1].score && hits[1].score > hits[2].score);
  assert.equal(archive.search('child', { query: 'queue retryBudget' }).hits[0].id, 'rare');
  assert.deepEqual(ids(archive.search('child', {})), ['twice', 'rare', 'long', 'once']);
});

test('Chinese bigrams, identifier components, paths and diagnostic codes survive incremental updates and reloads', t => {
  const archive = new ColdArchive(workspace(t));
  const search = query => ids(archive.search('s', { query }));
  archive.archiveEntry('s', { id: 'old', content: '缓存记录需要归档。' });
  assert.deepEqual(search('缓存'), ['old']);
  const entry = { id: 'new', content: '会话缓存失效后重新加载。resolveSessionKey failed with ERR_CACHE_MISS in src/cache/key.ts' };
  archive.archiveEntry('s', entry);
  archive.archiveEntry('s', entry);
  assert.equal(search('缓存失效')[0], 'new');
  for (const query of ['失效', '重新载入', 'ResolveSessionKey', 'Session', 'ERR_CACHE_MISS', 'src\\cache\\key.ts']) {
    assert.equal(search(query)[0], 'new', query);
  }
  archive.releaseSession('s');
  assert.deepEqual(search('ERR_CACHE_MISS'), ['new']);
  const path = archive.sessionFile('s');
  const store = JSON.parse(readFileSync(path, 'utf8'));
  store.entries.pop();
  writeFileSync(path, JSON.stringify(store));
  assert.deepEqual(search('ERR_CACHE_MISS'), []);
  assert.deepEqual(search('缓存'), ['old']);
});

test('warm searches never read unrelated bodies or materialize listEntries', t => {
  const archive = new ColdArchive(workspace(t));
  const save = t.mock.method(archive, '_saveStore');
  archive.archiveEntry('s', { id: 'report', content: '导出报表前检查 publishReport 的返回值。' });
  archive.archiveEntry('s', { id: 'log', content: 'waiting for worker\n'.repeat(110000) });
  const store = save.mock.calls.at(-1).arguments[1];
  const log = store.entries.find(entry => entry.id === 'log');
  Object.defineProperty(log, 'content', { get() { assert.fail('read an unrelated body'); } });
  t.mock.method(archive, 'listEntries', () => assert.fail('eager listing'));
  const start = performance.now();
  for (let i = 0; i < 100; i++) {
    assert.deepEqual(ids(archive.search('s', { query: 'publishReport' })), ['report']);
    assert.equal(archive.search('s', { query: 'unknownSymbol' }).found, false);
  }
  t.diagnostic(`200 warm lookups with a 2 MiB log: ${(performance.now() - start).toFixed(2)} ms`);
});

test('small Unicode pages in a multi-megabyte entry preserve code point offsets and totals', t => {
  const archive = new ColdArchive(workspace(t));
  const content = '📚首行🌊' + 'x'.repeat(2 ** 21) + '😀尾';
  const { id, chars } = archive.archiveEntry('s', { content });
  const page = offset => archive.search('s', { entryId: id, offset, limit: 3 }).hits[0];
  assert.equal(page(1).content, '首行🌊');
  assert.equal(page(1).totalChars, 2 ** 21 + 6);
  assert.equal(page(1).hasMore, true);
  assert.equal(page(chars - 2).content, '😀尾');
  assert.equal(page(chars - 2).hasMore, false);
  assert.equal(page(chars + 1).content, '');
});

test('archive and context_recall apply the same structured filters to legacy and explicit metadata', async t => {
  const archive = new ColdArchive(workspace(t));
  const tool = createContextRecallTool({ archive, getSessionId: () => 's' });
  for (const key of ['toolName', 'filePath', 'errorOnly', 'since', 'until']) assert.ok(tool.parameters.properties[key]);
  archive.archiveEntry('s', { id: 'read', title: 'read_file', tags: ['masked', 'read_file'], target: 'E:\\repo\\src\\认证.ts', content: '读取成功。', createdAt: 100 });
  archive.archiveEntry('s', { id: 'build', title: '编译日志', toolName: 'pwsh', content: '编译中\n'.repeat(100) + 'src/认证.ts:32: error TS2304: Cannot find name', createdAt: 200 });
  archive.archiveEntry('s', { id: 'test', title: 'tests/auth.test.ts', toolName: 'pwsh', content: '断言未通过', isError: true, createdAt: 300 });
  archive.archiveEntry('s', { id: 'log', title: 'pwsh', content: 'ENOENT: cannot open logs/app.log', createdAt: 400 });
  archive.releaseSession('s');
  for (const [args, expected] of [
    [{ toolName: 'READ_FILE', filePath: 'src/认证' }, ['read']],
    [{ toolName: 'pwsh' }, ['log', 'test', 'build']],
    [{ errorOnly: true }, ['log', 'test', 'build']],
    [{ filePath: 'TESTS\\auth' }, ['test']],
    [{ since: 100, until: 200, errorOnly: false }, ['build', 'read']],
    [{ since: 201, until: 299 }, []],
    [{ query: 'TS2304', toolName: 'pwsh', filePath: '.\\src\\认证.ts', errorOnly: true, since: 200, until: 200 }, ['build']],
    [{ query: 'TS2304', toolName: 'read_file' }, []],
    [{ entryId: 'read', errorOnly: true }, []],
    [{ entryId: 'log', until: 399 }, []],
  ]) {
    assert.deepEqual(ids(archive.search('s', args)), expected, JSON.stringify(args));
    const result = await tool.execute(args);
    assert.deepEqual(ids(result), expected, JSON.stringify(args));
    assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
  }
});

test('task phase follows the latest action in DSH blocks, function calls and shell results', () => {
  const history = [user('请修改认证逻辑，最后运行测试。')];
  for (const [message, expected] of [
    [{ role: 'assistant', content: [{ type: 'tool-call', name: 'read_file' }] }, 'explore'],
    [call('grep'), 'explore'],
    [call('apply_patch'), 'implement'],
    [{ role: 'assistant', tool_calls: [{ function: { name: 'write_file' } }] }, 'implement'],
    [call('pwsh', { command: 'node --test tests/auth.test.mjs' }), 'verify'],
    [{ type: 'function_call_output', output: 'TypeError: invalid session' }, 'debug'],
    [call('edit'), 'implement'],
    [call('run_build'), 'verify'],
    [{ role: 'tool', isError: true, content: [] }, 'debug'],
    [user('谢谢你，周末愉快。'), 'chat'],
  ]) {
    history.push(message);
    assert.equal(classifyTaskPhase(history), expected, JSON.stringify(message));
  }
});

test('zero failures are not errors, and quoted Windows paths keep spaces', t => {
  const archive = new ColdArchive(workspace(t));
  const output = 'Checked "E:\\project files\\src\\订单.ts"\n12 tests passed, 0 failed';
  archive.archiveEntry('s', { id: 'ok', title: 'pwsh', content: output });
  archive.archiveEntry('s', { id: 'bad', title: 'pwsh', content: '10 failed, 0 passed' });
  assert.deepEqual(ids(archive.search('s', { errorOnly: true })), ['bad']);
  assert.deepEqual(ids(archive.search('s', { filePath: 'project files/src/订单.ts' })), ['ok']);
  assert.equal(classifyTaskPhase([{ type: 'function_call_output', output }]), 'verify');
  assert.equal(classifyTaskPhase([call('read_file'), { role: 'tool', text: 'const error = new Error()' }]), 'explore');
});

test('text cues cover all phases without tool messages', () => {
  assert.equal(classifyTaskPhase([]), 'chat');
  for (const [content, expected] of [
    ['先搜索调用点，看看哪些模块依赖它。', 'explore'],
    ['Please implement the new parser.', 'implement'],
    ['排查测试失败的原因。', 'debug'],
    ['Please verify the release build.', 'verify'],
    ['早上好。', 'chat'],
  ]) assert.equal(classifyTaskPhase([{ role: 'user', content }]), expected);
});

test('governance persists changed phase even when message count stays constant', async t => {
  const workspaceRoot = workspace(t);
  let currentState;
  for (const [name, expected] of [['search', 'explore'], ['write_file', 'implement'], ['run_tests', 'verify']]) {
    const cycle = await runGovernanceCycle({ workspaceRoot, currentState, messages: [call(name)] });
    assert.equal(cycle.skipped, false);
    currentState = cycle.state;
    assert.equal(currentState.stats.taskPhase, expected);
    assert.equal(JSON.parse(readFileSync(join(workspaceRoot, '.dsh-context', 'state.json'), 'utf8')).stats.taskPhase, expected);
  }
});

const conflict = (before, after) => isSupersedeConflict({ status: 'active', text: before }, { text: after });

test('opposite decisions match normalized paths, symbols, config keys and changed values', () => {
  for (const [before, after] of [
    ['必须保留 .\\src\\cache.ts', '删除 src/cache.ts'],
    ['保留 src/订单.ts', '删除 src/订单.ts'],
    ['Enable cache in production', 'Disable cache in production'],
    ['Enable `resolveSessionKey()` for imports.', 'Disable `resolveSessionKey`.'],
    ['保留 `loadProfile` 处理迁移。', '弃用 `loadProfile`，所有读取走新服务。'],
    ['开启 cache.enabled', '关闭 cache.enabled'],
    ['配置 `max_retries` = 3', '将 max_retries 改为 5'],
    ['"retryLimit": 3', '"retryLimit": 0'],
  ]) assert.equal(conflict(before, after), true, after);
});

test('generic overlap and shared files do not displace independent decisions', () => {
  for (const [before, after] of [
    ['Use src/a/config.ts for the default cache policy', 'Replace src/b/config.ts for the default cache policy'],
    ['保留 src/订单.ts', '弃用 src/物流.ts'],
    ['保留 订单.ts', '弃用 物流.ts'],
    ['Use Redis for session cache', 'Replace SQLite for session cache'],
    ['Use Redis for the cache in the default service', 'Replace SQLite for the logs in the default service'],
    ['配置：cache.mode = `auto`', '配置：audit.mode 改为 `auto`'],
    ['在 src/auth.ts 保留 `readToken`', '在 src/auth.ts 弃用 `writeToken`'],
    ['Use `orderCache` for all API calls', 'Replace `userCache` for all API calls'],
    ['配置 cache.enabled = true', '配置 audit.enabled 改为 false'],
    ['启用 `cache.enabled`', '保留 `cache.enabled`'],
  ]) assert.equal(conflict(before, after), false, after);
  const old = { id: 'v1', status: 'active', text: 'Use `first`' };
  assert.equal(isSupersedeConflict({ ...old, topicKey: 'backend' }, { text: 'Use `second`', topicKey: 'backend' }), true);
  assert.equal(isSupersedeConflict(old, { text: 'Use `second`', supersedes: 'v1' }), true);
  assert.equal(isSupersedeConflict({ ...old, status: 'dropped' }, { supersedes: 'v1' }), false);
});

test('a shared generic heading cannot silently overwrite a different active item', () => {
  const state = createEmptyState();
  const update = text => applyStructuredUpdates(state, [{ block: 'decisions_pitfalls', text }]);
  update('配置：启用 `cache.enabled`');
  update('配置：启用 `audit.enabled`');
  assert.equal(state.blocks.decisions_pitfalls.length, 2);
  assert.equal(update('配置：禁用 `cache.enabled`').supersededIds.length, 1);
  assert.deepEqual(state.blocks.decisions_pitfalls.map(item => item.text), ['配置：启用 `audit.enabled`', '配置：禁用 `cache.enabled`']);
});
