import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const piAiEntry = require.resolve.paths("@earendil-works/pi-ai")
  .map((path) => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
assert.ok(piAiEntry, "Set NODE_PATH to the node_modules directory containing Pi");
const piAiUrl = pathToFileURL(piAiEntry);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-ai") return { url: piAiUrl.href, shortCircuit: true };
    if (specifier.startsWith("@earendil-works/pi-ai/")) {
      const relative = specifier.slice("@earendil-works/pi-ai/".length);
      return { url: new URL(`${relative}.js`, piAiUrl).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { streamTudagpt } = await import("../extensions/tudagpt-thinking/stream.ts");

const model = {
  id: "test-model", name: "Test", api: "openai-completions", provider: "tudagpt",
  baseUrl: "https://example.invalid/v1", reasoning: false, input: ["text"],
  contextWindow: 32768, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { maxTokensField: "max_tokens", supportsStore: false, supportsReasoningEffort: false },
};
const context = { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }], timestamp: 0 }] };

async function run(deltas, options = {}) {
  const { finish = "stop", error, streamFunction = streamTudagpt, ...overrides } = options;
  let request;
  const rawEvents = [];
  const chunks = deltas.map((delta) => ({
    id: "chat-test", object: "chat.completion.chunk", created: 0, model: "test-model",
    choices: [{ index: 0, delta, finish_reason: null }],
  }));
  if (!error) chunks.push({
    id: "chat-test", object: "chat.completion.chunk", created: 0, model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  });
  const stream = streamFunction(overrides.model ?? model, context, {
    apiKey: "test-key", maxRetries: 0,
    fetch: async (_url, init) => {
      request = JSON.parse(init.body);
      if (error) return new Response(JSON.stringify({ error: { message: error } }), { status: 400 });
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
    onProviderStreamEvent: (chunk) => rawEvents.push(structuredClone(chunk)),
    ...overrides,
  });
  const events = [];
  const live = [];
  for await (const event of stream) {
    events.push(structuredClone(event));
    live.push(event.partial ?? event.message ?? event.error);
  }
  return { message: await stream.result(), events, request, rawEvents, live };
}

const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
const provider = JSON.parse(readFileSync(new URL("../models.json", import.meta.url), "utf8")).providers.tudagpt;
const configuredModel = (id) => {
  const entry = provider.models.find((entry) => entry.id === id);
  assert.ok(entry, `Missing Tudagpt model ${id}`);
  return { ...model, ...entry, compat: { ...provider.compat, ...entry.compat } };
};

const visible = (message) => message.content.map(({ type, text, thinking }) => ({ type, ...(type === "text" ? { text } : { thinking }) }));

function assertBalanced(events) {
  const open = new Map();
  for (const event of events) {
    if (!/^(text|thinking|toolcall)_(start|delta|end)$/.test(event.type)) continue;
    const [kind, phase] = event.type.split("_");
    if (phase === "start") {
      assert.equal(open.has(event.contentIndex), false);
      open.set(event.contentIndex, kind);
      const block = event.partial.content[event.contentIndex];
      assert.equal(block.type, kind === "toolcall" ? "toolCall" : kind);
    } else {
      assert.equal(open.get(event.contentIndex), kind);
      if (phase === "end") open.delete(event.contentIndex);
    }
  }
  assert.equal(open.size, 0);
}

test("inline reasoning becomes native thinking and answer events", async () => {
  const { message, events, rawEvents, live } = await run([{ content: "<think>Calculate.</think>391" }]);
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "Calculate." }, { type: "text", text: "391" }]);
  assert.equal(message.content[0].thinkingSignature, undefined);
  assert.equal(message.usage.totalTokens, 18);
  assert.equal(message.responseId, "chat-test");
  assert.equal(rawEvents[0].choices[0].delta.content, "<think>Calculate.</think>391");
  assert.ok(live.every((partial) => partial === message));
  assertBalanced(events);
});

test("all possible stream boundaries preserve Unicode and split tags", async () => {
  const input = "<think>Überlegung 🦊</think>回答";
  for (let split = 1; split < input.length; split++) {
    const { message, events } = await run([{ content: input.slice(0, split) }, { content: input.slice(split) }]);
    assert.deepEqual(visible(message), [{ type: "thinking", thinking: "Überlegung 🦊" }, { type: "text", text: "回答" }]);
    assertBalanced(events);
  }
});

test("character-at-a-time streaming handles whitespace before the opening tag", async () => {
  const { message, events } = await run(Array.from(" \n<think>reason</think>answer", (content) => ({ content })));
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "reason" }, { type: "text", text: "answer" }]);
  assertBalanced(events);
});

