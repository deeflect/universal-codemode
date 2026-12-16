# Architecture — universal-codemode-mcp (Code Mode v2)

> High-level living map (Matklad style). Keep ≤120 lines. Document only durable boundaries, data flows, and invariants.

## System & Assumed Load
- **Purpose:** Universal Code Mode v2 MCP server exposing 2 tools (`search` + `execute`) over any OpenAPI/Swagger API in ~1,000 tokens. Runs on Cloudflare Workers (hosted multi-API) and locally over Node.js stdio.
- **Assumed load:** Public multi-API endpoint on `cm.dee.ad` (rate-limited 100 req/min/IP) plus single-user local CLI sessions.
- **Primary stack:** Cloudflare Workers (`cf` CLI + `@cloudflare/vite-plugin` + Vite 8), Hono 4, `@cloudflare/codemode` 0.5 (`DynamicWorkerExecutor`), `@modelcontextprotocol/server` 2.5 (MCP `2026-07-28` + `2025` stateless fallback), KV + R2, Node 22 `worker_threads` for local CLI.

## Bird's-Eye Map
```mermaid
flowchart LR
  Client["MCP Client (2026-07-28 / 2025)"] --> Worker["src/index.ts (Hono + createMcpHandler)"]
  Client --> CLI["bin/cli.mjs (serveStdio)"]
  Worker --> MCP["src/mcp.ts (search + execute)"]
  CLI --> MCP
  MCP --> SandboxW["src/executor.ts (DynamicWorkerExecutor)"]
  MCP --> SandboxN["src/node-executor.ts (worker_threads)"]
  MCP --> Req["src/request.ts (host allowlist + auth + fetch)"]
  Worker --> Spec["src/spec.ts (OpenAPI/Swagger ingest)"]
  Spec --> Store["R2 (SPEC_BUCKET) + KV (SPEC_CACHE)"]
```

## Module Boundaries
| Module / Dir | Owns | May Import | Must NOT Import |
|---|---|---|---|
| `src/types.ts` | Shared types (`Env`, `ProcessedSpec`, `ApiMetadata`, `AuthCredential`) | Nothing | Runtime modules |
| `src/code-utils.ts` | Pure JS normalization & structural JSON truncation | Nothing | `cloudflare:*`, `node:*` |
| `src/spec.ts` | OpenAPI 3.x / Swagger 2.0 parsing, RFC 6901 `$ref` resolution, SSRF-guarded fetch | `js-yaml`, `src/types.ts` | `cloudflare:*`, `node:*` |
| `src/request.ts` | Host-side HTTP proxy (`allowedHosts`, auth injection, `redirect: "manual"`, byte cap) | `src/types.ts` | `cloudflare:*`, `node:*` |
| `src/mcp.ts` | Shared MCP v2 server (`search` + `execute`, annotations, `cacheHints`, truncation) | `@modelcontextprotocol/server`, `zod`, `src/code-utils.ts`, `src/request.ts`, type-only `@cloudflare/codemode` | `cloudflare:workers`, `node:*` |
| `src/executor.ts` | Workers sandbox factory (`DynamicWorkerExecutor` over `env.LOADER`) | `@cloudflare/codemode`, `src/types.ts` | `node:*` |
| `src/node-executor.ts` | Local CLI terminable `worker_threads` sandbox (`env: {}`) | `node:worker_threads`, `src/code-utils.ts`, type-only `@cloudflare/codemode` | `cloudflare:*`, `src/index.ts` |
| `src/index.ts` | Cloudflare Worker HTTP routes, admin auth, rate limiting, cron refresh | `hono`, `@modelcontextprotocol/server`, `src/mcp.ts`, `src/executor.ts`, `src/spec.ts` | `node:*`, `src/node-executor.ts` |
| `bin/cli.mjs` | Local stdio MCP CLI entrypoint | `@modelcontextprotocol/server/stdio`, `dist/*` | `src/executor.ts`, `src/index.ts` |

## Data, Storage & Hot Paths
- **Primary stores:** KV (`SPEC_CACHE`, keys `api:<apiId>:meta`) for API metadata; R2 (`SPEC_BUCKET`, keys `apis/<apiId>/spec.json`) for preprocessed specs.
- **Hot paths:** `POST /mcp?api_id=...` checks `MCP_RATE_LIMIT`, loads metadata from KV, reads parsed `ProcessedSpec` from an in-isolate LRU cache (cap 16, keyed by `apiId:specHash`) before falling back to R2, and runs a fresh stateless `McpServer` per request.
- **Listing APIs:** `GET /apis` enumerates `SPEC_CACHE.list({ prefix: "api:" })` — no shared `apis:list` key, avoiding read-modify-write races.

## Trust Boundaries & Invariants
- **Sandbox isolation:** Both `search` and `execute` run with `globalOutbound: null` on Workers (and `env: {}` in local `worker_threads`). Sandbox code never sees user credentials or direct network access.
- **Host-side egress policy (`src/request.ts`):** Every `codemode.request(...)` call validates relative path, protocol, no credentials/traversal, `allowedHosts` allowlist, `redirect: "manual"`, per-run request budget, timeout, and 2 MB body cap.
- **Auth injection:** `x-api-key` receives `${meta.authPrefix}${value}`; `Authorization` passes through directly without double-prefixing. Applied last so sandbox headers cannot spoof auth.
- **Admin boundary:** `/register` and `/register-processed` reject unset `ADMIN_TOKEN` and compare SHA-256 digests with `crypto.subtle.timingSafeEqual`.

## Intentional Shortcuts
- `shortcut:` Local CLI uses `node:worker_threads` with `env: {}` + timeout termination (not OS-level containerization); fine for developer-local API automation, upgrade to QuickJS/isolate if running untrusted multi-tenant code locally.
- `shortcut:` When `MCP_RATE_LIMIT` is absent in local dev, an in-isolate map caps 100 req/min/IP (zero KV writes); production always binds Cloudflare `MCP_RATE_LIMIT`.
