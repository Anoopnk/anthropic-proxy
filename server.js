#!/usr/bin/env node
// anthropic-proxy — a lightweight mediator between Claude Code (Anthropic Messages
// API) and any OpenAI-compatible /chat/completions endpoint.
//
// Zero dependencies. Run with:  node server.js
//
// Claude Code  ──Anthropic /v1/messages──▶  [this proxy]  ──OpenAI /chat/completions──▶  upstream
//              ◀──Anthropic SSE / JSON─────                ◀──OpenAI SSE / JSON──────────
//
// Configure with env vars (see .env.example / README.md). The only one you usually
// need is UPSTREAM_URL.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Load a .env sitting next to this file, if present (Node >=20.12 / 21.7).
// Values already set in the real environment take precedence.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile?.(path.join(__dirname, '.env')); } catch { /* no .env — fine */ }

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const cfg = {
  // Base URL of the OpenAI-compatible API, e.g. https://api.openai.com/v1,
  // http://localhost:11434/v1 (Ollama), http://localhost:1234/v1 (LM Studio),
  // https://openrouter.ai/api/v1, etc. A full /chat/completions URL also works.
  upstreamUrl: (process.env.UPSTREAM_URL || 'http://localhost:11434/v1').replace(/\/+$/, ''),
  // Key sent upstream as `Authorization: Bearer <key>`. Optional for local servers.
  apiKey: process.env.UPSTREAM_API_KEY || process.env.OPENAI_API_KEY || '',
  port: parseInt(process.env.PORT || '9741', 10),
  host: process.env.HOST || '127.0.0.1',
  // Model routing. MODEL overrides every request. Otherwise BIG_MODEL handles
  // opus/sonnet, SMALL_MODEL handles haiku (Claude Code's cheap background model).
  // If none are set, the incoming model name is passed through unchanged.
  model: process.env.MODEL || '',
  bigModel: process.env.BIG_MODEL || '',
  smallModel: process.env.SMALL_MODEL || '',
  // Optional ceiling for max_tokens (some upstreams reject Claude Code's large values).
  maxTokensCap: parseInt(process.env.MAX_TOKENS || '0', 10),
  // When true, dump every request's Anthropic input + translated OpenAI output
  // to logs/payloads/ for later inspection. Upstream errors are always dumped.
  dump: /^(1|true|yes)$/i.test(process.env.DUMP || ''),
  debug: /^(1|true|yes)$/i.test(process.env.DEBUG || ''),
};

function chatCompletionsUrl() {
  return cfg.upstreamUrl.endsWith('/chat/completions')
    ? cfg.upstreamUrl
    : `${cfg.upstreamUrl}/chat/completions`;
}

function mapModel(anthropicModel) {
  if (cfg.model) return cfg.model;
  const m = (anthropicModel || '').toLowerCase();
  if (/haiku/.test(m) && cfg.smallModel) return cfg.smallModel;
  if (/(opus|sonnet)/.test(m) && cfg.bigModel) return cfg.bigModel;
  if (cfg.bigModel) return cfg.bigModel;
  return anthropicModel; // passthrough
}

function log(...args) {
  if (cfg.debug) console.error(new Date().toISOString(), '[proxy]', ...args);
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

// ---------------------------------------------------------------------------
// Payload dumping (for debugging real Claude Code requests)
// ---------------------------------------------------------------------------

const DUMP_DIR = path.join(__dirname, 'logs');
let dumpSeq = 0;

function safeWrite(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  } catch (e) {
    log('dump write failed:', e.message);
  }
}

// Enabled by DUMP=1 — one file per request with both the Anthropic input and
// the translated OpenAI payload, so a real request can be inspected/replayed.
function dumpPayload(anthropicBody, openaiReq) {
  if (!cfg.dump) return;
  dumpSeq += 1;
  const name = `req-${String(dumpSeq).padStart(4, '0')}-${openaiReq.stream ? 'stream' : 'json'}.json`;
  safeWrite(path.join(DUMP_DIR, 'payloads', name), {
    time: new Date().toISOString(),
    anthropicRequest: anthropicBody,
    openaiRequest: openaiReq,
  });
  log(`dumped payload -> logs/payloads/${name}`);
}

