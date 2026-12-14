const indexes = new WeakMap();
const emptyIndex = new Map();

function retiredIndex(state) {
  const items = state?.foldedOrSuperseded;
  if (!items?.length) return emptyIndex;
  const cached = indexes.get(items);
  // A restore, replacement or in-place edit can leave the array length unchanged.
  if (cached && cached.signature.length === items.length && items.every((item, i) => {
    const prev = cached.signature[i];
    return prev.status === item.status && prev.archiveId === item.archiveId && prev.id === item.id &&
      prev.text === item.text && prev.sourceLine === item.meta?.sourceLine;
  })) return cached.retired;

  const retired = new Map();
  const signature = [];
  for (const item of items) {
    signature.push({ status: item.status, archiveId: item.archiveId, id: item.id, text: item.text, sourceLine: item.meta?.sourceLine });
    if (!['dropped', 'superseded'].includes(item.status) || !item.archiveId) continue;
    const source = item.meta?.sourceLine ?? item.text?.replace(/^当前目标：/u, '');
    if (!source || /[\r\n]/u.test(source)) continue;
    const marker = `[已废止并归档: ${item.archiveId}，以当前活跃简报为准，可用 context_recall 查回]`;
    retired.set(source.trim(), marker);
    retired.set(`- [${item.id}] ${item.text}`, marker);
    retired.set(`- [${item.id}][PIN] ${item.text}`, marker);
  }
  indexes.set(items, { signature, retired });
  return retired;
}

function projectText(text, retired) {
  return text.replace(/[^\r\n]+/gu, line => {
    const normalized = line.trim();
    const statement = normalized.replace(/^[-*] \[[-\w]+\](?:\[PIN\])? /u, '').replace(/^当前目标：/u, '');
    return retired.get(normalized) ?? retired.get(statement) ?? line;
  });
}

export function visibleBriefItem(state) {
  const retired = retiredIndex(state);
  return item => !retired.size || typeof item.text !== 'string' || projectText(item.text, retired) === item.text;
}

/** Project retired facts out of the request without mutating durable messages. */
export function retireHistory(messages, state) {
  const retired = retiredIndex(state);
  if (!retired.size) return messages;
  let changed = false;
  const projected = messages.map(message => {
    if (!['user', 'assistant'].includes(message.role)) return message;
    if (message.source?.kind === 'skill-invocation') return message;
    let changedBlock = false;
    const content = message.content.map(block => {
      if (block.type !== 'text' || typeof block.text !== 'string') return block;
      const text = projectText(block.text, retired);
      if (text === block.text) return block;
      changed = changedBlock = true;
      return { ...block, text };
    });
    return changedBlock ? { ...message, content } : message;
  });
  return changed ? projected : messages;
}
