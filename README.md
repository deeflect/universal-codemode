<p align="center">
  <h1 align="center">codemode v2</h1>
</p>

<p align="center">
  <strong>Give your AI agent access to any API in ~1,000 tokens</strong>
</p>

<p align="center">
  <a href="https://cm.deeflect.com"><img src="https://img.shields.io/badge/Live-cm.deeflect.com-black?style=flat-square" alt="Live" /></a>
  <img src="https://img.shields.io/badge/version-2.0.0-0066ff?style=flat-square" alt="Version 2.0.0" />
  <img src="https://img.shields.io/badge/APIs-56+-blue?style=flat-square" alt="56+ APIs" />
  <img src="https://img.shields.io/badge/MCP-2026--07--28-purple?style=flat-square" alt="MCP 2026-07-28" />
  <img src="https://img.shields.io/badge/language-TypeScript-blue?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="MIT" />
</p>

<p align="center">
  <a href="https://cm.deeflect.com">Docs</a> · <a href="https://blog.deeflect.com/09-mcp-server/">Blog Post</a> · <a href="https://deeflect.com">Author</a>
</p>

---

Most MCP servers flood your context window with hundreds of tool definitions. **codemode v2** gives your AI two tools instead: `search` and `execute`, built on [Cloudflare's Code Mode SDK](https://github.com/cloudflare/agents/tree/main/packages/codemode) (`@cloudflare/codemode` 0.5) and the [MCP v2 TypeScript Server SDK](https://github.com/modelcontextprotocol/typescript-sdk) (`@modelcontextprotocol/server` 2.5). Your AI writes plain JavaScript to inspect API specs and make calls. That's it.

56+ APIs out of the box. GitHub, Stripe, OpenAI, Anthropic, Slack, Notion, Discord, Cloudflare, and more.

---

## What's new in Code Mode v2

- **MCP `2026-07-28` + `2025` dual-era stateless serving:** Migrated from `@modelcontextprotocol/sdk` v1 to `@modelcontextprotocol/server` v2 (`createMcpHandler` on Cloudflare Workers, `serveStdio` on local CLI) with CORS preflight, `cacheHints`, `tools: { listChanged: false }`, and MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`).
- **`@cloudflare/codemode` 0.5 core (zero AI SDK bloat):** Dropped `ai`, `vercel`, and legacy `wrangler` dependencies. Uses `DynamicWorkerExecutor` directly on Workers with `codemode.spec()` (plus `codemode.getSpec()` alias for v1 compatibility) and `codemode.request()`.
- **Structural JSON truncation:** Large tool responses are shrunk in place (largest fields/items first, valid JSON preserved, surrogate-pair safe) with an optional per-call `truncate: false` override.
- **Hardened egress & spec ingestion:** `redirect: "manual"` prevents 302 host-allowlist bypasses, timing-safe `ADMIN_TOKEN` validation, fixed `Authorization` passthrough (no double `Bearer `), RFC 6901 `$ref` pointer unescaping (`~1`/`~0`), `$ref` parameter merging, Swagger 2.0 support, in-isolate spec LRU caching, and Cloudflare Rate Limit binding.
- **Terminable `worker_threads` local CLI:** Local `universal-codemode-mcp serve` shares the exact same MCP server and request proxy as the Worker, runs code in a fresh `worker_threads` Worker with `env: {}` (secrets never leak to sandbox code), kills infinite loops on timeout, and can load raw OpenAPI JSON/YAML files directly via `--spec path/to/openapi.yaml`.
- **Modern Cloudflare toolchain:** `cf` CLI + `cloudflare.config.ts` + `@cloudflare/vite-plugin` (Vite 8) + `@cloudflare/vitest-plugin` (Vitest 5).

---

## How it works

```
Your AI agent → "find the endpoint to create a repo"
  → search() → AI writes JS using codemode.spec() → returns matching endpoints

Your AI agent → "create a repo called my-project"
  → execute() → AI writes JS using codemode.request() → host proxy injects auth & enforces allowlist → returns result
```

| | Traditional MCP | codemode v2 |
|---|---|---|
| Tools per API | 100–500+ | **2** (`search`, `execute`) |
| Tokens used | 100K–1M+ | **~1,000** |
| Protocol | Stateful / legacy SSE | **MCP 2026-07-28 + 2025 stateless** |
| Adding a new API | Build a new MCP server | **Point at an OpenAPI / Swagger spec** |

---

## Quick start

### Use hosted (just connect)

Add to your MCP config:

**Claude Code** (`~/.claude/mcp.json`):
```json
{
  "servers": {
    "github": {
      "url": "https://cm.dee.ad/mcp?api_id=github",
      "headers": { "x-api-key": "your_github_token" }
    }
  }
}
```

You can send either `x-api-key: <raw_token>` (prefixed using the API's configured auth profile, e.g. `Bearer `) or `Authorization: <full_header_value>` (passed through as-is without double-prefixing).

**Cursor** → Settings → MCP → Add server → paste the URL.

**OpenClaw** → Add to your MCP config with the same URL + header.

### Self-hosted (run locally over stdio)

```bash
npm install -g universal-codemode-mcp

# Run with a local spec in .ucmcp/specs/<name>.json
universal-codemode-mcp serve --spec github

# Or point directly at any OpenAPI 3.x / Swagger 2.0 JSON or YAML file
universal-codemode-mcp serve --spec ./openapi.yaml
```

Add to Claude Code as a local server:
```json
{
  "servers": {
    "github": {
      "command": "universal-codemode-mcp",
      "args": ["serve", "--spec", "github"],
      "env": {
        "UCMCP_AUTH_VALUE": "your_github_token",
        "UCMCP_AUTH_PREFIX": "Bearer "
      }
    }
  }
}
```

---

## Supported APIs (56+)

<details>
<summary><strong>Tier 1 — Core</strong></summary>

| API | Endpoints | Auth |
|---|---:|---|
| GitHub | 15 | Bearer |
| Stripe | 12 | Bearer |
| OpenAI | 12 | Bearer |
| Anthropic | 10 | x-api-key |
| Google (Gmail, Calendar, Drive, Sheets) | 40 | OAuth2 |
| Slack | 10 | Bearer |
| Discord | 10 | Bot token |
| Notion | 10 | Bearer |
| Twilio | 10 | Basic |
| SendGrid | 10 | Bearer |
| AWS (S3, Lambda, DynamoDB) | 30 | SigV4 |
| Cloudflare | 10 | Bearer |
| Vercel | 10 | Bearer |
| Supabase | 10 | Bearer |
| Firebase | 10 | OAuth2 |

</details>

<details>
<summary><strong>Tier 2 — Popular</strong></summary>

| API | Endpoints | Auth |
|---|---:|---|
| Shopify | 10 | Access Token |
| HubSpot | 10 | Bearer |
| Salesforce | 10 | OAuth2 |
| Jira | 10 | Basic/OAuth2 |
| Linear | 10 | Bearer |
| Airtable | 10 | Bearer |
| Figma | 10 | Bearer |
| Spotify | 10 | Bearer |
| X (Twitter) | 10 | Bearer |
| Reddit | 10 | OAuth2 |
| YouTube | 10 | API key |
| Telegram | 10 | Bot token |

</details>

<details>
<summary><strong>Tier 3 — Developer Tools</strong></summary>

| API | Endpoints | Auth |
|---|---:|---|
| Docker Hub | 10 | Bearer |
| npm Registry | 10 | Bearer |
| PyPI | 10 | None |
| Postman | 10 | API key |
| Sentry | 10 | Bearer |
| Datadog | 10 | API key |
| PagerDuty | 10 | Token |
| Grafana | 10 | Bearer |
| MongoDB Atlas | 10 | Digest |
| Elasticsearch | 10 | Basic |

</details>

<details>
<summary><strong>Tier 4 — Services</strong></summary>

| API | Endpoints | Auth |
|---|---:|---|
| OpenWeatherMap | 10 | API key |
| NewsAPI | 10 | API key |
| CoinGecko | 10 | None/API key |
| Alpha Vantage | 10 | API key |
| Unsplash | 10 | Client-ID |
| Giphy | 10 | API key |
| Mapbox | 10 | Token |
| Google Maps | 10 | API key |
| Calendly | 10 | Bearer |
| Zoom | 10 | Bearer |
| Intercom | 10 | Bearer |
| Zendesk | 10 | Basic |
| Mailchimp | 10 | API key |
| ConvertKit | 10 | Bearer |

</details>

---

## Deploy your own

Deploy to Cloudflare Workers using the `cf` CLI and `cloudflare.config.ts`:

```bash
# Clone
git clone https://github.com/deeflect/universal-codemode.git
cd universal-codemode

# Install & verify
npm install
npm run check

# Configure Cloudflare resources in cloudflare.config.ts (KV namespace, R2 bucket, route)
# Set admin secret
npx cf secret put ADMIN_TOKEN

# Preview build or deploy
npm run deploy -- --dry-run
npm run deploy

# Seed the catalog
ADMIN_TOKEN=your_admin_token UCMCP_BASE_URL=https://your-worker.workers.dev npm run seed-catalog
```

Your server is live at `https://your-worker.workers.dev/mcp?api_id=<api>`.

---

## Register custom APIs

Have an OpenAPI 3.x or Swagger 2.0 spec? Register it:

```bash
curl -X POST https://your-server/register \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "apiId": "my-api",
    "sourceUrl": "https://example.com/openapi.json",
    "baseUrl": "https://api.example.com",
    "allowedHosts": ["api.example.com"],
    "auth": { "headerName": "authorization", "prefix": "Bearer " }
  }'
```

Supports JSON and YAML specs, OpenAPI 3.x and Swagger 2.0, RFC 6901 `$ref` resolution, and weekly auto-refresh via cron.

---

## How auth works

Run it locally and your keys never leave your machine (sandbox worker threads run with `env: {}` and receive zero credentials). On the hosted endpoint, you pass credentials via `x-api-key` or `Authorization` on each MCP request. The host Worker holds them in memory only to execute the outbound request you asked for (never inside the sandbox isolate), then drops them.

```
User → x-api-key: sk_live_xxx → codemode Worker (host proxy) → Authorization: Bearer sk_live_xxx → Stripe API
```

---

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/security.md](docs/security.md) for module boundaries, trust invariants, and security controls.

