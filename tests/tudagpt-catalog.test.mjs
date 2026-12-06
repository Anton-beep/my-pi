import assert from "node:assert/strict";
import { test } from "node:test";
import "./pi-runtime.mjs";
const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
const { resolveCatalog } = await import("../extensions/tudagpt-thinking/catalog.ts");

const baseUrl = "https://tudagpt.invalid/api";

function resolve(...entries) {
  return resolveCatalog({ data: entries }, baseUrl);
}

test("only models advertised by Tudagpt enter the catalog", () => {
  const { models, unknownIds } = resolve({ id: "gwdg/qwen3.8-27b", name: "Server Qwen" });
  assert.deepEqual(models.map((model) => model.id), ["gwdg/qwen3.8-27b"]);
  assert.deepEqual(unknownIds, []);
  assert.equal(models[0].name, "Server Qwen");
  assert.equal(models[0].contextWindow, 262144);
  assert.equal(models[0].maxTokens, 32768);
  assert.deepEqual(getSupportedThinkingLevels(models[0]), ["off", "low", "medium", "high"]);
  assert.equal(models[0].thinkingLevelMap.high, "xhigh");
});

test("unknown models remain usable with conservative defaults", () => {
  const { models: [model], unknownIds } = resolve({ id: "new/model" });
  assert.deepEqual(unknownIds, ["new/model"]);
  assert.equal(model.id, "new/model");
  assert.equal(model.name, "new/model");
  assert.equal(model.provider, "tudagpt");
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, baseUrl);
  assert.equal(model.contextWindow, 8192);
  assert.equal(model.maxTokens, 2048);
  assert.deepEqual(model.input, ["text"]);
  assert.deepEqual(getSupportedThinkingLevels(model), ["off"]);
  assert.equal(model.compat.supportsReasoningEffort, false);
});

test("IDs matching object prototype properties are still ordinary unknown models", () => {
  const { models: [model], unknownIds } = resolve({ id: "constructor" });
  assert.deepEqual(unknownIds, ["constructor"]);
  assert.equal(model.name, "constructor");
  assert.equal(model.contextWindow, 8192);
});

test("explicit server limits and modalities override known fallbacks", () => {
  const { models: [model] } = resolve({
    id: "gwdg/qwen3.8-27b", context_length: 65536, max_output_tokens: 4096,
    architecture: { input_modalities: ["text"] }, reasoning: false,
  });
  assert.equal(model.contextWindow, 65536);
  assert.equal(model.maxTokens, 4096);
  assert.deepEqual(model.input, ["text"]);
  assert.deepEqual(getSupportedThinkingLevels(model), ["off"]);
  assert.equal(model.compat.supportsReasoningEffort, false);
});

test("LiteLLM model_info metadata is read from the underlying OpenAI record", () => {
  const { models: [model] } = resolve({
    id: "new/model", openai: { model_info: {
      max_input_tokens: 24000, max_output_tokens: 3000, supports_vision: true,
      supports_reasoning: true,
    } },
  });
  assert.equal(model.contextWindow, 24000);
  assert.equal(model.maxTokens, 3000);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(getSupportedThinkingLevels(model), ["off"]);
});

test("server-declared effort values supersede local thinking mappings", () => {
  const { models: [model] } = resolve({
    id: "gwdg/qwen3.8-27b", supported_reasoning_efforts: ["low", "medium", "xhigh"],
  });
  assert.deepEqual(getSupportedThinkingLevels(model), ["low", "medium", "xhigh"]);
  assert.equal(model.thinkingLevelMap.high, null);
  assert.equal(model.thinkingLevelMap.xhigh, "xhigh");
  assert.equal(model.compat.supportsReasoningEffort, true);
});

test("unknown models can use explicit server-advertised effort levels", () => {
  const { models: [model], unknownIds } = resolve({
    id: "new/model", supported_reasoning_efforts: ["none", "low", "high"],
  });
  assert.deepEqual(unknownIds, ["new/model"]);
  assert.deepEqual(getSupportedThinkingLevels(model), ["off", "low", "high"]);
  assert.equal(model.thinkingLevelMap.off, "none");
});

test("Open WebUI UI features and request defaults are not treated as model capabilities", () => {
  const { models: [model] } = resolve({
    id: "new/model", info: { params: { max_tokens: 99999 }, meta: { capabilities: {
      vision: true, image_generation: true, web_search: true, builtin_tools: true,
    } } },
  });
  assert.deepEqual(model.input, ["text"]);
  assert.equal(model.maxTokens, 2048);
  assert.equal(model.reasoning, false);
});

test("invalid server metadata falls back instead of advertising impossible limits", () => {
  const { models: [model] } = resolve({
    id: "new/model", context_length: -1, max_output_tokens: "many",
    input: ["audio"], reasoning: "yes", supported_reasoning_efforts: ["unsupported"],
  });
  assert.equal(model.contextWindow, 8192);
  assert.equal(model.maxTokens, 2048);
  assert.deepEqual(model.input, ["text"]);
  assert.deepEqual(getSupportedThinkingLevels(model), ["off"]);
});

test("output limits never exceed the server-advertised context", () => {
  const { models: [model] } = resolve({ id: "gwdg/qwen3.8-27b", context_window: 4096 });
  assert.equal(model.contextWindow, 4096);
  assert.equal(model.maxTokens, 4096);
});

test("duplicate IDs are listed once and explicitly inactive models are excluded", () => {
  const { models, unknownIds } = resolve(
    { id: "new/model" }, { id: "new/model" }, { id: "inactive", info: { is_active: false } },
  );
  assert.deepEqual(models.map((model) => model.id), ["new/model"]);
  assert.deepEqual(unknownIds, ["new/model"]);
});

test("an empty server catalog does not fall back to known models", () => {
  assert.deepEqual(resolve(), { models: [], unknownIds: [] });
});

test("malformed catalogs fail clearly instead of being accepted as empty", () => {
  for (const payload of [null, {}, { data: {} }, { data: [null] }, { data: [{ id: "" }] }, { data: [{ id: 1 }] }]) {
    assert.throws(() => resolveCatalog(payload, baseUrl), /Invalid Tudagpt model catalog/);
  }
});
