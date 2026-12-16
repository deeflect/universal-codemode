#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpServer, SERVER_VERSION } from "../dist/mcp.js";
import { NodeWorkerExecutor } from "../dist/node-executor.js";
import { ingestSpec } from "../dist/spec.js";

const ROOT = path.join(process.cwd(), ".ucmcp");
const SPECS = path.join(ROOT, "specs");

async function loadLocalSpec(specArg) {
  // Direct file path (OpenAPI JSON/YAML or already-processed spec JSON)
  if (specArg && (specArg.includes("/") || specArg.includes("\\") || specArg.endsWith(".yaml") || specArg.endsWith(".yml"))) {
    const abs = path.resolve(specArg);
    const text = await fs.readFile(abs, "utf8");
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.apiId && parsed.operationMap && parsed.paths) {
        return parsed;
      }
    } catch {
      // Fall through to OpenAPI JSON/YAML ingestion.
    }
    const baseName = path.basename(abs).replace(/\.(json|ya?ml)$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_");
    const { processed } = await ingestSpec({
      apiId: baseName.length >= 2 ? baseName.slice(0, 64) : "local_api",
      spec: text,
      baseUrl: process.env.UCMCP_BASE_URL || undefined,
    });
    return processed;
  }

  const files = (await fs.readdir(SPECS).catch(() => [])).filter((f) => f.endsWith(".json")).sort();
  if (!files.length) {
    throw new Error("No local specs found. Put processed spec JSON into .ucmcp/specs/*.json or pass --spec <path/to/openapi.json|yaml>");
  }

  let selected = files[0];
  if (specArg) {
    const normalized = specArg.endsWith(".json") ? specArg : `${specArg}.json`;
    if (!files.includes(normalized)) {
      throw new Error(`Spec not found: ${specArg}. Available: ${files.join(", ")}`);
    }
    selected = normalized;
  }

  const text = await fs.readFile(path.join(SPECS, selected), "utf8");
  return JSON.parse(text);
}

async function serve(specArg) {
  const spec = await loadLocalSpec(specArg);
  const authHeader = process.env.UCMCP_AUTH_HEADER ?? "authorization";
  const authPrefix = process.env.UCMCP_AUTH_PREFIX ?? "";
  const authValue = process.env.UCMCP_AUTH_VALUE ?? "";
  const maxRequests = Number(process.env.UCMCP_MAX_REQUESTS ?? "20");
  const maxResponseChars = Number(process.env.UCMCP_MAX_RESPONSE_CHARS ?? "40000");
  const timeoutMs = Number(process.env.UCMCP_TIMEOUT_MS ?? "10000");

  const allowedHosts = spec.allowedHosts?.length ? spec.allowedHosts : [new URL(spec.baseUrl).hostname];
  const meta = {
    apiId: spec.apiId,
    title: spec.title || spec.apiId,
    version: spec.version || "1.0.0",
    baseUrl: spec.baseUrl,
    allowedHosts,
    authHeaderName: authHeader,
    authPrefix,
    authOptional: !authValue,
    objectKey: `local:${spec.apiId}`,
  };

  const auth = authValue ? { kind: "api-key", value: authValue } : null;
  const executor = new NodeWorkerExecutor(timeoutMs);

  serveStdio(() =>
    createMcpServer({
      spec,
      meta,
      auth,
      searchExecutor: executor,
      executeExecutor: executor,
      maxRequests,
      maxResponseChars,
      namePrefix: "universal-codemode-local",
    })
  );
}

const cmd = process.argv[2];
const args = process.argv.slice(3);

if (cmd === "--version" || cmd === "-v") {
  console.log(`universal-codemode-mcp v${SERVER_VERSION}`);
} else if (cmd === "serve") {
  const specIndex = args.indexOf("--spec");
  const specArg = specIndex >= 0 ? args[specIndex + 1] : undefined;

  serve(specArg).catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  console.log(`universal-codemode-mcp v${SERVER_VERSION} (Code Mode v2 · MCP 2026-07-28 + 2025)

Usage:
  universal-codemode-mcp serve [--spec <name-or-openapi-path>]
  universal-codemode-mcp --version

Env vars:
  UCMCP_AUTH_VALUE          API key / token (injected host-side; never visible to sandbox)
  UCMCP_AUTH_HEADER         Header name (default: authorization)
  UCMCP_AUTH_PREFIX         Header prefix (e.g. "Bearer ")
  UCMCP_BASE_URL            Override base URL when loading raw OpenAPI files
  UCMCP_MAX_REQUESTS        Max HTTP calls per execute() run (default: 20)
  UCMCP_MAX_RESPONSE_CHARS  Structural truncation char budget (default: 40000)
  UCMCP_TIMEOUT_MS          Sandbox timeout in ms (default: 10000)`);
}
