# Security

## Core controls

- **Sandbox network isolation:** Both `search` and `execute` run inside Cloudflare `DynamicWorkerExecutor` with `globalOutbound: null` — sandbox code has no direct `fetch` access to the internet.
- **Host-side egress allowlist & redirect lock:** `src/request.ts` enforces relative paths (blocking schemes, protocol-relative URLs, credentials, and `basePath` traversal), verifies `allowedHosts`, and uses `redirect: "manual"` so 3xx redirects never bypass the allowlist or leak credentials.
- **Server-side auth injection:** Credentials (`x-api-key` or `Authorization`) are held on the host Worker and applied last on outbound headers; sandbox code cannot read or spoof them. On local CLI, worker threads start with `env: {}` so `process.env.UCMCP_AUTH_VALUE` is inaccessible to executed code.
- **Timeouts & resource caps:** 10s sandbox execution timeout (terminable `worker_threads` on Node), 15s upstream fetch timeout, 2 MB upstream response read cap, per-run request budget (`MAX_EXECUTE_REQUESTS`), and structural JSON truncation (`MAX_RESPONSE_CHARS`).
- **Rate limiting:** `/mcp` enforces Cloudflare's native `MCP_RATE_LIMIT` binding (100 req/60s per IP), with a zero-KV-write in-isolate fallback for local dev.

## Admin and secrets

- `/register` and `/register-processed` reject requests whenever `ADMIN_TOKEN` is unset or empty, and compare SHA-256 digests with `crypto.subtle.timingSafeEqual`.
- `ADMIN_TOKEN` is declared as `bindings.secret()` in `cloudflare.config.ts` and must be provisioned via `cf secret put ADMIN_TOKEN`.

## Spec ingestion hardening

- Validates `apiId` (`^[a-zA-Z0-9_-]{2,64}$`) on both `/register` and `/register-processed`.
- Blocks private, loopback, and link-local `sourceUrl` hosts on fetch, enforces a 15s timeout and 25 MB size limit.
- Resolves local RFC 6901 `$ref` pointers (`~1`/`~0`), detects cycles without false positives on sibling refs, and warns on external or unresolved `$ref`s.

## Known limitations

- External `$ref` URLs are not dereferenced (warnings are surfaced to callers).
- The local CLI runs code in an empty `node:vm` context inside a `worker_threads` Worker: no `process`, `require`, `fetch` or other Node APIs, and only JSON strings cross the boundary. Node does not treat `vm` as a hardened security boundary; use Cloudflare Dynamic Worker Isolates for hostile multi-tenant code.
