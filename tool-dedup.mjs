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

// Use a digest so command arguments and read options never become archive tags.
export function differentialKey(file, name, args) {
  const { file_path, filePath, path, TargetFile, ...options } = args;
  const parameters = file ? options : args;
  const identity = [file ? 'read' : name, file, Object.keys(parameters).sort().map(k => [k, parameters[k]])];
  return 'mdl:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function compact(text, size = 120) {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length <= size ? flat : flat.slice(0, size - 1) + '…';
}

function changedLines(before, after) {
  // Bound the alignment work even for unrelated large snapshots. Resync on
  // nearby lines so two distant edits don't pull the intervening file into the diff.
  const a = before.split(/\r?\n/u), b = after.split(/\r?\n/u);
  let i = 0, j = 0, added = 0, removed = 0, common = 0;
  const samples = [];
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) {
      common += a[i].length + 1;
      i++;
      j++;
      continue;
    }
    let del = a.length - i, ins = b.length - j;
    const offsets = new Map();
    for (let n = 0; n < 32 && i + n < a.length; n++) {
      if (!offsets.has(a[i + n])) offsets.set(a[i + n], n);
    }
    for (let n = 0; n < 32 && j + n < b.length && n < del + ins; n++) {
      const skip = offsets.get(b[j + n]);
      if (skip !== undefined && skip + n < del + ins) [del, ins] = [skip, n];
    }
    if (samples.length < 3) {
      if (ins) samples.push('+' + (j + 1) + ' ' + compact(b[j]));
      else samples.push('-' + (i + 1) + ' ' + compact(a[i]));
    }
    removed += del;
    added += ins;
    i += del;
    j += ins;
  }
  if (!added && !removed) return 'line endings changed';
  if (common < Math.max(before.length, after.length) * 0.6) {
    // Minified files and long prose may consist of just one line.
    let start = 0, end = 0;
    const limit = Math.min(before.length, after.length);
    while (start < limit && before[start] === after[start]) start++;
    while (end < limit - start && before.at(-1 - end) === after.at(-1 - end)) end++;
    if (start + end < Math.max(before.length, after.length) * 0.75) return;
    return 'changed at char ' + (start + 1) + ': ' + compact(after.slice(Math.max(0, start - 20), start + 100));
  }
  return '+' + added + '/-' + removed + ' lines changed: ' + samples.join(' | ');
}

function testReport(output) {
  const failures = new Set(), passes = new Set();
  let passed, failed;
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\x1b\[[0-9;]*m/gu, '').trim();
    if (line === '✖ failing tests:') continue;
    const suffix = /^(?!\d+\s)(\S+)\s+(FAILED|PASSED)(?:\s+\[.*\])?$/u.exec(line);
    const result = /^(not ok|ok)\s+\d+\s*-\s*(.+)$/iu.exec(line)
      ?? /^(FAIL(?:ED)?|PASS(?:ED)?|✖|✔|×|✓|❌|✅):?\s+(?!\d+\b|[:=])(\S.*)$/iu.exec(line)
      ?? (suffix && [line, suffix[2], suffix[1]]);
    if (result) {
      const name = result[2].replace(/\s+\([\d.]+m?s\)$|\s+-\s+(?:\w*Error|assert\b).*$/u, '');
      (/^(?:ok|pass(?:ed)?|✔|✓|✅)$/iu.test(result[1]) ? passes : failures).add(name);
      continue;
    }
    for (const m of line.matchAll(/\b(pass(?:ed)?|fail(?:ed|ures?)?)\s*[:=]?\s*(\d+)\b|\b(\d+)\s+(passed|failed|failures?)\b/giu)) {
      if (/^pass/iu.test(m[1] ?? m[4])) passed = Number(m[2] ?? m[3]);
      else failed = Number(m[2] ?? m[3]);
    }
  }
  if (passed === undefined && failed === undefined && !passes.size && !failures.size) return;
  return { failures, passes, passed: passed ?? passes.size, failed: failed ?? failures.size };
}

export function differentialSummary(before, after, shell, failed) {
  if (shell) {
    const current = testReport(after);
    const prior = current && testReport(before);
    if (prior && (!failed || current.failed)) {
      const newlyFailed = [...current.failures].filter(name => !prior.failures.has(name));
      const fixed = [...prior.failures].filter(name => !current.failures.has(name) &&
        (current.passes.has(name) || (!current.failed && current.passed === prior.passed + prior.failed)));
      const parts = [current.passed + ' passed, ' + current.failed + ' failed'];
      if (newlyFailed.length) parts.push('newly failed: ' + compact(newlyFailed.join(', ')));
      if (fixed.length) parts.push('newly fixed: ' + compact(fixed.join(', ')));
      return parts.join(' | ');
    }
  }
  if (failed) return;
  if (before === after) return shell ? 'unchanged from earlier run' : 'unchanged from earlier read';
  return changedLines(before, after);
}

export function deduplicateToolResults(messages, options) {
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
          // MDL already handled these, including any decision to keep the
          // original when the archive could not confirm a durable write.
          if (options?.mdl && (/^(read|read_file)$/u.test(call.name) || shellTools.test(call.name))) return;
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