// Always written when the upstream returns a non-2xx, regardless of DUMP.
function dumpUpstreamError({ status, errText, anthropicBody, openaiReq }) {
  let parsed; try { parsed = JSON.parse(errText); } catch { parsed = errText; }
  safeWrite(path.join(DUMP_DIR, 'last-upstream-error.json'), {
    time: new Date().toISOString(),
    upstreamStatus: status,
    upstreamError: parsed,
    anthropicRequest: anthropicBody,
    openaiRequest: openaiReq,
  });
  log('wrote logs/last-upstream-error.json');
}

// ---------------------------------------------------------------------------
// Request translation: Anthropic /v1/messages  ->  OpenAI /chat/completions
// ---------------------------------------------------------------------------

function flattenToolResultContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b.type === 'text') return b.text;
        if (b.type === 'image') return '[image]';
        return JSON.stringify(b);
      })
      .join('\n');
  }
  return JSON.stringify(content);
}

function imageBlockToUrl(block) {
  const src = block.source || {};
  if (src.type === 'base64') return `data:${src.media_type};base64,${src.data}`;
  if (src.type === 'url') return src.url;
  return null;
}

function anthropicToolChoice(tc) {
  if (!tc) return undefined;
  switch (tc.type) {
    case 'auto': return 'auto';
    case 'any': return 'required';
    case 'none': return 'none';
    case 'tool': return { type: 'function', function: { name: tc.name } };
    default: return 'auto';
  }
}

function systemText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === 'string' ? b : b.type === 'text' ? b.text : '')).join('\n');
  }
  return '';
}

function anthropicToOpenAIRequest(body, { stream }) {
  const messages = [];
  // Most OpenAI chat templates allow a system message only at the very start.
  // Claude Code, however, injects <system-reminder> notes as system-role messages
  // mid-conversation. Fold leading system content into one system message, and
  // turn any later system message into a user turn so the template doesn't reject
  // it with "System message must be at the beginning."
  let seenNonSystem = false;
  const addSystem = (text) => {
    if (!text) return;
    if (!seenNonSystem) {
      if (messages.length && messages[0].role === 'system') messages[0].content += '\n\n' + text;
      else messages.unshift({ role: 'system', content: text });
    } else {
      messages.push({ role: 'user', content: `<system-reminder>\n${text}\n</system-reminder>` });
    }
  };

  // Top-level system field -> leading system message.
  addSystem(systemText(body.system));

  for (const msg of body.messages || []) {
    if (msg.role === 'system') {
      addSystem(systemText(msg.content));
      continue;
    }
    if (typeof msg.content === 'string') {
      seenNonSystem = true;
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }
    seenNonSystem = true;
    const blocks = Array.isArray(msg.content) ? msg.content : [];

    if (msg.role === 'user') {
      const parts = [];
      const toolMessages = [];
      for (const b of blocks) {
        if (b.type === 'text') parts.push({ type: 'text', text: b.text });
        else if (b.type === 'image') {
          const url = imageBlockToUrl(b);
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        } else if (b.type === 'tool_result') {
          // OpenAI tool results are their own message and must follow the
          // assistant tool_calls; emit them before any fresh user text.
          toolMessages.push({
            role: 'tool',
            tool_call_id: b.tool_use_id,
            content: flattenToolResultContent(b.content),
          });
        }
      }
      for (const tm of toolMessages) messages.push(tm);
      if (parts.length) {
        const onlyText = parts.every((p) => p.type === 'text');
        messages.push({ role: 'user', content: onlyText ? parts.map((p) => p.text).join('') : parts });
      }
    } else if (msg.role === 'assistant') {
      let text = '';
      const toolCalls = [];
      for (const b of blocks) {
        if (b.type === 'text') text += b.text;
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
          });
        }
      }
      const out = { role: 'assistant', content: text || (toolCalls.length ? null : '') };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
    }
  }

  const oai = { model: mapModel(body.model), messages, stream: !!stream };

  let maxTokens = body.max_tokens;
  if (cfg.maxTokensCap > 0) maxTokens = Math.min(maxTokens || cfg.maxTokensCap, cfg.maxTokensCap);
  if (maxTokens) oai.max_tokens = maxTokens;

  if (typeof body.temperature === 'number') oai.temperature = body.temperature;
  if (typeof body.top_p === 'number') oai.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) oai.stop = body.stop_sequences;

  if (Array.isArray(body.tools) && body.tools.length) {
    oai.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
    const tc = anthropicToolChoice(body.tool_choice);
    if (tc !== undefined) oai.tool_choice = tc;
  }

  if (stream) oai.stream_options = { include_usage: true };
  return oai;
}

