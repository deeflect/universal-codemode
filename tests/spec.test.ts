import { describe, it, expect, vi, afterEach } from "vitest";
import { deriveBaseUrl, ingestSpec, isPrivateHost, validateApiId } from "../src/spec.js";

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

  describe("sourceUrl SSRF guard", () => {
    afterEach(() => vi.restoreAllMocks());

    it("rejects private, loopback, link-local, metadata and IPv6-mapped hosts", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      for (const sourceUrl of [
        "http://localhost./openapi.json",
        "http://2130706433/openapi.json",
        "http://0.0.0.1/openapi.json",
        "http://100.64.0.1/openapi.json",
        "http://169.254.169.254/latest/meta-data",
        "http://metadata.google.internal/openapi.json",
        "http://[::]/openapi.json",
        "http://[::ffff:127.0.0.1]/openapi.json",
        "http://[::ffff:a9fe:a9fe]/openapi.json",
        "http://[64:ff9b::a9fe:a9fe]/openapi.json",
        "http://[fd00::1]/openapi.json",
        "http://[fe80::1]/openapi.json",
        "http://user:pass@example.com/openapi.json",
      ]) {
        await expect(ingestSpec({ apiId: "ssrf", sourceUrl }), sourceUrl).rejects.toThrow(/Forbidden|credentials/);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("does not follow a redirect to a private host", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
        new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } })
      );
      await expect(
        ingestSpec({ apiId: "redir", sourceUrl: "https://docs.example.com/openapi.json" })
      ).rejects.toThrow(/Forbidden/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    });

    it("follows a public redirect", async () => {
      const spec = { openapi: "3.0.0", info: { title: "R", version: "1" }, servers: [{ url: "https://api.r.test" }], paths: {} };
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
        String(input).includes("old")
          ? new Response(null, { status: 301, headers: { location: "/new/openapi.json" } })
          : Response.json(spec)
      );
      const { processed } = await ingestSpec({ apiId: "moved", sourceUrl: "https://docs.example.com/old/openapi.json" });
      expect(processed.title).toBe("R");
      expect(String(fetchSpy.mock.calls[1][0])).toBe("https://docs.example.com/new/openapi.json");
    });
  });

  describe("isPrivateHost and deriveBaseUrl SSRF guards", () => {
    it("classifies private, loopback, metadata, numeric, local, and IPv6 edge cases correctly", () => {
      for (const host of [
        "169.254.169.254",
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "100.64.0.1",
        "0.0.0.0",
        "2130706433",
        "0x7f000001",
        "0177.0.0.1",
        "127.1",
        "[::1]",
        "::1",
        "[::ffff:127.0.0.1]",
        "::ffff:127.0.0.1",
        "[::ffff:a9fe:a9fe]",
        "[64:ff9b::a9fe:a9fe]",
        "[fd00::1]",
        "[fe80::1]",
        "[fe80::1%eth0]",
        "[2002:7f00:1::1]",
        "[2001:db8::1]",
        "localhost",
        "localhost.",
        "sub.localhost",
        "metadata.google.internal",
        "service.local",
        "metadata",
      ]) {
        expect(isPrivateHost(host), host).toBe(true);
      }

      for (const host of ["api.example.com", "1.1.1.1", "93.184.216.34", "[2606:4700:4700::1111]"]) {
        expect(isPrivateHost(host), host).toBe(false);
      }
    });

    it("rejects private, metadata, and non-HTTP baseUrls in deriveBaseUrl and ingestSpec", async () => {
      const unsafeUrls = [
        "http://169.254.169.254/latest/meta-data",
        "http://127.0.0.1:8080",
        "http://10.0.0.1/api",
        "http://[::1]:8080",
        "http://[::ffff:127.0.0.1]/api",
        "http://localhost:3000",
        "http://service.local/api",
        "http://metadata.google.internal/computeMetadata/v1",
        "http://2130706433/admin",
        "file:///etc/passwd",
        "ftp://api.example.com/v1",
        "https://user:pass@api.example.com/v1",
      ];

      for (const url of unsafeUrls) {
        expect(
          () => deriveBaseUrl({ openapi: "3.0.0", paths: {} }, { apiId: "bad", baseUrl: url }),
          `payload.baseUrl=${url}`
        ).toThrow(/Forbidden|Unsupported|credentials|Invalid/);

        expect(
          () => deriveBaseUrl({ openapi: "3.0.0", servers: [{ url }], paths: {} }, { apiId: "bad" }),
          `servers[0].url=${url}`
        ).toThrow(/Forbidden|Unsupported|credentials|Invalid/);
      }

      // Swagger 2.0 host/schemes path
      expect(() =>
        deriveBaseUrl({ swagger: "2.0", schemes: ["http"], host: "169.254.169.254", paths: {} }, { apiId: "bad" })
      ).toThrow(/Forbidden/);
      expect(() =>
        deriveBaseUrl({ swagger: "2.0", schemes: ["file"], host: "api.example.com", paths: {} }, { apiId: "bad" })
      ).toThrow(/Unsupported/);

      // Inline spec with unsafe allowedHosts or unsafe sourceUrl
      const validSpec = {
        openapi: "3.0.0",
        info: { title: "Valid", version: "1" },
        servers: [{ url: "https://api.example.com" }],
        paths: {},
      };
      await expect(
        ingestSpec({ apiId: "bad-allow", spec: validSpec, allowedHosts: ["api.example.com", "127.0.0.1"] })
      ).rejects.toThrow(/Forbidden/);
      await expect(
        ingestSpec({ apiId: "bad-src", spec: validSpec, sourceUrl: "http://169.254.169.254/spec.json" })
      ).rejects.toThrow(/Forbidden/);
    });
  });
});
