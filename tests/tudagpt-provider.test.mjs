import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { piAiUrl } from "./pi-runtime.mjs";
const { createModels, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
const { composeModelProvider } = await import(new URL("../../pi-coding-agent/dist/core/provider-composer.js", piAiUrl));
const { createTudagptProvider } = await import("../extensions/tudagpt-thinking/provider.ts");

async function fixture(t) {
  let body = { data: [{ id: "gwdg/qwen3.8-27b" }, { id: "new/model" }] };
  let status = 200;
  const requests = [];
  const updates = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(status, { "content-type": "application/json", ...(status === 302 ? { location: "/redirected" } : {}) });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
  const native = createTudagptProvider({ onCatalog: (ids) => updates.push(ids) });
  const composed = composeModelProvider("tudagpt", native, {
    getProvider: () => ({ baseUrl, apiKey: "fixture-key", api: "openai-completions" }),
  });
  const store = new InMemoryModelsStore();
  const models = createModels({ modelsStore: store });
  models.setProvider(composed);
  return {
    models, native, store, requests, updates, baseUrl,
    respond(nextBody, nextStatus = 200) { body = nextBody; status = nextStatus; },
    refresh: (options = {}) => models.refresh({ providers: ["tudagpt"], allowNetwork: true, ...options }),
  };
}

test("refresh fetches the configured authenticated user-visible catalog, never inference", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.models.getModels("tudagpt"), []);
  const result = await f.refresh();
  assert.equal(result.errors.size, 0);
  assert.deepEqual(f.requests, [{ method: "GET", url: "/api/models", authorization: "Bearer fixture-key" }]);
  assert.deepEqual(f.models.getModels("tudagpt").map((model) => model.id), ["gwdg/qwen3.8-27b", "new/model"]);
  assert.equal(f.models.getModels("tudagpt")[0].baseUrl, f.baseUrl);
  assert.deepEqual(f.updates, [["new/model"]]);
});

test("discovered models are not written to Pi's persistent model store", async (t) => {
  const f = await fixture(t);
  await f.refresh();
  assert.equal(await f.store.read("tudagpt"), undefined);
});

test("offline initialization ignores persisted catalogs and does not contact Tudagpt", async (t) => {
  const f = await fixture(t);
  await f.store.write("tudagpt", { models: [{ id: "stale", provider: "tudagpt" }] });
  await f.refresh({ allowNetwork: false });
  assert.deepEqual(f.models.getModels("tudagpt"), []);
  assert.deepEqual(f.requests, []);
});

test("a refresh replaces the live list, including additions and removals", async (t) => {
  const f = await fixture(t);
  await f.refresh();
  f.respond({ data: [{ id: "replacement" }] });
  await f.refresh();
  assert.deepEqual(f.models.getModels("tudagpt").map((model) => model.id), ["replacement"]);
  assert.equal(f.requests.length, 2);
});

test("an empty server catalog removes models instead of restoring reviewed entries", async (t) => {
  const f = await fixture(t);
  await f.refresh();
  f.respond({ data: [] });
  await f.refresh();
  assert.deepEqual(f.models.getModels("tudagpt"), []);
});

test("a failed refresh clears advertised models and reports only a safe HTTP error", async (t) => {
  const f = await fixture(t);
  await f.refresh();
  f.respond({ error: "private upstream payload fixture-key" }, 503);
  const result = await f.refresh();
  assert.match(result.errors.get("tudagpt").message, /Tudagpt.*503/);
  assert.doesNotMatch(result.errors.get("tudagpt").message, /private upstream|fixture-key/);
  assert.deepEqual(f.models.getModels("tudagpt"), []);
  assert.equal(f.requests.length, 2);
});

test("malformed JSON or catalog structure is an error, not a stale fallback", async (t) => {
  const f = await fixture(t);
  await f.refresh();
  for (const body of ["not JSON", { models: "not a catalog" }]) {
    f.respond(body);
    const result = await f.refresh();
    assert.ok(result.errors.has("tudagpt"));
    assert.deepEqual(f.models.getModels("tudagpt"), []);
  }
});

test("catalog redirects are refused rather than forwarding credentials", async (t) => {
  const f = await fixture(t);
  f.respond({}, 302);
  const result = await f.refresh();
  assert.ok(result.errors.has("tudagpt"));
  assert.deepEqual(f.requests.map((request) => request.url), ["/api/models"]);
});

test("cancelled or rejected publications do not replace the catalog or notify", async () => {
  const updates = [];
  const provider = createTudagptProvider({
    fetch: async () => Response.json({ data: [{ id: "new/model" }] }),
    onCatalog: (ids) => updates.push(ids),
  });
  const controller = new AbortController();
  const context = {
    allowNetwork: true, baseUrl: "https://example.invalid/api", signal: controller.signal,
    credential: { type: "api_key", key: "test-key" }, publish: async () => false,
  };
  await provider.refreshModels(context);
  assert.deepEqual(provider.getModels(), []);
  assert.deepEqual(updates, []);
  controller.abort();
  await assert.rejects(() => provider.refreshModels(context), /abort/i);
});
