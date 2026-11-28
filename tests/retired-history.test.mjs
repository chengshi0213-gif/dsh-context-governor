import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.mjs';

test('实际出站入口清退同主题旧段落，保留邻接约束、原始消息和冷检索，restore 后恢复', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-retire-'));
  try {
    const sessionId = 'retire-test';
    const governor = apply({
      workingDirectory: { current: () => workspace },
      tools: { register() {} },
      systemPrompt: { section() {} },
      on() {},
    }, { archiveRoot: join(workspace, 'cold') });
    const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
    const old = user('存储方案：决定采用 SQLite。\n必须保留现有导入文件。');
    const next = user('存储方案：改用 PostgreSQL。');
    const first = await governor.prepareRequest({ sessionId, messages: [old] });
    assert.equal(first.messages[0], old);
    const second = await governor.prepareRequest({ sessionId, messages: [old, next] });
    assert.match(second.messages[0].content[0].text, /^\[已废止并归档: rec_/u);
    assert.match(second.messages[0].content[0].text, /必须保留现有导入文件/u);
    assert.doesNotMatch(second.messages[0].content[0].text, /SQLite/u);
    assert.match(old.content[0].text, /SQLite/u);
    const retired = governor.getState(sessionId).foldedOrSuperseded.find(item => item.status === 'superseded');
    assert.ok(governor.recall(sessionId, { entryId: retired.archiveId }).found);
    assert.ok(governor.action({ action: 'restore', itemId: retired.id, sessionId }).ok);
    const restored = await governor.prepareRequest({ sessionId, messages: [old, next] });
    assert.match(restored.messages[0].content[0].text, /SQLite/u);
    assert.ok(governor.action({ action: 'drop', itemId: retired.id, sessionId }).ok);
    const dropped = await governor.prepareRequest({ sessionId, messages: [old, next] });
    assert.doesNotMatch(dropped.messages[0].content[0].text, /SQLite/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