```
┌──────────────────────────────────────────────────────────┐
│  AI Agent (Claude, Cursor, Codex, OpenClaw)              │
│  MCP 2026-07-28 + 2025 stateless · 2 tools:              │
│  search(code, truncate?) + execute(code, truncate?)      │
└───────────────────────────┬──────────────────────────────┘
                            │ MCP (Streamable HTTP / stdio)
┌───────────────────────────▼──────────────────────────────┐
│  codemode v2 server (Cloudflare Worker / Node CLI)       │
│                                                          │
│  search(code)                                            │
│  → DynamicWorkerExecutor (globalOutbound: null)          │
│  → codemode.spec() / codemode.getSpec()                  │
│  → Structural JSON truncation                            │
│                                                          │
│  execute(code)                                           │
│  → DynamicWorkerExecutor (globalOutbound: null)          │
│  → RPC → host request proxy                              │
│  → allowedHosts + redirect: "manual" + auth injection    │
│  → Structural JSON truncation                            │
│                                                          │
│  Spec storage: R2 + KV + in-isolate LRU cache            │
│  Rate limit: Cloudflare Rate Limit binding               │
│  Weekly auto-refresh via cron                            │
└──────────────────────────────────────────────────────────┘
```

---

## Privacy

- **Local (npm):** nothing is sent to us. Requests go from your machine straight to the API.
- **Hosted endpoint:** processes your MCP requests, the code your agent submits and your credential (in memory, only to run the call). Requests are rate-limited by IP. Cloudflare keeps request logs briefly. Public API specs are cached.
- **Website:** cookieless Umami analytics; fonts from Google Fonts.

