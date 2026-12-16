# AGENTS — universal-codemode-mcp

Read `ARCHITECTURE.md` first for module boundaries, trust invariants, and storage layout.

## Verified Commands
- **All checks (typecheck + CLI build + Workers tests + Node tests):** `npm run check`
- **Workers tests (workerd + real `DynamicWorkerExecutor`):** `npm run test`
- **Node CLI sandbox tests (`worker_threads`):** `npm run test:node`
- **Build CLI (`dist/`):** `npm run build`
- **Dev / dry-run deploy / deploy:** `npm run dev` · `npm run deploy -- --dry-run` · `npm run deploy`
- **Typegen from `cloudflare.config.ts`:** `npm run types`

## Guardrails
- Keep `src/mcp.ts`, `src/request.ts`, `src/spec.ts`, and `src/code-utils.ts` free of both `cloudflare:*` and `node:*` runtime imports so they run identically in Cloudflare Workers (`workerd`) and the local Node CLI (`dist/`).
- Never bypass host-side `allowedHosts`, `redirect: "manual"`, or credential isolation in `src/request.ts`.
- Never commit `dist/`, `.cloudflare/`, `.maintain/`, `.ucmcp/`, or secrets.
- `cloudflare.config.ts` + `vite.config.ts` + `cf` CLI are the sole Cloudflare deploy configuration (do not reintroduce `wrangler.jsonc`).