test("plain text and literal tags inside an answer stay untouched", async () => {
  for (const input of ["", "Hello", "<thing>", "<thi", "Use <think>tags</think> literally.", " \nHello"]) {
    const { message, events } = await run([{ content: input }]);
    assert.deepEqual(visible(message), input ? [{ type: "text", text: input }] : []);
    assertBalanced(events);
  }
});

test("only the leading thinking section is interpreted", async () => {
  const { message, events } = await run([{ content: "<think>reason</think>Use <think>literal</think>." }]);
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "reason" }, { type: "text", text: "Use <think>literal</think>." }]);
  assertBalanced(events);
});

test("truncated thinking retains partial closing tags and length stop reason", async () => {
  const { message, events } = await run([{ content: "<think>unfinished</thi" }], { finish: "length" });
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "unfinished</thi" }]);
  assert.equal(message.stopReason, "length");
  assertBalanced(events);
});

test("native reasoning is preserved without reinterpreting answer tags", async () => {
  const { message, events } = await run([
    { reasoning_content: "native " },
    { reasoning_content: "reason", content: "<think>literal</think>" },
  ]);
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "native reason" }, { type: "text", text: "<think>literal</think>" }]);
  assert.equal(message.content[0].thinkingSignature, "reasoning_content");
  assertBalanced(events);
});

test("tool calls keep their indexes and parsed arguments after inline thinking", async () => {
  const { message, events } = await run([
    { content: "<think>Need a tool.</think>" },
    { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: '{"query":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '"weather"}' } }] },
  ], { finish: "tool_calls" });
  assert.deepEqual(message.content, [
    { type: "thinking", thinking: "Need a tool." },
    { type: "toolCall", id: "call-1", name: "lookup", arguments: { query: "weather" } },
  ]);
  assert.equal(message.stopReason, "toolUse");
  assertBalanced(events);
});

test("setup failures terminate with the original provider error", async () => {
  const { message, events } = await run([], { error: "backend unavailable" });
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /backend unavailable/);
  assert.deepEqual(events.map((event) => event.type), ["error"]);
});

test("the extension loads with Pi's real loader and registers only Tudagpt streaming", async () => {
  const { loadExtensions } = await import(new URL("../../pi-coding-agent/dist/core/extensions/loader.js", piAiUrl));
  const extensionPath = new URL("../extensions/tudagpt-thinking/index.ts", import.meta.url).pathname;
  const loaded = await loadExtensions([extensionPath], process.cwd());
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.equal(loaded.runtime.pendingProviderRegistrations.length, 1);
  const [{ name, config }] = loaded.runtime.pendingProviderRegistrations;
  assert.equal(name, "tudagpt");
  assert.equal(config.api, "openai-completions");
  assert.equal(typeof config.streamSimple, "function");
  assert.equal(config.models, undefined);
  assert.equal(config.baseUrl, undefined);
  assert.equal(config.apiKey, undefined);
});

test("DeepSeek exposes verified effort levels and sends none for off", async () => {
  const configured = configuredModel("gwdg/deepseek-v4.1-flash-1017");
  assert.deepEqual(getSupportedThinkingLevels(configured), ["off", "low", "medium", "high"]);
  for (const [reasoning, effort] of [["off", "none"], ["low", "low"], ["medium", "medium"], ["high", "high"]]) {
    const { request } = await run([], { model: configured, reasoning });
    assert.equal(request.reasoning_effort, effort);
    assert.equal(request.thinking, undefined);
  }
});

test("Qwen maps Pi high to the gateway's xhigh rather than its rejected high", async () => {
  const configured = configuredModel("gwdg/qwen3.8-27b");
  assert.deepEqual(getSupportedThinkingLevels(configured), ["off", "low", "medium", "high"]);
  for (const [reasoning, effort] of [["off", "none"], ["low", "low"], ["medium", "medium"], ["high", "xhigh"]]) {
    const { request } = await run([], { model: configured, reasoning });
    assert.equal(request.reasoning_effort, effort);
    assert.equal(request.chat_template_kwargs, undefined);
  }
});

test("GLM Flash does not advertise an off switch the gateway ignores", async () => {
  const configured = configuredModel("gwdg/glm-5.3-flash");
  assert.deepEqual(getSupportedThinkingLevels(configured), ["low", "medium", "high"]);
  const { request } = await run([], { model: configured, reasoning: "high" });
  assert.equal(request.reasoning_effort, "high");
  assert.equal(request.thinking, undefined);
});

test("unavailable GLM has native display without advertising unverified controls", async () => {
  const configured = configuredModel("gwdg/glm-5.3");
  assert.deepEqual(getSupportedThinkingLevels(configured), ["high"]);
  const { request, message } = await run([{ content: "<think>reason</think>answer" }], { model: configured, reasoning: "high" });
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.thinking, undefined);
  assert.equal(message.content[0].type, "thinking");
});

