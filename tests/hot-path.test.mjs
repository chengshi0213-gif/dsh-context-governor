import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, ColdArchive, maskSessionMessages, runGovernanceCycle } from '../index.mjs';
import { serializedMessageLength } from '../masking.mjs';
import { retireHistory } from '../retired-history.mjs';
import { deduplicateToolResults } from '../tool-dedup.mjs';

function workspace(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dsh-governor-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const user = text => ({ role: 'user', content: [{ type: 'text', text }] });

test('归档命中不重写，按原顺序匹配条目与事项，父会话变更和删除立即可见', t => {
  const archive = new ColdArchive(workspace(t));
  const first = { id: 'one', itemId: 'two', content: '保留原始稿件。', tags: ['初稿'] };
  archive.archiveEntry('parent', first);
  archive.archiveEntry('parent', { id: 'two', content: '修订后的稿件。' });
  archive.recordLineage('child', 'parent');
  archive.recordLineage('parent', 'child');
  assert.equal(archive.countEntries('child'), 2);
  assert.equal(archive.getEntry('child', 'two').id, 'one');
  archive.getEntry('child', 'two').tags.push('修改');
  archive.listEntries('child')[0].content = '篡改';
  const save = t.mock.method(archive, '_saveStore');
  assert.equal(archive.archiveEntry('parent', first).content, first.content);
  assert.deepEqual(archive.archiveEntry('parent', first).tags, first.tags);
  assert.equal(save.mock.callCount(), 0);
  const path = archive.sessionFile('parent');
  const data = JSON.parse(fs.readFileSync(path, 'utf8'));
  data.entries[0].itemId = 'new';
  fs.writeFileSync(path, JSON.stringify(data));
  assert.equal(archive.getEntry('child', 'new').id, 'one');
  assert.equal(archive.getEntry('child', 'two').id, 'two');
  fs.unlinkSync(path);
  assert.equal(archive.countEntries('child'), 0);
  assert.equal(archive.getEntry('child', 'new'), null);
});

test('相同请求只检查一次文件版本，独立热加载 JSON 和简报，补回缺失文件', async t => {
  const root = workspace(t);
  const api = apply({
    workingDirectory: { current: () => root }, tools: { register() {} }, systemPrompt: { section() {} }, on() {},
  }, { archiveRoot: join(root, 'cold') });
  const request = { sessionId: 'edit', messages: [user('必须保留原始稿件。')] };
  await api.prepareRequest(request);
  const json = join(root, '.dsh-context', 'state.json');
  const md = join(root, '.dsh-context', 'active-brief.md');
  const stat = t.mock.method(fs, 'statSync');
  const read = t.mock.method(fs, 'readFileSync');
  const write = t.mock.method(fs, 'writeFileSync');
  syncBuiltinESMExports();
  try {
    await api.prepareRequest(request);
    assert.deepEqual(stat.mock.calls.map(c => c.arguments[0]).filter(p => p === json || p === md), [json, md]);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const data = JSON.parse(fs.readFileSync(json, 'utf8'));
  const item = data.blocks.goals_constraints[0];
  item.text = '必须保留修订稿件。';
  fs.writeFileSync(json, JSON.stringify(data, null, 2) + '\n');
  await api.prepareRequest(request);
  assert.equal(api.getState('edit').blocks.goals_constraints[0].text, item.text);
  const brief = fs.readFileSync(md, 'utf8');
  assert.ok(brief.includes(item.text));
  fs.writeFileSync(md, brief.replace(item.text, '必须保留最终稿件。 [PIN]'));
  await api.prepareRequest(request);
  const edited = JSON.parse(fs.readFileSync(json, 'utf8')).blocks.goals_constraints[0];
  assert.equal(edited.text, '必须保留最终稿件。');
  assert.equal(edited.pinned, true);
  fs.unlinkSync(md);
  await api.prepareRequest(request);
  assert.ok(fs.readFileSync(md, 'utf8').includes(edited.text));
  fs.unlinkSync(json);
  await api.prepareRequest(request);
  assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).blocks.goals_constraints[0].text, edited.text);
});

test('没有旁路模型或压缩失败不累计次数，成功的空更新计一次', async t => {
  const workspaceRoot = workspace(t);
  const options = { workspaceRoot, sessionId: 'compact', activeTokens: 120000, messages: [user('核对导出记录。')] };
  const llmCompact = t.mock.fn(async () => ({ text: '{"updates":[]}' }));
  const empty = await runGovernanceCycle({ ...options, llmCompact });
  assert.equal(empty.triggered, true);
  assert.equal(llmCompact.mock.callCount(), 0);
  assert.equal(empty.state.stats.compactionCount, 0);
  options.policyPath = join(workspaceRoot, 'policy.json');
  fs.writeFileSync(options.policyPath, JSON.stringify({ governance: { compact_bypass_models: ['fixture/compact'] } }));
  options.messages.push(user('继续检查附件。'));
  const failed = await runGovernanceCycle({ ...options, currentState: empty.state, llmCompact: async () => undefined });
  assert.equal(failed.state.stats.compactionCount, 0);
  options.messages.push(user('检查最后一页。'));
  const done = await runGovernanceCycle({ ...options, currentState: failed.state, llmCompact });
  assert.equal(llmCompact.mock.callCount(), 1);
  assert.equal(done.state.stats.compactionCount, 1);
});

test('原地修改消息、调用参数和退役条目会使缓存失效，字节数与序列化一致', () => {
  const text = '核对章节和页码，保留原有换行。📚\n'.repeat(100);
  const call = id => [
    { role: 'assistant', content: [{ type: 'tool-call', id, name: 'read_file', arguments: '{"path":"初稿.md"}' }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] },
  ];
  const history = [user('请读取初稿。'), ...call('a'), ...call('b'), user('核对修订稿。')];
  const checkLength = () => {
    const raw = JSON.stringify(history);
    assert.equal(serializedMessageLength(history, true), Buffer.byteLength(raw));
    assert.equal(serializedMessageLength(history, false), raw.length);
  };
  checkLength();
  assert.match(deduplicateToolResults(history)[4].content[0].text, /省略重复原文/u);
  const mask = () => maskSessionMessages(history, { keepRecentRounds: 1 }).maskedItems.at(-1);
  assert.equal(mask().bytes, Buffer.byteLength(text));
  history[4].content[0].text += '校对完成。';
  assert.equal(deduplicateToolResults(history), history);
  assert.equal(mask().bytes, Buffer.byteLength(history[4].content[0].text));
  checkLength();
  history[4].content[0].text = text;
  history[3].content[0].arguments = '{"path":"修订稿.md"}';
  assert.equal(deduplicateToolResults(history), history);
  assert.equal(mask().target, '修订稿.md');
  checkLength();
  const retired = { status: 'dropped', id: 'old', archiveId: 'rec_old', text: '请读取初稿。' };
  const state = { foldedOrSuperseded: [retired] };
  assert.match(retireHistory(history, state)[0].content[0].text, /rec_old/u);
  retired.text = '核对修订稿。';
  assert.equal(retireHistory(history, state)[0], history[0]);
  assert.match(retireHistory(history, state).at(-1).content[0].text, /rec_old/u);
  retired.status = 'folded';
  assert.equal(retireHistory(history, state), history);
});
