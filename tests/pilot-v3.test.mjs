import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, ColdArchive, foldOlderReadOnlyToolOutputs, maskSessionMessages } from '../index.mjs';
import { validateContextPolicy } from '../policy.mjs';

const article = Array.from({ length: 84 }, (_, i) => '第' + (i + 1) + '章的校样已交给编辑，请核对脚注和插图。📚').join('\r\n');
const revised = article.replace('第5章的校样已交给编辑', '第5章已重新排版').replace('第76章的校样已交给编辑', '第76章需补充题注');
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const pair = (id, name, args, text = article, flags = {}) => [
  { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
  { role: 'tool', toolCallId: id, content: [{ type: 'text', text }], ...flags },
];
const read = (id, path = 'docs/校样.md', text) => pair(id, 'read_file', { path }, text);
const get = (messages, id) => messages.find(row => row.toolCallId === id).content[0].text;
const idOf = text => {
  const id = /\brecall=(rec_\w+)/u.exec(text)?.[1];
  assert.ok(id, 'expected ColdArchive recall ID');
  return id;
};
const policy = obs => validateContextPolicy({ observation_masking: { keep_recent_rounds: 1, ...obs } });
const adaptive = { adaptive_working_set: true };
const mdl = { mdl_diff_memory: true };

function plugin(t, obs, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'governor-pilot-v3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const policyPath = join(root, 'policy.json'), archiveRoot = join(root, 'cold');
  writeFileSync(policyPath, JSON.stringify({ ...policy(obs), ...extra }), 'utf8');
  let tool;
  const hooks = new Map();
  const api = apply({
    workingDirectory: { current: () => root },
    tools: { register(value) { tool = value; } }, systemPrompt: { section() {} },
    on(event, handler) { hooks.set(event, handler); },
  }, { archiveRoot, policyPath });
  const project = async (messages, sessionId = 'book', appendOnlyHistory = false) =>
    (await api.prepareRequest({ messages, sessionId, appendOnlyHistory })).messages;
  return { api, archiveRoot, tool, hooks, project };
}

test('pilot 3 is opt-in, validates finite ACT-R thresholds and preserves legacy projections', () => {
  const defaults = validateContextPolicy({}).observation_masking;
  assert.equal(defaults.adaptive_working_set, false);
  assert.equal(defaults.mdl_diff_memory, false);
  assert.equal(defaults.working_set_hot_threshold, 0.35);
  assert.equal(defaults.working_set_max_hot_targets, 2);
  for (const value of [0, -1, 1.5, '2', null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => policy({ working_set_max_hot_targets: value }), /working_set_max_hot_targets/u);
  }
  for (const key of ['adaptive_working_set', 'mdl_diff_memory']) {
    for (const value of ['true', 1, null]) assert.throws(() => policy({ [key]: value }), new RegExp(key));
  }
  for (const value of ['0.35', null, NaN, Infinity, -Infinity]) {
    assert.throws(() => policy({ working_set_hot_threshold: value }), /working_set_hot_threshold/u);
  }
  const messages = [user('读校样。'), ...read('a'), user('重读校样。'), ...read('b')];
  const result = maskSessionMessages(messages, { policy: policy({}) });
  assert.match(get(result.messages, 'a'), /^\[Folded /u);
  assert.equal(get(result.messages, 'b'), article);
});

test('ACT-R counts reads, text references and successful patches, then ages them out', () => {
  const rows = [
    user('检查出版资料。'), ...read('a'), ...read('b', 'docs/封面.md'), ...read('c', 'src/print.js'),
    ...read('d', 'docs/目录.md'), ...read('once', 'draft/print.js'), ...read('err', 'docs/错误.md'),
    user('再看一次。'), ...read('again'),
    ...pair('patch', 'apply_patch', { patch: '*** Begin Patch\n*** Update File: docs/封面.md\n@@\n-旧版\n+新版\n*** End Patch' }, '完成。'),
    ...pair('bad', 'edit_file', { path: 'docs/错误.md' }, '写入失败。', { isError: true }),
    { role: 'assistant', content: '我检查过 src/print.js 和目录.md，脚注还要复核。' },
    user('请继续检查 docs/目录.md，稍后再看 print.js。'),
  ];
  const ids = (opts = {}) => maskSessionMessages(rows, { policy: policy({ ...adaptive, ...opts }) }).maskedItems.map(item => item.callId);
  assert.deepEqual(ids(), ['a', 'b', 'c', 'once', 'err']);
  assert.deepEqual(ids({ working_set_max_hot_targets: 4 }), ['a', 'once', 'err']);
  assert.deepEqual(ids({ working_set_hot_threshold: 5 }), ['a', 'b', 'c', 'd', 'once', 'err', 'again']);
  rows.push(...Array.from({ length: 20 }, () => user('继续。')));
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd', 'once', 'err', 'again']);
});

test('ACT-R ranks by activation, breaks ties by latest read and ignores failed retries', () => {
  const rows = [
    user('复核校样、目录和附录。'),
    ...read('a1'), ...read('a2'), ...pair('a3', 'read', { file_path: './docs/校样.md' }, revised),
    ...read('b1', '目录.md'), ...read('b2', '目录.md'),
    ...read('c1', '附录.md'), ...read('c2', '附录.md'),
    ...pair('failed', 'read_file', { path: 'docs/校样.md' }, '拒绝访问', { isError: true }),
    user('下一步检查页码。'),
  ];
  const masked = opts => maskSessionMessages(rows, { policy: policy({ ...adaptive, ...opts }) })
    .maskedItems.map(item => item.callId);
  assert.deepEqual(masked(), ['a1', 'a2', 'b1', 'b2', 'c1']);
  assert.deepEqual(masked({ working_set_max_hot_targets: 1 }), ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']);
  assert.deepEqual(masked({ working_set_max_hot_targets: 3 }), ['a1', 'a2', 'b1', 'c1']);
});

test('a real recall heats only its own session, including before the host appends the result', async t => {
  const { project, tool, hooks } = plugin(t, adaptive);
  const rows = [user('查看附件。'), ...read('old'), ...read('other', '附录.md'), ...Array.from({ length: 9 }, () => user('继续。'))];
  const first = await project(rows);
  const entryId = idOf(get(first, 'old'));
  const result = await tool.execute({ entryId }, { sessionId: 'book' });
  assert.equal(result.found, true);
  const second = await project(rows);
  assert.equal(get(second, 'old'), article);
  assert.match(get(second, 'other'), /^\[Folded/u);
  assert.match(get(await project(rows, 'another'), 'old'), /^\[Folded/u);
  await hooks.get('session/disposed')({ id: 'book' });
  assert.deepEqual(await project(rows), first);
  const withRecall = text => [...rows, ...pair('lookup', 'context_recall', { entryId }, text)];
  for (const text of [JSON.stringify(result), '已取回归档。']) {
    assert.equal(get(await project(withRecall(text)), 'old'), article);
  }
  assert.match(get(await project(withRecall(JSON.stringify({ found: false, hits: [] }))), 'old'), /^\[Folded/u);
});

test('generation checkpoints keep the prefix stable between activations and freeze cold results', () => {
  const opts = { policy: policy({ ...adaptive, freeze_generation_rounds: 3 }) };
  const rows = [
    user('检查附件。'), ...read('old'), ...read('once', '附录.md'),
    user('继续。'), ...read('again'), user('检查 docs/校样.md。'),
  ];
  assert.equal(maskSessionMessages(rows, opts).foldedCount, 0);
  rows.push(user('继续排版。'));
  const first = maskSessionMessages(rows, opts);
  assert.deepEqual(first.maskedItems.map(m => m.callId), ['old', 'once']);
  const more = [...rows, user('再看看附录.md。'), user('复核附录.md 中的参考书目。')];
  assert.deepEqual(maskSessionMessages(more, opts).messages.slice(0, rows.length), first.messages);
  assert.equal(get(maskSessionMessages([...more, user('继续。')], opts).messages, 'once'), article);
});

test('between checkpoints protection follows the newest snapshot without re-ranking targets', () => {
  const opts = {
    policy: policy({ ...adaptive, ...mdl, freeze_generation_rounds: 2, working_set_max_hot_targets: 1 }),
    onMasked: item => 'rec_' + item.callId,
  };
  const rows = [
    user('检查正文。'), ...read('a'), ...read('b', '附录.md'),
    user('再核对一次。'), ...read('b2', '附录.md'), ...read('a2'),
    user('确认页码。'),
  ];
  const first = maskSessionMessages(rows, opts);
  assert.equal(get(first.messages, 'a2'), article);
  assert.match(get(first.messages, 'b2'), /^\[MDL-DIFF\]/u);
  const next = maskSessionMessages([
    ...rows, user('核对新校样和附录.md。'), ...read('a3', undefined, revised), ...read('b3', '附录.md'),
  ], opts);
  assert.match(get(next.messages, 'a2'), /^\[MDL-DIFF\]/u);
  assert.equal(get(next.messages, 'a3'), revised);
  assert.match(get(next.messages, 'b3'), /^\[MDL-DIFF\]/u);
});

test('MDL preserves the latest hot read and archives unchanged and disjoint edits with paged Unicode recall', async t => {
  const { project, tool, archiveRoot } = plugin(t, { ...adaptive, ...mdl });
  const rows = [
    user('看校样。'), ...read('a'), user('检查版本。'), ...pair('b', 'read', { file_path: './docs/校样.md' }),
    user('再看修订版。'), ...read('c', undefined, revised),
    user('最后核对一次。'), ...read('d', undefined, revised), user('继续。'),
  ];
  const copy = structuredClone(rows);
  const out = await project(rows, 'book', true);
  assert.match(get(out, 'a'), /^\[Folded /u);
  assert.match(get(out, 'b'), /^\[MDL-DIFF\].*unchanged from earlier read/u);
  assert.match(get(out, 'c'), /^\[MDL-DIFF\].*\+2\/-2 lines changed:.*第5章已重新排版.*第76章需补充题注/u);
  assert.equal(get(out, 'd'), revised);
  assert.deepEqual(rows, copy);
  assert.deepEqual(await project(structuredClone(rows)), out);
  assert.deepEqual(await project(out), out);
  for (const [id, original] of [['a', article], ['b', article], ['c', revised]]) {
    const entryId = idOf(get(out, id));
    let offset = 0, text = '';
    for (;;) {
      const { hits: [hit] } = await tool.execute({ entryId, offset, limit: 333 }, { sessionId: 'book' });
      text += hit.content;
      if (!hit.hasMore) break;
      offset += Array.from(hit.content).length;
    }
    assert.equal(text, original);
    assert.equal(new ColdArchive(archiveRoot).getEntry('book', entryId).content, original);
  }
});

test('MDL works with an archived base after history truncation and never borrows from other sessions', async t => {
  const { project } = plugin(t, mdl);
  const first = [user('阅读。'), ...read('one'), user('继续。')];
  const frozen = await project(first);
  assert.match(get(frozen, 'one'), /^\[Folded /u);
  assert.deepEqual(await project(first), frozen);
  const later = [user('核对改动。'), ...read('two', undefined, revised)];
  assert.match(get(await project(later), 'two'), /^\[MDL-DIFF\].*\+2\/-2/u);
  assert.equal(get(await project(later, 'other'), 'two'), revised);
  assert.match(get(await project([...frozen, ...later]), 'two'), /^\[MDL-DIFF\]/u);
});

test('legacy archived reads can seed a deletion delta, but not a different range', async t => {
  const { project, archiveRoot } = plugin(t, mdl);
  const path = 'docs/校样.md';
  new ColdArchive(archiveRoot).archiveEntry('book', {
    kind: 'tool_output', title: 'read_file', target: path, tags: ['masked', 'read_file'], content: article,
  });
  const shorter = article.split('\r\n').filter((_, index) => index !== 8).join('\r\n');
  const rows = [user('核对删节。'), ...pair('range', 'read', { path, limit: 84 }), ...read('after', path, shorter)];
  const out = await project(rows);
  assert.equal(get(out, 'range'), article);
  assert.match(get(out, 'after'), /\+0\/-1 lines changed:.*第9章/u);
});

test('MDL keeps dissimilar snapshots, ranges, mixed media, errors and long colliding display paths distinct', async t => {
  const { project } = plugin(t, { ...mdl, keep_recent_rounds: 10 });
  const path = '出版项目/'.repeat(20) + '索引.md';
  const media = read('media', path);
  media[1].content.push({ type: 'image', url: 'cover.png' });
  const rows = [
    user('核对文件。'), ...read('one', path), ...media,
    ...pair('partial', 'read_file', { path, offset: 3 }), ...read('other', path + '.bak'),
    ...pair('bad', 'read_file', { path }, article, { isError: true }),
    ...read('different', path, '版权页列出了出版社和校对人员。\n'.repeat(180)),
  ];
  assert.deepEqual(await project(rows), rows);
});

test('MDL fails open without a durable ID and does not fall back to lossy legacy dedup', async t => {
  const { project } = plugin(t, { ...mdl, keep_recent_rounds: 3 }, { cold_archive: { enabled: false } });
  const rows = [user('阅读。'), ...read('one'), user('复核。'), ...read('two')];
  assert.deepEqual(await project(rows), rows);
  const options = { policy: policy({ ...mdl, keep_recent_rounds: 3 }) };
  assert.equal(maskSessionMessages(rows, options).messages, rows);
  assert.equal(maskSessionMessages(rows, { ...options, onMasked: () => null }).messages, rows);
  assert.equal(maskSessionMessages(rows, { ...options, onMasked: () => { throw new Error('ENOSPC'); } }).messages, rows);
});

test('MDL handles markerless function streams, edits and byte accounting using the service archive', t => {
  const { api } = plugin(t, { ...mdl, ...adaptive, freeze_generation_rounds: 2 });
  const call = (id, output) => [
    { type: 'function_call', name: 'read', call_id: id, arguments: { filePath: 'notes.txt' } },
    { type: 'function_call_output', call_id: id, output },
  ];
  const body = '出版前需要确认章节顺序和页码。'.repeat(100);
  const updated = body + '另附索引。';
  const rows = [...call('r1', body), ...call('r2', updated), ...call('r3', updated)];
  const result = api.foldOlderReadOnlyToolOutputs(rows, { sessionId: 'notes' });
  assert.equal(result.foldedCount, 2);
  assert.match(result.input[1].output, /^\[Folded /u);
  assert.match(result.input[3].output, /另附索引/u);
  assert.equal(result.input[5].output, updated);
  assert.equal(result.removedBytes, result.maskedItems.reduce((sum, item) => sum + item.bytes - Buffer.byteLength(item.summary), 0));
  for (const { recallId, callId } of result.maskedItems) {
    assert.equal(api.recall('notes', { entryId: recallId }).hits[0].content, callId === 'r1' ? body : updated);
  }
  const options = { policy: policy(adaptive) };
  assert.deepEqual(foldOlderReadOnlyToolOutputs(rows, options).maskedItems.map(m => m.callId), ['r1', 'r2']);
});

const run = (id, log, exitCode = 0, command = 'node --test tests/*.test.mjs') =>
  pair(id, 'pwsh', { command }, log, { exitCode });
const boilerplate = '正在读取本地测试配置并准备临时目录。\n'.repeat(40);
const tap = (first, second) => boilerplate +
  (first ? 'ok' : 'not ok') + ' 1 - 保存目录\n' + (second ? 'ok' : 'not ok') + ' 2 - 导出封面\n' +
  (second ? '' : 'AssertionError: 缺少封面文件\n') + '# tests 2\n# pass ' + (+first + +second) + '\n# fail ' + (2 - first - second);

test('test deltas report named transitions and totals while the ledger observes and resolves original diagnostics', async t => {
  const { api, project } = plugin(t, { ...mdl, ...adaptive, freeze_generation_rounds: 2 },
    { governance: { negative_experience_ledger: true } });
  const rows = [user('执行测试。'), ...run('a', tap(false, true), 1), user('再跑一次。'), ...run('b', tap(true, false), 1), user('继续。')];
  const out = await project(rows);
  const delta = get(out, 'b');
  assert.match(delta, /^\[MDL-DIFF\].*1 passed, 1 failed.*newly failed: 导出封面.*newly fixed: 保存目录/u);
  assert.doesNotMatch(delta, /缺少封面文件/u);
  assert.equal(api.recall('book', { entryId: idOf(delta) }).hits[0].content, tap(true, false));
  const ledger = () => api.getState('book').blocks.decisions_pitfalls.filter(item => item.meta?.negativeExperience);
  assert.ok(ledger().some(item => item.text.includes('缺少封面文件')));
  const passed = await project([...rows, user('最后验证。'), ...run('c', tap(true, true))]);
  assert.match(get(passed, 'c'), /2 passed, 0 failed.*newly fixed: 导出封面/u);
  assert.equal(ledger().length, 0);
  assert.deepEqual(passed.slice(0, rows.length), out);
});

test('pytest and shell runs stay scoped by command, retain unexplained failures and ignore writes', async t => {
  const { project } = plugin(t, { ...mdl, keep_recent_rounds: 4 });
  const pytest = boilerplate + 'FAILED test_book.py::test_index - AssertionError: wrong page\n1 failed, 9 passed in 0.21s';
  const green = boilerplate + '10 passed in 0.20s';
  const rows = [
    user('复核索引。'), ...run('a', pytest, 1, 'pytest -q'), ...run('status', boilerplate, 0, 'git status'),
    ...run('write', boilerplate, 0, 'git status > out.txt'),
    user('继续。'), ...run('another', green, 0, 'pytest -q other'), ...run('b', green, 0, 'pytest -q'),
    ...run('status2', boilerplate, 0, 'git status'), ...run('again', boilerplate, 0, 'git status > out.txt'),
    ...run('broken', 'Error: 无法读取配置\n' + boilerplate, 2, 'pytest -q'),
  ];
  const out = await project(rows);
  assert.match(get(out, 'b'), /10 passed, 0 failed.*newly fixed: test_book.py::test_index/u);
  assert.match(get(out, 'status2'), /unchanged from earlier run/u);
  for (const id of ['another', 'again', 'broken']) assert.equal(get(out, id), get(rows, id));
});

test('numeric counters are not test names and missing cases are not reported as fixes', async t => {
  const { project } = plugin(t, { ...mdl, keep_recent_rounds: 5 });
  const rows = [
    user('检查导出。'), ...run('a', boilerplate + 'FAIL: 导出目录\npass 9\nfail 1', 1),
    user('只跑部分测试。'), ...run('b', boilerplate + 'pass 3\nfail 0'),
    user('执行全量回归。'), ...run('c', boilerplate + 'pass 10\nfail 0'),
  ];
  const out = await project(rows);
  assert.match(get(out, 'b'), /3 passed, 0 failed, recall=/u);
  assert.match(get(out, 'c'), /10 passed, 0 failed, recall=/u);
});

test('the same recall is counted once when both the tool and its rendered message are present', async t => {
  const { project, tool } = plugin(t, { ...adaptive, working_set_hot_threshold: 1.3 });
  const rows = [user('阅读。'), ...read('first'), user('继续。')];
  const entryId = idOf(get(await project(rows), 'first'));
  const hit = await tool.execute({ entryId }, { sessionId: 'book' });
  const [{ text }] = tool.output.render({ entryId }, hit);
  const out = await project([...rows, ...pair('lookup', 'context_recall', { entryId }, text)]);
  assert.match(get(out, 'first'), /^\[Folded/u);
});
