export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  SPEC_BUCKET: R2Bucket;
  SPEC_CACHE: KVNamespace;
  ADMIN_TOKEN?: string;
  LOADER?: WorkerLoader;
  MAX_EXECUTE_REQUESTS?: string;
  MAX_RESPONSE_CHARS?: string;
  MCP_RATE_LIMIT?: RateLimiter;
}

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete" | "options" | "head";

export type AuthCredential =
  | { kind: "api-key"; value: string }
  | { kind: "authorization"; value: string }
  | null;

export interface NormalizedOperation {
  operationId: string;
  method: HttpMethod;
  path: string;
  summary?: string;
  description?: string;
  tags: string[];
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
  security?: unknown;
}

export interface ProcessedSpec {
  apiId: string;
  title: string;
  version: string;
  baseUrl: string;
  allowedHosts: string[];
  warnings?: string[];
  operations: NormalizedOperation[];
  operationMap: Record<string, { method: string; path: string }>;
  paths: Record<string, Record<string, Omit<NormalizedOperation, "path" | "method">>>;
  schemas: Record<string, unknown>;
}

export interface RegisterPayload {
  apiId: string;
  sourceUrl?: string;
  spec?: Record<string, unknown> | string;
  baseUrl?: string;
  allowedHosts?: string[];
  auth?: {
    headerName?: string;
    prefix?: string;
    optional?: boolean;
  };
}

export interface ApiMetadata {
  apiId: string;
  title: string;
  version: string;
  baseUrl: string;
  allowedHosts: string[];
  authHeaderName: string;
  authPrefix: string;
  authOptional?: boolean;
  objectKey: string;
  sourceUrl?: string;
  specHash?: string;
  endpointCount?: number;
  warnings?: string[];
}
