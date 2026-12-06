import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import reviewedModels from "./known-models.json" with { type: "json" };

type ChatModel = Model<"openai-completions">;
const knownModels = reviewedModels as Record<string, Partial<ChatModel>>;
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function tokenLimit(...values: unknown[]): number | undefined {
  return values.find((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0) as number | undefined;
}

function modalities(value: unknown): ChatModel["input"] | undefined {
  if (!Array.isArray(value) || !value.includes("text") || value.some((entry) => entry !== "text" && entry !== "image")) return;
  return [...new Set(value)] as ChatModel["input"];
}

function thinkingMap(value: unknown): ThinkingLevelMap | undefined {
  if (!Array.isArray(value)) return;
  const supported = new Set(value.filter((entry) => typeof entry === "string"));
  const entries = levels.map((level) => {
    const effort = level === "off" && supported.has("none") ? "none" : level;
    return [level, supported.has(effort) ? effort : null];
  });
  if (!entries.some(([, effort]) => effort !== null)) return;
  return Object.fromEntries(entries) as ThinkingLevelMap;
}

export function resolveCatalog(payload: unknown, baseUrl: string): { models: ChatModel[]; unknownIds: string[] } {
  const entries = record(payload).data;
  if (!Array.isArray(entries)) throw new Error("Invalid Tudagpt model catalog: expected a data array");
  const models = new Map<string, ChatModel>();
  const unknownIds: string[] = [];
  for (const entry of entries) {
    const server = record(entry);
    if (typeof server.id !== "string" || !server.id.trim() || /[\u0000-\u001f\u007f]/.test(server.id)) {
      throw new Error("Invalid Tudagpt model catalog: expected a nonempty model ID");
    }
    const id = server.id;
    const info = record(server.info);
    if (info.is_active === false || models.has(id)) continue;
    const raw = record(server.openai);
    const modelInfo = { ...record(raw.model_info), ...record(server.model_info) };
    const known = Object.hasOwn(knownModels, id);
    const fallback = known ? knownModels[id] : {};
    if (!known) unknownIds.push(id);
    const contextWindow = tokenLimit(server.context_window, server.context_length, raw.context_window,
      raw.context_length, modelInfo.context_window, modelInfo.max_input_tokens, fallback.contextWindow) ?? 8192;
    const maxTokens = Math.min(contextWindow, tokenLimit(server.max_output_tokens, server.max_tokens,
      raw.max_output_tokens, modelInfo.max_output_tokens, fallback.maxTokens) ?? 2048);
    const vision = typeof modelInfo.supports_vision === "boolean" ? modelInfo.supports_vision : undefined;
    const input = modalities(server.input) ?? modalities(record(server.architecture).input_modalities)
      ?? modalities(record(raw.architecture).input_modalities)
      ?? (vision !== undefined ? vision ? ["text", "image"] : ["text"] : undefined)
      ?? fallback.input ?? ["text"];
    const serverReasoning = typeof server.reasoning === "boolean" ? server.reasoning
      : typeof modelInfo.supports_reasoning === "boolean" ? modelInfo.supports_reasoning : undefined;
    const advertisedMap = thinkingMap(server.supported_reasoning_efforts ?? modelInfo.supported_reasoning_efforts);
    const reasoning = serverReasoning !== false && (advertisedMap !== undefined || fallback.reasoning === true);
    const thinkingLevelMap = reasoning ? advertisedMap ?? fallback.thinkingLevelMap : undefined;
    const effortSupported = reasoning && (advertisedMap !== undefined || fallback.compat?.supportsReasoningEffort === true);
    const name = [server.name, info.name, fallback.name, id].find((value) => typeof value === "string" && value.trim());
    models.set(id, {
      id, name: name as string, provider: "tudagpt", api: "openai-completions", baseUrl,
      contextWindow, maxTokens, input, reasoning,
      ...(thinkingLevelMap && { thinkingLevelMap: structuredClone(thinkingLevelMap) }),
      cost: structuredClone(fallback.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      compat: {
        maxTokensField: "max_tokens", supportsStore: false,
        ...fallback.compat,
        supportsReasoningEffort: effortSupported,
        ...(effortSupported && { thinkingFormat: "openai" }),
      },
    });
  }
  return { models: [...models.values()], unknownIds };
}
