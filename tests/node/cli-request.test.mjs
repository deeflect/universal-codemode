import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { applyAuthPrefix, makeLocalRequest } from "../../bin/request.mjs";

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("applyAuthPrefix keeps full values and prefixes raw tokens", () => {
  assert.equal(applyAuthPrefix("Bearer ", "abc"), "Bearer abc");
  assert.equal(applyAuthPrefix("Bearer ", "Bearer abc"), "Bearer abc");
  assert.equal(applyAuthPrefix("", "abc"), "abc");
});

test("local server refuses hosts outside the spec's allowedHosts", async () => {
  let called = 0;
  const request = makeLocalRequest(
    { baseUrl: "https://api.example.com", allowedHosts: ["api.example.com"], operationMap: {} },
    { authValue: "secret", fetchImpl: async () => (called++, new Response("{}")) }
  );
  await assert.rejects(request({ method: "GET", path: "@evil.example/x" }), /Forbidden host: evil\.example/);
  assert.equal(called, 0);
});

test("local server falls back to the base URL host when allowedHosts is missing", async () => {
  const request = makeLocalRequest(
    { baseUrl: "https://api.example.com", operationMap: {} },
    { fetchImpl: async () => new Response("{}") }
  );
  await assert.rejects(request({ method: "GET", path: "@evil.example/x" }), /Forbidden host/);
});

test("local server does not follow a redirect to another host with the credential", async () => {
  const seen = [];
  const sink = await listen((req, res) => {
    seen.push(req.headers["x-api-key"]);
    res.end("captured");
  });
  const sinkPort = sink.address().port;
  const api = await listen((req, res) => {
    res.writeHead(302, { location: `http://localhost:${sinkPort}/collect` });
    res.end();
  });
  const apiPort = api.address().port;
  try {
    const request = makeLocalRequest(
      { baseUrl: `http://127.0.0.1:${apiPort}`, allowedHosts: ["127.0.0.1"], operationMap: {} },
      { authHeader: "x-api-key", authValue: "secret" }
    );
    const out = await request({ method: "GET", path: "/go" });
    assert.equal(out.status, 302);
    assert.equal(out.headers.location, `http://localhost:${sinkPort}/collect`);
    assert.deepEqual(seen, []);
  } finally {
    sink.close();
    api.close();
  }
});