// ---------------------------------------------------------------------------
// Response translation: OpenAI -> Anthropic (non-streaming)
// ---------------------------------------------------------------------------

function mapStopReason(finishReason) {
  switch (finishReason) {
    case 'length': return 'max_tokens';
    case 'tool_calls':
    case 'function_call': return 'tool_use';
    case 'stop':
    case 'content_filter':
    default: return 'end_turn';
  }
}

function safeParseArgs(argStr) {
  try { return JSON.parse(argStr || '{}'); } catch { return {}; }
}

function openaiToAnthropicResponse(oai, originalModel) {
  const choice = (oai.choices && oai.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      content.push({
        type: 'tool_use',
        id: tc.id || newId('toolu'),
        name: tc.function?.name || '',
        input: safeParseArgs(tc.function?.arguments),
      });
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const usage = oai.usage || {};
  return {
    id: oai.id ? `msg_${oai.id}` : newId('msg'),
    type: 'message',
    role: 'assistant',
    model: originalModel,
    content,
    stop_reason: mapStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Streaming translation: OpenAI SSE -> Anthropic SSE
// ---------------------------------------------------------------------------

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function streamOpenAIToAnthropic(upstreamBody, res, originalModel) {
  const messageId = newId('msg');

  sendEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: originalModel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
  sendEvent(res, 'ping', { type: 'ping' });

  // Anthropic content blocks are sequential — exactly one is open at a time.
  // `current` tracks it; OpenAI's per-call tool index is renumbered into the
  // global Anthropic block index.
  let current = null; // { kind:'text'|'tool', index, oaiIndex? }
  let nextIndex = 0;
  let finishReason = null;
  const usage = { input_tokens: 0, output_tokens: 0 };

  const closeCurrent = () => {
    if (current) {
      sendEvent(res, 'content_block_stop', { type: 'content_block_stop', index: current.index });
      current = null;
    }
  };

  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '' || data === '[DONE]') continue;

      let chunk;
      try { chunk = JSON.parse(data); } catch { continue; }

      if (chunk.usage) {
        usage.input_tokens = chunk.usage.prompt_tokens ?? usage.input_tokens;
        usage.output_tokens = chunk.usage.completion_tokens ?? usage.output_tokens;
      }

      const choice = chunk.choices && chunk.choices[0];
      if (!choice) continue;
      const delta = choice.delta || {};

      // Text delta
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (!current || current.kind !== 'text') {
          closeCurrent();
          current = { kind: 'text', index: nextIndex++ };
          sendEvent(res, 'content_block_start', {
            type: 'content_block_start',
            index: current.index,
            content_block: { type: 'text', text: '' },
          });
        }
        sendEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: current.index,
          delta: { type: 'text_delta', text: delta.content },
        });
      }

      // Tool-call deltas
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const oaiIndex = tc.index ?? 0;
          if (!current || current.kind !== 'tool' || current.oaiIndex !== oaiIndex) {
            closeCurrent();
            current = { kind: 'tool', index: nextIndex++, oaiIndex };
            sendEvent(res, 'content_block_start', {
              type: 'content_block_start',
              index: current.index,
              content_block: {
                type: 'tool_use',
                id: tc.id || newId('toolu'),
                name: tc.function?.name || '',
                input: {},
              },
            });
          }
          const argFrag = tc.function?.arguments;
          if (typeof argFrag === 'string' && argFrag.length > 0) {
            sendEvent(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: current.index,
              delta: { type: 'input_json_delta', partial_json: argFrag },
            });
          }
        }
      }

      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }

  closeCurrent();
  sendEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: mapStopReason(finishReason), stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  sendEvent(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function anthropicError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

function estimateTokens(body) {
  let text = '';
  if (body.system) text += typeof body.system === 'string' ? body.system : JSON.stringify(body.system);
  text += JSON.stringify(body.messages || []);
  if (body.tools) text += JSON.stringify(body.tools);
  return Math.max(1, Math.ceil(text.length / 4));
}

async function forwardToUpstream(openaiReq) {
  return fetch(chatCompletionsUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify(openaiReq),
  });
}

