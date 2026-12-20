import { McpServer } from "@modelcontextprotocol/server";
import type { Executor } from "@cloudflare/codemode";
import { z } from "zod";
import { formatCodeResult, normalizeJsCode } from "./code-utils.js";
import { makeApiRequestFunction, type ApiRequestLimits } from "./request.js";
import type { ApiMetadata, AuthCredential, ProcessedSpec } from "./types.js";

export const SERVER_VERSION = "2.0.0";

const PER_DEPLOY_CACHE = { ttlMs: 5 * 60 * 1000, cacheScope: "private" } as const;
const CACHE_HINTS = {
  "tools/list": PER_DEPLOY_CACHE,
  "server/discover": PER_DEPLOY_CACHE,
};

const SEARCH_TYPES = `declare const codemode: {
  /** Returns the preprocessed OpenAPI spec (all local $refs resolved). Alias: codemode.getSpec(). */
  spec(): Promise<{
    apiId: string;
    title: string;
    version: string;
    paths: Record<string, Record<string, {
      operationId: string;
      summary?: string;
      description?: string;
      tags: string[];
      parameters?: unknown[];
      requestBody?: unknown;
      responses?: Record<string, unknown>;
    }>>;
    operations: Array<{
      operationId: string;
      method: string;
      path: string;
      summary?: string;
      tags: string[];
    }>;
    schemas: Record<string, unknown>;
  }>;
  getSpec(): Promise<Awaited<ReturnType<typeof codemode.spec>>>;
};`;

const EXECUTE_TYPES = `declare const codemode: {
  request(input: {
    operationId?: string;
    method?: string;
    path?: string;
    pathParams?: Record<string, string | number>;
    query?: Record<string, string | number | boolean | undefined>;
    headers?: Record<string, string>;
    body?: unknown;
    contentType?: string;
    rawBody?: boolean;
  }): Promise<{ status: number; ok: boolean; headers: Record<string, string>; data: unknown; truncatedBody?: boolean }>;
  spec(): Promise<unknown>;
  getSpec(): Promise<unknown>;
};`;

const TRUNCATE_ARG_DESC =
  "Cap oversized tool output structurally (valid JSON, largest values clipped first). Defaults to true; pass false for the full result.";

const CodeToolInputSchema = z.object({
  code: z.string().describe("JavaScript async arrow function to run in the sandbox (no TypeScript syntax)"),
  truncate: z.boolean().optional().describe(TRUNCATE_ARG_DESC),
});

export interface CreateMcpServerOptions {
  spec: ProcessedSpec;
  meta: ApiMetadata;
  auth: AuthCredential;
  searchExecutor: Executor;
  executeExecutor: Executor;
  maxRequests?: number;
  maxResponseChars?: number;
  requestLimits?: ApiRequestLimits;
  namePrefix?: string;
}

export { formatCodeResult };

function withLogsAndWarnings(base: string, logs?: string[], warnings?: string[]): string {
  const parts = [base];
  if (logs?.length) parts.push(`\n\n[Logs]\n${logs.join("\n")}`);
  if (warnings?.length) parts.push(`\n\n[Spec warnings]\n${warnings.join("\n")}`);
  return parts.join("");
}

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const {
    spec,
    meta,
    auth,
    searchExecutor,
    executeExecutor,
    maxRequests = 20,
    maxResponseChars = 40_000,
    requestLimits,
    namePrefix = "universal-codemode",
  } = options;

  const server = new McpServer(
    { name: `${namePrefix}-${meta.apiId}`, version: SERVER_VERSION },
    {
      instructions:
        `Universal Code Mode v2 server for ${spec.title} (${meta.apiId}). ` +
        `Use 'search' first to inspect endpoints and schemas via codemode.spec(), then use 'execute' to call codemode.request(...). ` +
        `Write plain JavaScript async arrow functions (no TypeScript annotations).`,
      cacheHints: CACHE_HINTS,
    }
  );

  // Tool surface is fixed per request; advertise listChanged: false before registering tools.
  server.server.registerCapabilities({
    tools: { listChanged: false },
  });

  const getSpecPayload = async () => ({
    apiId: spec.apiId,
    title: spec.title,
    version: spec.version,
    paths: spec.paths,
    operations: spec.operations,
    schemas: spec.schemas,
  });

  server.registerTool(
    "search",
    {
      title: `Search ${spec.title} Spec`,
      description:
        `Search the preprocessed OpenAPI spec for ${meta.apiId} (${spec.operations.length} endpoints; local $refs pre-resolved).\n\n` +
        `${SEARCH_TYPES}\n\n` +
        `Write a plain JavaScript async arrow function using codemode.spec() and return compact results.\n\n` +
        `Example:\n` +
        `async () => {\n` +
        `  const { operations } = await codemode.spec();\n` +
        `  return operations.filter(o => o.path.includes("users")).map(({ operationId, method, path, summary }) => ({ operationId, method, path, summary }));\n` +
        `}`,
      inputSchema: CodeToolInputSchema,
      annotations: {
        title: `Search ${spec.title} Spec`,
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ code, truncate }) => {
      try {
        const normalized = normalizeJsCode(code);
        const out = await searchExecutor.execute(normalized, [
          {
            name: "codemode",
            fns: {
              spec: getSpecPayload,
              getSpec: getSpecPayload,
            },
          },
        ]);
        if (out.error !== undefined) {
          return {
            isError: true,
            content: [{ type: "text", text: withLogsAndWarnings(`Error: ${out.error}`, out.logs) }],
          };
        }
        const formatted = formatCodeResult(out.result, maxResponseChars, truncate ?? true);
        return {
          content: [{ type: "text", text: withLogsAndWarnings(formatted, out.logs, spec.warnings) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );

  server.registerTool(
    "execute",
    {
      title: `Execute ${spec.title} API Call`,
      description:
        `Execute API requests against ${meta.apiId} (${spec.baseUrl}). Use 'search' first to discover endpoints, then call codemode.request(...).\n\n` +
        `${EXECUTE_TYPES}\n\n` +
        `Auth is injected server-side; sandbox code has no direct internet access. Request budget: ${maxRequests} calls per run.\n\n` +
        `Example:\n` +
        `async () => {\n` +
        `  return await codemode.request({ method: "GET", path: "/example" });\n` +
        `}`,
      inputSchema: CodeToolInputSchema,
      annotations: {
        title: `Execute ${spec.title} API Call`,
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ code, truncate }) => {
      try {
        const normalized = normalizeJsCode(code);
        const out = await executeExecutor.execute(normalized, [
          {
            name: "codemode",
            fns: {
              // Fresh closure per run: the request budget is per execute(), not per server.
              request: makeApiRequestFunction(spec, meta, auth, maxRequests, requestLimits),
              spec: getSpecPayload,
              getSpec: getSpecPayload,
            },
          },
        ]);
        if (out.error !== undefined) {
          return {
            isError: true,
            content: [{ type: "text", text: withLogsAndWarnings(`Error: ${out.error}`, out.logs) }],
          };
        }
        const formatted = formatCodeResult(out.result, maxResponseChars, truncate ?? true);
        return {
          content: [{ type: "text", text: withLogsAndWarnings(formatted, out.logs, spec.warnings) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    }
  );

  return server;
}
