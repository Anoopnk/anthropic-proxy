// Self-contained smoke test: mock OpenAI upstream + proxy + Anthropic-style client.
// Run: node smoke-test.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';

const UPSTREAM_PORT = 9911;
const PROXY_PORT = 9912;
let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

// ---- Mock OpenAI upstream ----
const upstream = http.createServer(async (req, res) => {
  const raw = await new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });
  const body = JSON.parse(raw);
  globalThis.__lastUpstreamReq = body;

  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
      { choices: [{ index: 0, delta: { content: 'Let me check.' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } },
    ];
    for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-xyz', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello there!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    }));
  }
});

function post(port, path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString() })); });
    req.on('error', reject); req.write(data); req.end();
  });
}

await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

const proxy = spawn('node', ['server.js'], {
  env: { ...process.env, UPSTREAM_URL: `http://127.0.0.1:${UPSTREAM_PORT}/v1`, PORT: String(PROXY_PORT), HOST: '127.0.0.1', MODEL: 'mock-model' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
await new Promise((r) => setTimeout(r, 600));

try {
  // ---- Non-streaming ----
  const r1 = await post(PROXY_PORT, '/v1/messages', {
    model: 'claude-opus-4-8', max_tokens: 100,
    system: 'You are helpful.',
    messages: [{ role: 'user', content: 'Hi' }],
  });
  const m1 = JSON.parse(r1.text);
  ok(r1.status === 200, 'non-stream: 200');
  ok(m1.type === 'message' && m1.role === 'assistant', 'non-stream: envelope');
  ok(m1.model === 'claude-opus-4-8', 'non-stream: echoes original model');
  ok(m1.content[0].type === 'text' && m1.content[0].text === 'Hello there!', 'non-stream: text content');
  ok(m1.stop_reason === 'end_turn', 'non-stream: stop_reason mapped');
  ok(m1.usage.input_tokens === 10 && m1.usage.output_tokens === 3, 'non-stream: usage mapped');
  ok(globalThis.__lastUpstreamReq.model === 'mock-model', 'non-stream: model override applied upstream');
  ok(globalThis.__lastUpstreamReq.messages[0].role === 'system', 'non-stream: system -> system message');

  // ---- Tool round-trip request translation ----
  const r2 = await post(PROXY_PORT, '/v1/messages', {
    model: 'claude-opus-4-8', max_tokens: 100,
    tools: [{ name: 'get_weather', description: 'w', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
    tool_choice: { type: 'any' },
    messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' }] },
    ],
  });
  JSON.parse(r2.text); // ensure valid
  const u2 = globalThis.__lastUpstreamReq;
  ok(u2.tools[0].type === 'function' && u2.tools[0].function.name === 'get_weather', 'tools -> function wrapper');
  ok(u2.tool_choice === 'required', 'tool_choice any -> required');
  const asst = u2.messages.find((m) => m.role === 'assistant');
  ok(asst.tool_calls[0].function.arguments === '{"city":"Paris"}', 'tool_use -> tool_calls (args as JSON string)');
  const toolMsg = u2.messages.find((m) => m.role === 'tool');
  ok(toolMsg && toolMsg.tool_call_id === 'call_1' && toolMsg.content === 'sunny', 'tool_result -> role:tool message');

  // ---- Streaming ----
  const events = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'weather in Paris?' }] });
    const req = http.request({ port: PROXY_PORT, path: '/v1/messages', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let buf = ''; const evs = [];
      res.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = {}; for (const line of block.split('\n')) { if (line.startsWith('event:')) ev.event = line.slice(6).trim(); if (line.startsWith('data:')) ev.data = JSON.parse(line.slice(5).trim()); }
          if (ev.event) evs.push(ev);
        }
      });
      res.on('end', () => resolve(evs));
    });
    req.on('error', reject); req.write(data); req.end();
  });

  const names = events.map((e) => e.event);
  ok(names[0] === 'message_start', 'stream: starts with message_start');
  ok(names[names.length - 1] === 'message_stop', 'stream: ends with message_stop');
  // Text block at index 0, tool block at index 1 (renumbered, no collision)
  const starts = events.filter((e) => e.event === 'content_block_start');
  ok(starts[0].data.index === 0 && starts[0].data.content_block.type === 'text', 'stream: text block at index 0');
  ok(starts[1].data.index === 1 && starts[1].data.content_block.type === 'tool_use' && starts[1].data.content_block.name === 'get_weather', 'stream: tool block at index 1');
  const textDeltas = events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('');
  ok(textDeltas === 'Let me check.', 'stream: text deltas reassemble');
  const jsonDeltas = events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
  ok(jsonDeltas === '{"city":"Paris"}', 'stream: input_json_delta fragments reassemble');
  const stops = events.filter((e) => e.event === 'content_block_stop').map((e) => e.data.index);
  ok(stops.includes(0) && stops.includes(1), 'stream: both blocks stopped');
  const md = events.find((e) => e.event === 'message_delta');
  ok(md.data.delta.stop_reason === 'tool_use', 'stream: stop_reason tool_use');
  ok(md.data.usage.output_tokens === 7, 'stream: usage from include_usage chunk');

  // ---- count_tokens ----
  const r3 = await post(PROXY_PORT, '/v1/messages/count_tokens', { model: 'claude-opus-4-8', messages: [{ role: 'user', content: 'hello world' }] });
  const m3 = JSON.parse(r3.text);
  ok(r3.status === 200 && typeof m3.input_tokens === 'number' && m3.input_tokens > 0, 'count_tokens: returns integer');
} finally {
  proxy.kill();
  upstream.close();
}

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