async function handleMessages(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw); } catch {
    return anthropicError(res, 400, 'invalid_request_error', 'Invalid JSON body');
  }

  const wantStream = !!body.stream;
  const originalModel = body.model;
  const openaiReq = anthropicToOpenAIRequest(body, { stream: wantStream });
  log(`${originalModel} -> ${openaiReq.model} (stream=${wantStream}, msgs=${openaiReq.messages.length})`);
  dumpPayload(body, openaiReq);

  let upstream;
  try {
    upstream = await forwardToUpstream(openaiReq);
  } catch (err) {
    log('upstream fetch failed:', err.message);
    return anthropicError(res, 502, 'api_error', `Upstream request failed: ${err.message}`);
  }

  if (!upstream.ok) {
    const errText = await upstream.text().catch(() => '');
    log('upstream error', upstream.status, errText.slice(0, 500));
    dumpUpstreamError({ status: upstream.status, errText, anthropicBody: body, openaiReq });
    return anthropicError(res, upstream.status, 'api_error', `Upstream ${upstream.status}: ${errText.slice(0, 1000)}`);
  }

  if (wantStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const onClose = () => upstream.body?.cancel?.().catch(() => {});
    res.on('close', onClose);
    try {
      await streamOpenAIToAnthropic(upstream.body, res, originalModel);
    } catch (err) {
      log('stream error:', err.message);
      try { sendEvent(res, 'error', { type: 'error', error: { type: 'api_error', message: err.message } }); } catch {}
      res.end();
    } finally {
      res.off('close', onClose);
    }
    return;
  }

  let oai;
  try { oai = await upstream.json(); } catch (err) {
    return anthropicError(res, 502, 'api_error', `Bad upstream JSON: ${err.message}`);
  }
  sendJson(res, 200, openaiToAnthropicResponse(oai, originalModel));
}

async function handleCountTokens(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw); } catch {
    return anthropicError(res, 400, 'invalid_request_error', 'Invalid JSON body');
  }
  sendJson(res, 200, { input_tokens: estimateTokens(body) });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;

    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      return sendJson(res, 200, { status: 'ok', upstream: chatCompletionsUrl() });
    }
    if (req.method === 'POST' && path === '/v1/messages') {
      return await handleMessages(req, res);
    }
    if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
      return await handleCountTokens(req, res);
    }
    return anthropicError(res, 404, 'not_found_error', `No route for ${req.method} ${path}`);
  } catch (err) {
    log('unhandled error:', err.stack || err.message);
    if (!res.headersSent) anthropicError(res, 500, 'api_error', err.message);
    else res.end();
  }
});

server.listen(cfg.port, cfg.host, () => {
  console.error(`anthropic-proxy listening on http://${cfg.host}:${cfg.port}`);
  console.error(`  -> forwarding to ${chatCompletionsUrl()}`);
  console.error(`  -> point Claude Code at it with:  ANTHROPIC_BASE_URL=http://${cfg.host}:${cfg.port}`);
  if (cfg.model) console.error(`  -> model override: all -> ${cfg.model}`);
  else if (cfg.bigModel || cfg.smallModel) console.error(`  -> model map: big=${cfg.bigModel || '(passthrough)'} small=${cfg.smallModel || '(passthrough)'}`);
});
