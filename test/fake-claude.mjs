// A stand-in for Anthropic's API: GET /v1/models/<id> and streamed POST /v1/messages. Each request takes
// the next reply from `replies`: { text } and/or { tools: [[name, input]] }, { blocks }, or { status, error }.
// Like the real API it refuses a wrong key, and a tool call left without its result.
import http from 'node:http';

export const CLAUDE_TEST_KEY = 'sk-ant-test-key-1234';

export async function startFakeClaude() {
  const fake = { replies: [], requests: [], url: '', close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
  let n = 0;
  const srv = http.createServer(async (req, res) => {
    const fail = (status, message) => res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' }).end(JSON.stringify({ type: 'error', error: { type: 'x', message } }));
    let body = '';
    for await (const d of req) body += d;
    if ((req.headers['x-api-key'] ?? req.headers.authorization) !== (req.headers['x-api-key'] ? '' : 'Bearer ') + CLAUDE_TEST_KEY) return fail(401, 'invalid x-api-key');
    if (req.url.startsWith('/v1/models/')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'model', id: req.url.split('/')[3].split('?')[0] }));
    const ask = JSON.parse(body);
    fake.requests.push(ask);
    for (const [i, m] of ask.messages.entries()) {
      if (m.role !== 'assistant') continue;
      const answered = Array.isArray(ask.messages[i + 1]?.content) ? ask.messages[i + 1].content.map((b) => b.tool_use_id) : [];
      for (const b of m.content) if (b.type === 'tool_use' && !answered.includes(b.id)) return fail(400, `tool_use ${b.id} has no tool_result`);
    }
    const reply = fake.replies.shift() ?? { text: 'OK.' };
    if (reply.status) return fail(reply.status, reply.error);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message: { id: `msg_${++n}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    let index = 0;
    const block = (start, ...deltas) => {
      send('content_block_start', { index, content_block: start });
      for (const delta of deltas) send('content_block_delta', { index, delta });
      send('content_block_stop', { index: index++ });
    };
    for (const b of reply.blocks ?? []) block(b); // blocks as they are
    if (!reply.blocks) block({ type: 'thinking', thinking: '', signature: '' }, { type: 'signature_delta', signature: `sig${n}` });
    if (reply.text) block({ type: 'text', text: '' }, ...reply.text.match(/[^]{1,12}/g).map((text) => ({ type: 'text_delta', text })));
    if (reply.hang) return; // still answering, until the page presses Stop
    for (const [name, input] of reply.tools ?? []) block({ type: 'tool_use', id: `toolu_${n}_${index}`, name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(input) });
    send('message_delta', { delta: { stop_reason: reply.stop ?? (reply.tools ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 5 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${srv.address().port}`;
  return fake;
}
