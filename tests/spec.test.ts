import { describe, it, expect } from "vitest";
import { ingestSpec, validateApiId } from "../src/spec.js";

describe("spec ingestion", () => {
  it("normalizes operation map and resolves local refs", async () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Demo", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/users/{id}": {
          get: {
            operationId: "getUser",
            parameters: [{ $ref: "#/components/parameters/UserId" }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: {
        parameters: {
          UserId: { name: "id", in: "path", required: true, schema: { type: "string" } },
        },
      },
    };

    const { processed } = await ingestSpec({ apiId: "demo", spec });
    expect(processed.operationMap.getUser.path).toBe("/users/{id}");
    const param = processed.paths["/users/{id}"]?.get?.parameters?.[0] as { name: string };
    expect(param.name).toBe("id");
  });

  it("preserves multiple $ref parameters without collapsing them (B4)", async () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Params", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/orgs/{org}/repos/{repo}": {
          parameters: [{ $ref: "#/components/parameters/OrgParam" }],
          get: {
            operationId: "getRepo",
            parameters: [
              { $ref: "#/components/parameters/RepoParam" },
              { $ref: "#/components/parameters/PageParam" },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
      components: {
        parameters: {
          OrgParam: { name: "org", in: "path", required: true, schema: { type: "string" } },
          RepoParam: { name: "repo", in: "path", required: true, schema: { type: "string" } },
          PageParam: { name: "page", in: "query", schema: { type: "integer" } },
        },
      },
    };

    const { processed } = await ingestSpec({ apiId: "params", spec });
    const params = processed.paths["/orgs/{org}/repos/{repo}"]?.get?.parameters as Array<{ name: string; in: string }>;
    expect(params).toHaveLength(3);
    expect(params.map((p) => p.name)).toEqual(["org", "repo", "page"]);
  });

  it("resolves RFC 6901 escaped JSON pointers (~1 and ~0) and warns on missing refs", async () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Escaped", version: "1" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      oneOf: [
                        { $ref: "#/components/schemas/a~1b~0c" },
                        { $ref: "#/components/schemas/a~1b~0c" },
                        { $ref: "#/components/schemas/DoesNotExist" },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          "a/b~c": { type: "object", properties: { id: { type: "string" } } },
        },
      },
    };

    const { processed } = await ingestSpec({ apiId: "escaped", spec });
    const resp = processed.paths["/items"]?.get?.responses?.["200"] as {
      content: { "application/json": { schema: { oneOf: Array<Record<string, unknown>> } } };
    };
    const [first, second, missing] = resp.content["application/json"].schema.oneOf;
    // Sibling $refs in arrays must both resolve (not turn into $circular).
    expect(first.type).toBe("object");
    expect(second.type).toBe("object");
    expect(missing).toEqual({ $unresolved: "#/components/schemas/DoesNotExist" });
    expect(processed.warnings).toContain("Unresolved local $ref: #/components/schemas/DoesNotExist");
  });

  it("supports Swagger 2.0 host/basePath/definitions and relative servers[0].url", async () => {
    const swagger = {
      swagger: "2.0",
      info: { title: "Legacy", version: "2.0" },
      schemes: ["https"],
      host: "legacy.example.com",
      basePath: "/v2",
      paths: { "/ping": { get: { operationId: "ping", responses: { "200": { description: "ok" } } } } },
      definitions: { Pong: { type: "object" } },
    };

    const { processed } = await ingestSpec({ apiId: "legacy", spec: swagger });
    expect(processed.baseUrl).toBe("https://legacy.example.com/v2");
    expect(processed.schemas).toHaveProperty("Pong");

    const relOpenApi = {
      openapi: "3.1.0",
      info: { title: "Rel", version: "1" },
      servers: [{ url: "/api/v3" }],
      paths: {},
    };
    const { processed: rel } = await ingestSpec({
      apiId: "rel",
      sourceUrl: "https://docs.example.com/spec/openapi.json",
      spec: relOpenApi,
    });
    expect(rel.baseUrl).toBe("https://docs.example.com/api/v3");
  });

  it("accepts explicit baseUrl override and validates apiId and unsafe sourceUrl", async () => {
    const spec = { openapi: "3.0.0", info: { title: "X", version: "1" }, paths: {} };
    const { processed } = await ingestSpec({ apiId: "xx", spec, baseUrl: "https://api.x.test" });
    expect(processed.baseUrl).toBe("https://api.x.test");

    expect(() => validateApiId("../escape")).toThrow();
    await expect(
      ingestSpec({ apiId: "ssrf", sourceUrl: "http://127.0.0.1:8080/openapi.json" })
    ).rejects.toThrow(/Forbidden private or loopback/);
  });
});
