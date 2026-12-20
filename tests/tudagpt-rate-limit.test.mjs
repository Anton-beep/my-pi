import assert from "node:assert/strict";
import { test } from "node:test";
import "./pi-runtime.mjs";

const { SlidingWindowRateLimiter } = await import("../extensions/tudagpt-thinking/rate-limit.ts");
const { createTudagptProvider } = await import("../extensions/tudagpt-thinking/provider.ts");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const model = {
  id: "test-model", name: "Test", api: "openai-completions", provider: "tudagpt",
  baseUrl: "https://example.invalid/api", reasoning: false, input: ["text"],
  contextWindow: 32768, maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { maxTokensField: "max_tokens", supportsStore: false, supportsReasoningEffort: false },
};
const context = { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }], timestamp: 0 }] };

function catalogContext(signal = new AbortController().signal) {
  return {
    allowNetwork: true,
    baseUrl: "https://example.invalid/api",
    signal,
    credential: { type: "api_key", key: "test-key" },
    publish: async (publication) => { publication.update?.(); return true; },
  };
}

function chatResponse() {
  const chunks = [
    { id: "chat-test", object: "chat.completion.chunk", created: 0, model: "test-model", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
    { id: "chat-test", object: "chat.completion.chunk", created: 0, model: "test-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

test("requests up to the limit are granted immediately", async () => {
  const limiter = new SlidingWindowRateLimiter(2, 1000);
  const started = performance.now();
  await limiter.acquire();
  await limiter.acquire();
  assert.ok(performance.now() - started < 100);
});

test("a request beyond the limit waits until the window frees a slot", async () => {
  const limiter = new SlidingWindowRateLimiter(2, 150);
  await limiter.acquire();
  await limiter.acquire();
  const started = performance.now();
  await limiter.acquire();
  assert.ok(performance.now() - started >= 130);
});

test("the default budget allows 60 requests and holds the 61st", async () => {
  const limiter = new SlidingWindowRateLimiter();
  for (let i = 0; i < 60; i++) await limiter.acquire();
  const controller = new AbortController();
  let granted = false;
  const pending = limiter.acquire(controller.signal).then(() => { granted = true; });
  await delay(50);
  assert.equal(granted, false);
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
});

test("waiting requests are granted in FIFO order", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 60);
  const order = [];
  await Promise.all([
    limiter.acquire().then(() => order.push(1)),
    limiter.acquire().then(() => order.push(2)),
    limiter.acquire().then(() => order.push(3)),
  ]);
  assert.deepEqual(order, [1, 2, 3]);
});

test("aborting while waiting rejects without consuming a slot", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 200);
  await limiter.acquire();
  const started = performance.now();
  const controller = new AbortController();
  const aborted = limiter.acquire(controller.signal);
  const queued = limiter.acquire();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(aborted, (error) => error.name === "AbortError");
  await queued;
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 180, `queued request should wait for the first slot, waited ${elapsed}ms`);
  assert.ok(elapsed < 280, `aborted request must not reserve a slot, waited ${elapsed}ms`);
});

test("an already-aborted signal rejects without consuming a slot", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 200);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(limiter.acquire(controller.signal), (error) => error.name === "AbortError");
  const started = performance.now();
  await limiter.acquire();
  assert.ok(performance.now() - started < 100);
});

test("aborting a request queued behind another waiter rejects promptly", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 300);
  await limiter.acquire();
  const first = limiter.acquire();
  const controller = new AbortController();
  const second = limiter.acquire(controller.signal);
  const started = performance.now();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(second, (error) => error.name === "AbortError");
  assert.ok(performance.now() - started < 150, `aborted waiter should reject promptly, took ${performance.now() - started}ms`);
  await first;
});

test("catalog refresh and chat completion share one rate-limit budget", async () => {
  const events = [];
  const limiter = new SlidingWindowRateLimiter(1, 150);
  const provider = createTudagptProvider({
    limiter,
    fetch: async () => {
      events.push({ endpoint: "models", at: performance.now() });
      return Response.json({ data: [] });
    },
  });
  await provider.refreshModels(catalogContext());
  const stream = provider.streamSimple(model, context, {
    apiKey: "test-key", maxRetries: 0,
    fetch: async () => {
      events.push({ endpoint: "chat", at: performance.now() });
      return chatResponse();
    },
  });
  const message = await stream.result();
  assert.equal(message.stopReason, "stop");
  assert.deepEqual(events.map((event) => event.endpoint), ["models", "chat"]);
  assert.ok(events[1].at - events[0].at >= 130, `chat request should wait for the shared budget, waited ${events[1].at - events[0].at}ms`);
});

test("aborting a queued chat completion cancels it without contacting the server", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 1000);
  await limiter.acquire();
  const provider = createTudagptProvider({ limiter });
  const controller = new AbortController();
  let contacted = false;
  const stream = provider.streamSimple(model, context, {
    apiKey: "test-key", maxRetries: 0, signal: controller.signal,
    fetch: async () => {
      contacted = true;
      return chatResponse();
    },
  });
  setTimeout(() => controller.abort(), 30);
  const events = [];
  for await (const event of stream) events.push(event);
  const message = await stream.result();
  assert.equal(contacted, false);
  assert.equal(message.stopReason, "aborted");
  assert.equal(events.at(-1).type, "error");
});

test("aborting a queued catalog refresh rejects without contacting the server", async () => {
  const limiter = new SlidingWindowRateLimiter(1, 1000);
  await limiter.acquire();
  const provider = createTudagptProvider({
    limiter,
    fetch: async () => { throw new Error("should not contact the server"); },
  });
  const controller = new AbortController();
  const refresh = provider.refreshModels(catalogContext(controller.signal));
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(refresh, (error) => error.name === "AbortError");
});
