# anthropic-proxy

A lightweight, **zero-dependency** proxy that lets [Claude Code](https://docs.claude.com/en/docs/claude-code) talk to any **OpenAI-compatible** chat endpoint (OpenAI, OpenRouter, Groq, Together, vLLM, Ollama, LM Studio, …).

It accepts Anthropic Messages API requests on `/v1/messages`, translates them to OpenAI `/chat/completions`, forwards to an upstream you choose via an env var, and translates the response (including streaming) back into Anthropic format.

```
Claude Code ──Anthropic /v1/messages──▶ anthropic-proxy ──OpenAI /chat/completions──▶ upstream
            ◀──Anthropic SSE / JSON─────                ◀──OpenAI SSE / JSON──────────
```

## Requirements

- Node.js ≥ 18 (uses the built-in `fetch` and web streams). No packages to install.

## Quick start

```bash
# 1. Point at your upstream and (optionally) provide a key + model.
export UPSTREAM_URL=https://api.openai.com/v1
export UPSTREAM_API_KEY=sk-...
export MODEL=gpt-4o          # optional: force every request to one model

# 2. Run the proxy.
node server.js
# anthropic-proxy listening on http://127.0.0.1:9741

# 3. In another terminal, point Claude Code at it.
export ANTHROPIC_BASE_URL=http://127.0.0.1:9741
export ANTHROPIC_API_KEY=dummy   # required by Claude Code; not forwarded upstream
claude
```

### Examples

Local model via Ollama:

```bash
UPSTREAM_URL=http://localhost:11434/v1 MODEL=qwen2.5-coder:32b node server.js
```

OpenRouter, splitting big/small models:

```bash
UPSTREAM_URL=https://openrouter.ai/api/v1 \
UPSTREAM_API_KEY=$OPENROUTER_KEY \
BIG_MODEL=anthropic/claude-3.5-sonnet \
SMALL_MODEL=anthropic/claude-3.5-haiku \
node server.js
```

## Running as a background process

`scripts/dev.sh` manages the proxy as a daemon, tracked by a `.proxy.pid` file with access logs in `logs/proxy.log`:

```bash
scripts/dev.sh start      # start in the background (reads .env, enables DEBUG access logs)
scripts/dev.sh status     # is it running? on what pid/port?
scripts/dev.sh logs       # tail -f the access log
scripts/dev.sh restart    # stop (graceful, then SIGKILL) and start again
scripts/dev.sh stop       # stop and remove the pid file
```

It loads configuration from a `.env` file (copy `.env.example` to `.env`) just like `node server.js` does.

## Configuration

All configuration is via environment variables (see `.env.example`):

| Variable | Default | Description |
|---|---|---|
| `UPSTREAM_URL` | `http://localhost:11434/v1` | Base URL of the OpenAI-compatible API. A full `/chat/completions` URL also works. |
| `UPSTREAM_API_KEY` | — | Bearer token sent upstream. `OPENAI_API_KEY` is accepted as a fallback. Optional for local servers. |
| `HOST` | `127.0.0.1` | Listen address. |
| `PORT` | `9741` | Listen port. |
| `MODEL` | — | Override **every** request with this model name. |
| `BIG_MODEL` | — | Model for `*opus*` / `*sonnet*` requests. |
| `SMALL_MODEL` | — | Model for `*haiku*` requests (Claude Code's background tasks). |
| `MAX_TOKENS` | `0` | Clamp `max_tokens` to this ceiling (`0` = no clamp). Useful when an upstream rejects large values. |
| `DEBUG` | — | Set to `1`/`true` for verbose logging to stderr. |
| `DUMP` | — | Set to `1`/`true` to write each request's payload to `logs/payloads/req-NNNN.json` (Anthropic input + translated OpenAI output). Upstream errors are always written to `logs/last-upstream-error.json`. |

If no model variables are set, the incoming Anthropic model name is passed through unchanged.

## What it translates

- **System prompt** — Anthropic `system` (string or text-block array) → leading OpenAI `system` message.
- **Messages & content blocks** — text, base64/URL images, and the tool round-trip.
- **Tools** — Anthropic `tools[].input_schema` → OpenAI `tools[].function.parameters`; `tool_use` ↔ `tool_calls`; `tool_result` → `role: "tool"` messages.
- **tool_choice** — `auto`/`any`/`tool`/`none` → `auto`/`required`/`{function}`/`none`.
- **Responses** — text + tool calls, `finish_reason` → `stop_reason`, and `usage` token counts.
- **Streaming (SSE)** — OpenAI delta chunks → the full ordered Anthropic event stream (`message_start` → `content_block_*` → `message_delta` → `message_stop`), with correct content-block index renumbering for mixed text + tool-call responses.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/messages` | Main Messages API endpoint (streaming and non-streaming). |
| `POST` | `/v1/messages/count_tokens` | Token estimate (OpenAI endpoints have no token-count API, so this returns a `chars/4` heuristic). |
| `GET` | `/` or `/health` | Health check. |

## Notes & limitations

- `count_tokens` is an estimate, not exact — it only needs to give Claude Code a plausible budget.
- Anthropic-only fields (`top_k`, `metadata`, `thinking`, `cache_control`) are dropped — OpenAI has no equivalent.
- Extended "thinking"/reasoning content from upstream is not mapped back into Anthropic thinking blocks.
- The proxy does not authenticate clients; bind it to `127.0.0.1` (the default) or put it behind your own auth if exposing it.

## License

MIT
