import { envApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { resolveCatalog } from "./catalog.ts";
import { SlidingWindowRateLimiter, TUDAGPT_REQUESTS_PER_MINUTE, TUDAGPT_RATE_WINDOW_MS } from "./rate-limit.ts";
import { streamTudagpt } from "./stream.ts";

export function createTudagptProvider(options: {
  fetch?: typeof fetch;
  onCatalog?: (unknownIds: string[]) => void;
  limiter?: SlidingWindowRateLimiter;
} = {}): Provider<"openai-completions"> {
  let models: Model<"openai-completions">[] = [];
  const limiter = options.limiter ?? new SlidingWindowRateLimiter(TUDAGPT_REQUESTS_PER_MINUTE, TUDAGPT_RATE_WINDOW_MS);
  return {
    id: "tudagpt", name: "TUDaGPT 2 (Open WebUI)",
    auth: { apiKey: envApiKeyAuth("Tudagpt API key", []) },
    getModels: () => models,
    refreshModels: async (context) => {
      if (!context.allowNetwork) return;
      context.signal.throwIfAborted();
      try {
        if (!context.baseUrl) throw new Error("Configure the Tudagpt baseUrl in models.json");
        const apiKey = context.credential?.type === "api_key" ? context.credential.key : undefined;
        if (!apiKey) throw new Error("Configure a Tudagpt API key with /login tudagpt");
        const baseUrl = context.baseUrl.replace(/\/+$/, "");
        const url = new URL(`${baseUrl}/models`);
        await limiter.acquire(context.signal);
        let response: Response;
        try {
          response = await (options.fetch ?? globalThis.fetch)(url, {
            headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(10000)]),
            cache: "no-store", redirect: "error",
          });
        } catch {
          throw new Error("Tudagpt model catalog request failed or timed out");
        }
        if (!response.ok) throw new Error(`Tudagpt model catalog request failed (HTTP ${response.status})`);
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new Error("Tudagpt model catalog response is not valid JSON");
        }
        const catalog = resolveCatalog(payload, baseUrl);
        const published = await context.publish({ update: () => { models = catalog.models; } });
        if (published) options.onCatalog?.(catalog.unknownIds);
      } catch (error) {
        if (!context.signal.aborted) await context.publish({ update: () => { models = []; } });
        throw error;
      }
    },
    stream: (model, context, streamOptions) => streamTudagpt(model, context, streamOptions, limiter),
    streamSimple: (model, context, streamOptions) => streamTudagpt(model, context, streamOptions, limiter),
  };
}
