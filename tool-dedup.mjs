import { createHash } from 'node:crypto';

const readTools = /^(?:read|read_file|list_files|list_directory|ls)$/u;
const shellTools = /^(?:bash|pwsh|terminal|exec_command)$/u;
const simpleStatus = /^git[ \t]+status(?:[ \t]+(?:--short|--porcelain(?:=v[12])?|-s|-b|--branch|--untracked-files(?:=(?:no|normal|all))?))*$/u;
const simpleRead = /^(?:(?:ls|dir|Get-ChildItem)(?:[ \t]+(?:-[aAlFhlR]+|[\w./:\\-]+))*|(?:cat|Get-Content)[ \t]+[\w./:\\-]+)$/iu;
const errorText = /(?:^|\n)\s*(?:\[DSH 工具执行失败\]|(?:error|fatal|exception|traceback)(?:\s|:|$)|permission denied|拒绝访问|错误[：:]|报错[：:])|(?:exit(?:ed with)? (?:code|status)\s*[:=]?\s*[1-9])/iu;

const keyCache = new WeakMap();
const hashCache = new WeakMap();

function readKey(call) {
  const cached = keyCache.get(call);
  if (cached && cached.name === call.name && cached.args === call.arguments) return cached.key;
  const key = computeReadKey(call);
  if (typeof call.arguments === 'string') keyCache.set(call, { name: call.name, args: call.arguments, key });
  return key;
}

function computeReadKey(call) {
  const args = JSON.parse(call.arguments ?? '{}');
  if (shellTools.test(call.name)) {
    const command = args.command?.trim();
    return typeof command === 'string' && (simpleStatus.test(command) || simpleRead.test(command))
      ? JSON.stringify([call.name, args]) : undefined;
  }
  if (readTools.test(call.name)) return JSON.stringify([call.name, args]);
}

function outputHash(message) {
  const cached = hashCache.get(message);
  if (cached && cached.parts.length === message.content.length &&
      message.content.every((block, i) => block.text === cached.parts[i])) return cached.hash;
  const parts = message.content.map(block => block.text);
  const output = parts.join('\n');
  const hash = output.length >= 1500 && [...output].length >= 1500 && !errorText.test(output)
    ? createHash('sha256').update(output).digest('hex') : undefined;
  hashCache.set(message, { parts, hash });
  return hash;
}

export function deduplicateToolResults(messages) {
  // Request-local index. An unknown or mutating call starts a fresh epoch.
  try {
    const calls = new Map();
    const seen = new Map();
    let generation = 0;
    let changed = false;
    const result = messages.map(message => {
      if (message.role === 'assistant') {
        const batch = message.content.filter(block => block.type === 'tool-call');
        const keys = batch.map(call => {
          try { return readKey(call); } catch { return undefined; }
        });
        if (keys.some(key => !key)) {
          generation++;
          seen.clear();
          return message;
        }
        batch.forEach((call, index) => calls.set(call.id, { key: keys[index], generation }));
        return message;
      }
      const call = calls.get(message.toolCallId);
      if (message.role !== 'tool' || !call || call.generation !== generation ||
          message.isError || message.error || !message.content.every(block => block.type === 'text' && typeof block.text === 'string')) return message;
      const hash = outputHash(message);
      if (!hash) return message;
      const first = seen.get(call.key);
      if (first?.hash !== hash) {
        seen.set(call.key, { hash, id: message.toolCallId });
        return message;
      }
      changed = true;
      return { ...message, content: [{ type: 'text', text: `[只读结果与本会话调用 ${first.id} 相同，省略重复原文]` }] };
    });
    return changed ? result : messages;
  } catch {
    return messages;
  }
}
