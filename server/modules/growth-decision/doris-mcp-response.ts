// A stream may continue sending keepalives after our JSON-RPC reply.
export async function readMcpEvent(
  response: Response,
  id: unknown,
): Promise<unknown> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done) buffer += '\n\n';
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (line.startsWith('data:'))
          data.push(line.slice(5).replace(/^ /, ''));
        if (line || !data.length) continue;
        const raw = data.join('\n').trim();
        data.length = 0;
        if (!raw || raw === '[DONE]') continue;
        const reply = JSON.parse(raw);
        if (reply && reply.id === id && ('result' in reply || 'error' in reply))
          return reply;
      }
      if (done) throw new Error('Doris MCP 连接中断，未收到本次查询结果');
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
