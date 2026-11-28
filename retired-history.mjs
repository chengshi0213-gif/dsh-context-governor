/** Project retired facts out of the request without mutating durable messages. */
export function retireHistory(messages, state) {
  const retired = new Map();
  for (const item of state?.foldedOrSuperseded ?? []) {
    if (!['dropped', 'superseded'].includes(item.status) || !item.archiveId) continue;
    const source = item.meta?.sourceLine ?? item.text?.replace(/^当前目标：/u, '');
    if (!source || /[\r\n]/u.test(source)) continue;
    const marker = `[已废止并归档: ${item.archiveId}，以当前活跃简报为准，可用 context_recall 查回]`;
    retired.set(source.trim(), marker);
    retired.set(`- [${item.id}] ${item.text}`, marker);
    retired.set(`- [${item.id}][PIN] ${item.text}`, marker);
  }
  if (!retired.size) return messages;
  let changed = false;
  const projected = messages.map(message => {
    if (!['user', 'assistant'].includes(message.role)) return message;
    if (message.source?.kind === 'skill-invocation') return message;
    let changedBlock = false;
    const content = message.content.map(block => {
      if (block.type !== 'text' || typeof block.text !== 'string') return block;
      const text = block.text.replace(/[^\r\n]+/gu, line => {
        const normalized = line.trim();
        const statement = normalized.replace(/^[-*] \[[-\w]+\](?:\[PIN\])? /u, '').replace(/^当前目标：/u, '');
        return retired.get(normalized) ?? retired.get(statement) ?? line;
      });
      if (text === block.text) return block;
      changed = changedBlock = true;
      return { ...block, text };
    });
    return changedBlock ? { ...message, content } : message;
  });
  return changed ? projected : messages;
}