test("aborting preserves partial thinking and closes native block events", async () => {
  const controller = new AbortController();
  const { message, events } = await run([{ content: "<think>partial</thi" }], {
    signal: controller.signal,
    onProviderStreamEvent: (chunk) => {
      if (chunk.choices?.[0]?.finish_reason) controller.abort();
    },
  });
  assert.equal(message.stopReason, "aborted");
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "partial</thi" }]);
  assert.equal(events.at(-1).type, "error");
  assertBalanced(events);
});

test("stream failures flush buffered thinking rather than losing its last characters", async () => {
  let count = 0;
  const { message, events } = await run([{ content: "<think>partial</thi" }, { content: "ignored" }], {
    onProviderStreamEvent: () => { if (++count === 2) throw new Error("connection interrupted"); },
  });
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /connection interrupted/);
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "partial</thi" }]);
  assertBalanced(events);
});

test("native reasoning replay metadata is preserved even when the stream fails", async () => {
  let count = 0;
  const detail = { type: "reasoning.encrypted", data: "encrypted-data", id: "reason-1", index: 0 };
  const { message, events } = await run([{ reasoning_details: [detail] }, { content: "ignored" }], {
    onProviderStreamEvent: () => { if (++count === 2) throw new Error("connection interrupted"); },
  });
  assert.equal(message.stopReason, "error");
  assert.equal(message.content[0].thinkingSignature, '[{"type":"reasoning.encrypted","data":"encrypted-data","id":"reason-1","index":0}]');
  assertBalanced(events);
});

test("a malformed stream without finish_reason remains an error", async () => {
  const { message, events } = await run([{ content: "<think>reason</think>answer" }], { finish: null });
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /without finish_reason/);
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "reason" }, { type: "text", text: "answer" }]);
  assertBalanced(events);
});

test("thinking deltas arrive before the full HTTP response finishes", { timeout: 5000 }, async () => {
  const encoder = new TextEncoder();
  const frame = (delta, finish_reason = null) => encoder.encode(`data: ${JSON.stringify({
    id: "live", object: "chat.completion.chunk", created: 0, model: "test-model",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  let transport;
  let receivedThinking = false;
  const stream = streamTudagpt(model, context, {
    apiKey: "test-key", maxRetries: 0, signal: AbortSignal.timeout(4000),
    fetch: async () => new Response(new ReadableStream({
      start(controller) {
        transport = controller;
        controller.enqueue(frame({ content: "<think>streaming reason" }));
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  for await (const event of stream) {
    if (event.type === "thinking_delta") {
      assert.equal(event.delta, "streaming reason");
      receivedThinking = true;
      transport.enqueue(frame({ content: "</think>answer" }));
      transport.enqueue(frame({}, "stop"));
      transport.enqueue(encoder.encode("data: [DONE]\n\n"));
      transport.close();
    }
  }
  assert.equal(receivedThinking, true);
  assert.equal((await stream.result()).stopReason, "stop");
});

test("Pi provider composition preserves the catalog and actually uses the wrapper", async () => {
  const { loadExtensions } = await import(new URL("../../pi-coding-agent/dist/core/extensions/loader.js", piAiUrl));
  const { composeModelProvider } = await import(new URL("../../pi-coding-agent/dist/core/provider-composer.js", piAiUrl));
  const loaded = await loadExtensions([new URL("../extensions/tudagpt-thinking/index.ts", import.meta.url).pathname], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const [{ config }] = loaded.runtime.pendingProviderRegistrations;
  const composed = composeModelProvider("tudagpt", undefined, {
    getProvider: () => ({
      api: provider.api, baseUrl: model.baseUrl, apiKey: "test-key",
      compat: provider.compat, models: provider.models,
    }),
  }, config);
  assert.equal(composed.getModels().length, provider.models.length);
  const selected = composed.getModels().find((entry) => entry.id === "gwdg/qwen3.8-27b");
  assert.deepEqual(getSupportedThinkingLevels(selected), ["off", "low", "medium", "high"]);
  const { message, request } = await run([{ content: "<think>reason</think>answer" }], {
    model: selected, reasoning: "high", streamFunction: composed.streamSimple,
  });
  assert.equal(request.reasoning_effort, "xhigh");
  assert.deepEqual(visible(message), [{ type: "thinking", thinking: "reason" }, { type: "text", text: "answer" }]);
});

test("payload and response instrumentation still runs", async () => {
  let responseStatus;
  const { request } = await run([{ content: "answer" }], {
    onPayload: (payload) => ({ ...payload, temperature: 0.25 }),
    onResponse: (response) => { responseStatus = response.status; },
  });
  assert.equal(request.temperature, 0.25);
  assert.equal(responseStatus, 200);
});
