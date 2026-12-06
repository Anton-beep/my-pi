import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { piAiUrl } from "./pi-runtime.mjs";
const { createModels, InMemoryModelsStore } = await import("@earendil-works/pi-ai");
const { composeModelProvider } = await import(new URL("../../pi-coding-agent/dist/core/provider-composer.js", piAiUrl));
const { loadExtensions } = await import(new URL("../../pi-coding-agent/dist/core/extensions/loader.js", piAiUrl));
const { resolveCliModel } = await import(new URL("../../pi-coding-agent/dist/core/model-resolver.js", piAiUrl));

async function fixture(t, options = {}) {
  let body = options.body ?? { data: [{ id: "unknown/one" }, { id: "unknown/two" }] };
  let status = options.status ?? 200;
  let requests = 0;
  let holdNextRequest = false;
  let requestHeld;
  const server = createServer((_request, response) => {
    requests++;
    if (holdNextRequest) {
      holdNextRequest = false;
      requestHeld();
      return;
    }
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}/api`, api: "openai-completions" };
  const agentDir = await mkdtemp(join(tmpdir(), "pi-tudagpt-extension-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { tudagpt: config } }));
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ tudagpt: { type: "api_key", key: "fixture-key" } }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let loaded;
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    loaded = await loadExtensions([new URL("../extensions/tudagpt-thinking/index.ts", import.meta.url).pathname], process.cwd());
  } finally {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.runtime.pendingNativeProviderRegistrations.length, 1);
  const [{ provider }] = loaded.runtime.pendingNativeProviderRegistrations;
  const composed = composeModelProvider("tudagpt", provider, {
    getProvider: () => ({ ...config, apiKey: "fixture-key" }),
  });
  const models = createModels({ modelsStore: new InMemoryModelsStore() });
  models.setProvider(composed);
  const notifications = [];
  const selected = [];
  loaded.runtime.setModel = async (model) => { selected.push(model); return true; };
  const ctx = {
    hasUI: true, model: undefined, signal: undefined,
    ui: { notify: (message, type) => notifications.push({ message, type }) },
    modelRegistry: {
      refresh: (options) => models.refresh(options),
      find: (provider, id) => models.getModel(provider, id),
    },
  };
  const extension = loaded.extensions[0];
  const command = extension.commands.get("tudagpt-refresh");
  assert.ok(command, "The extension must register /tudagpt-refresh");
  return {
    models, notifications, selected, ctx, command, agentDir,
    requests: () => requests,
    respond(nextBody, nextStatus = 200) { body = nextBody; status = nextStatus; },
    holdNext() {
      holdNextRequest = true;
      return new Promise((resolve) => { requestHeld = resolve; });
    },
    start: async () => {
      const handlers = extension.handlers.get("session_start");
      assert.ok(handlers?.length, "The extension must discover models at session startup");
      for (const handler of handlers) await handler({ type: "session_start", reason: "startup" }, ctx);
    },
  };
}

test("the live catalog is available before Pi resolves CLI models or fires session_start", async (t) => {
  const f = await fixture(t);
  const result = resolveCliModel({ cliProvider: "tudagpt", cliModel: "unknown/one", modelRuntime: f.models });
  assert.equal(result.error, undefined);
  assert.equal(result.model.id, "unknown/one");
  assert.equal(f.requests(), 1);
  assert.deepEqual(f.notifications, []);
});

test("startup discovery leaves no persistent model catalog in the agent directory", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.deepEqual((await readdir(f.agentDir)).sort(), ["auth.json", "models.json"]);
});

test("startup errors are visible and manual refresh can recover without a disk fallback", async (t) => {
  const f = await fixture(t, { status: 503 });
  await f.start();
  assert.deepEqual(f.models.getModels("tudagpt"), []);
  assert.equal(f.requests(), 1);
  const errors = f.notifications.filter((notice) => notice.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /503/);
  f.respond({ data: [{ id: "gwdg/qwen3.8-27b" }] });
  await f.command.handler("", f.ctx);
  assert.equal(f.models.getModels("tudagpt")[0].id, "gwdg/qwen3.8-27b");
  assert.equal(f.requests(), 2);
});

test("startup discovers models and emits one aggregated unknown-model warning", async (t) => {
  const f = await fixture(t);
  await f.start();
  assert.deepEqual(f.models.getModels("tudagpt").map((model) => model.id), ["unknown/one", "unknown/two"]);
  const warnings = f.notifications.filter((notice) => notice.type === "warning");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /unknown\/one/);
  assert.match(warnings[0].message, /unknown\/two/);
  assert.match(warnings[0].message, /known-models\.json/);
  assert.match(warnings[0].message, /8192/);
  assert.match(warnings[0].message, /2048/);
  assert.equal(f.requests(), 1);
});

test("manual refresh only warns about previously unseen IDs in the current session", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.command.handler("", f.ctx);
  assert.equal(f.notifications.filter((notice) => notice.type === "warning").length, 1);
  f.respond({ data: [{ id: "unknown/one" }, { id: "unknown/three" }] });
  await f.command.handler("", f.ctx);
  const warnings = f.notifications.filter((notice) => notice.type === "warning");
  assert.equal(warnings.length, 2);
  assert.match(warnings[1].message, /unknown\/three/);
  assert.doesNotMatch(warnings[1].message, /unknown\/one/);
  assert.equal(f.requests(), 3);
});

test("unknown-model warning suppression resets for a new session", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.start();
  assert.equal(f.notifications.filter((notice) => notice.type === "warning").length, 2);
});

test("a superseded session's cancelled discovery does not report errors into the new session", async (t) => {
  const f = await fixture(t);
  await f.start();
  const held = f.holdNext();
  const previous = f.start();
  await held;
  await f.start();
  await previous;
  assert.equal(f.notifications.filter((notice) => notice.type === "error").length, 0);
  assert.equal(f.models.getModels("tudagpt").length, 2);
});

test("known models do not generate unknown-model warnings", async (t) => {
  const f = await fixture(t, { body: { data: [{ id: "gwdg/qwen3.8-27b" }] } });
  await f.start();
  assert.equal(f.notifications.filter((notice) => notice.type === "warning").length, 0);
});

test("failed manual refresh reports the error and removes the stale catalog", async (t) => {
  const f = await fixture(t);
  await f.start();
  f.respond({ error: "private server details" }, 503);
  await f.command.handler("", f.ctx);
  assert.deepEqual(f.models.getModels("tudagpt"), []);
  const errors = f.notifications.filter((notice) => notice.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /503/);
  assert.doesNotMatch(errors[0].message, /private server details/);
  assert.equal(f.requests(), 2);
});

test("refresh updates the selected Tudagpt model's metadata without switching providers", async (t) => {
  const f = await fixture(t, { body: { data: [{ id: "gwdg/qwen3.8-27b" }] } });
  await f.start();
  f.ctx.model = f.models.getModel("tudagpt", "gwdg/qwen3.8-27b");
  f.respond({ data: [{ id: "gwdg/qwen3.8-27b", context_length: 65536 }] });
  await f.command.handler("", f.ctx);
  assert.equal(f.selected.length, 1);
  assert.equal(f.selected[0].contextWindow, 65536);
  assert.equal(f.selected[0].id, "gwdg/qwen3.8-27b");
});
