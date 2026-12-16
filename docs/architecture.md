# Architecture

See root [ARCHITECTURE.md](../ARCHITECTURE.md) for the living module boundary and invariant map.

## Hosted (Cloudflare Workers)

1. `POST /register` (or `POST /register-processed`) ingests OpenAPI 3.x / Swagger 2.0 (JSON or YAML), validates `apiId`, resolves local RFC 6901 `$ref`s, normalizes operations, and stores:
   - R2 (`SPEC_BUCKET`): processed spec JSON at `apis/<apiId>/spec.json`
   - KV (`SPEC_CACHE`): metadata at `api:<apiId>:meta`
2. `ALL /mcp?api_id=...` checks `MCP_RATE_LIMIT`, loads metadata from KV and parsed spec from an in-isolate LRU cache (falling back to R2), and serves MCP `2026-07-28` + `2025` stateless requests via `@modelcontextprotocol/server`'s `createMcpHandler`.
3. Each request instantiates a fresh `McpServer` exposing two annotated tools:
   - `search(code, truncate?)`: `DynamicWorkerExecutor` (`globalOutbound: null`) exposing `codemode.spec()` / `codemode.getSpec()`
   - `execute(code, truncate?)`: `DynamicWorkerExecutor` (`globalOutbound: null`) calling the host-side `request` proxy over Workers RPC
4. The host-side request proxy (`src/request.ts`) validates relative paths, enforces `allowedHosts`, injects user auth headers, blocks auto-redirects (`redirect: "manual"`), enforces per-run request budgets, and caps response body reads.

## Local / Self-Hosted CLI

`universal-codemode-mcp serve [--spec <name-or-openapi-path>]` runs over stdio via `@modelcontextprotocol/server/stdio`'s `serveStdio`:
- Reuses `src/mcp.ts` and `src/request.ts` compiled to `dist/`.
- Executes code in a fresh `node:worker_threads` Worker with `env: {}` (secrets never enter the worker) and terminates on timeout.
- Supports processed specs in `.ucmcp/specs/*.json` or raw OpenAPI JSON/YAML files directly.
