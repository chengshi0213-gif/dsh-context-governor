import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deduplicateToolResults } from '../tool-dedup.mjs';

const long = ('订单接口配置采用 HTTPS，部署前请确认回调地址。\n').repeat(90);
function call(id, name = 'read', args = { file_path: 'src/orders.md' }, output = long, extra = {}) {
  return [
    { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: output }], ...extra },
  ];
}

test('大只读回执在同一请求内去重，其他会话首份和原文保留', () => {
  const history = [...call('one'), ...call('two')];
  assert.match(deduplicateToolResults(history).at(-1).content[0].text, /本会话调用 one/u);
  assert.equal(history.at(-1).content[0].text, long);
  const another = call('new-session');
  assert.equal(deduplicateToolResults(another), another);
});

test('写操作清空旧索引，测试、错误、短输出和混合媒体原样传递', () => {
  const cases = [
    [...call('one'), ...call('edit', 'edit'), ...call('three')],
    [...call('one', 'pwsh', { command: 'npm test' }), ...call('two', 'pwsh', { command: 'npm test' })],
    [...call('one', 'read', undefined, '测试失败：连接超时\n' + long, { isError: true }),
      ...call('two', 'read', undefined, '测试失败：连接超时\n' + long, { isError: true })],
    [...call('one', 'read', undefined, 'Error: 无法访问文件\n' + long), ...call('two', 'read', undefined, 'Error: 无法访问文件\n' + long)],
    [...call('one', 'read', undefined, '订单接口'), ...call('two', 'read', undefined, '订单接口')],
    [...call('one', 'read', undefined, long, { content: [{ type: 'text', text: long }, { type: 'image' }] }),
      ...call('two', 'read', undefined, long, { content: [{ type: 'text', text: long }, { type: 'image' }] })],
  ];
  for (const history of cases) assert.equal(deduplicateToolResults(history), history);
  const status = [...call('one', 'pwsh', { command: 'git status --short' }), ...call('two', 'pwsh', { command: 'git status --short' })];
  assert.match(deduplicateToolResults(status).at(-1).content[0].text, /本会话调用 one/u);
});