Full policy: [cm.deeflect.com/privacy.html](https://cm.deeflect.com/privacy.html). Questions: open a GitHub issue.

---

## Credits

Powered by [`@cloudflare/codemode`](https://www.npmjs.com/package/@cloudflare/codemode) and [`@modelcontextprotocol/server`](https://www.npmjs.com/package/@modelcontextprotocol/server). Built on [Cloudflare's Code Mode](https://blog.cloudflare.com/code-mode-mcp/) pattern and their [Agents SDK](https://github.com/cloudflare/agents) + [MCP server](https://github.com/cloudflare/mcp).

---

## License

MIT. Do whatever you want with it.

---

### Made by

Made by [Dee](https://deeflect.com) — AI Engineer + Product Designer in LA. Built codemode after watching too many MCP servers nuke a context window for no reason.

The Cloudflare team did the hard part. I just packaged the result with 56+ APIs and a casual attitude. Star if it saved your context, open an issue if it didn't.

Need MCP work or AI integrations shipped fast? [dee.agency](https://dee.agency?utm_source=codemode&utm_medium=readme).

[deeflect.com](https://deeflect.com) · [Wikidata](https://www.wikidata.org/entity/Q138828544) · [LinkedIn](https://www.linkedin.com/in/dkargaev/) · [X](https://x.com/deeflectcom)
