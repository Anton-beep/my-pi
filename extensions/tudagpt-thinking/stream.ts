import {
  type AssistantMessage, type AssistantMessageEvent, type Model, type SimpleStreamOptions,
  type TranscriptContext, createAssistantMessageEventStream, openAICompletionsApi,
} from "@earendil-works/pi-ai/compat";
import type { SlidingWindowRateLimiter } from "./rate-limit.ts";

export function streamTudagpt(model: Model<"openai-completions">, context: TranscriptContext, options?: SimpleStreamOptions, limiter?: SlidingWindowRateLimiter) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant", provider: model.provider, api: model.api, model: model.id,
    timestamp: Date.now(), content: [], stopReason: "pending",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const indexes = new Map<number, number>();
  const open = new Set<number>();
  let mode: "prefix" | "thinking" | "text" = "prefix";
  let pending = "";
  let inlineIndex: number | undefined;
  let nativeThinking = false;

  function endBlock(contentIndex: number) {
    if (!open.delete(contentIndex)) return;
    const block = message.content[contentIndex];
    if (block.type === "toolCall") {
      stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
    } else {
      stream.push({
        type: block.type === "text" ? "text_end" : "thinking_end",
        contentIndex, content: block.type === "text" ? block.text : block.thinking, partial: message,
      });
    }
  }

  function emitInline(type: "text" | "thinking", delta: string) {
    if (!delta) return;
    if (inlineIndex === undefined || message.content[inlineIndex].type !== type) {
      if (inlineIndex !== undefined) endBlock(inlineIndex);
      inlineIndex = message.content.length;
      message.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
      open.add(inlineIndex);
      stream.push({ type: type === "text" ? "text_start" : "thinking_start", contentIndex: inlineIndex, partial: message });
    }
    const block = message.content[inlineIndex];
    if (block.type === "text") block.text += delta;
    else if (block.type === "thinking") block.thinking += delta;
    stream.push({ type: type === "text" ? "text_delta" : "thinking_delta", contentIndex: inlineIndex, delta, partial: message });
  }

  function feed(delta: string, final = false) {
    pending += delta;
    if (mode === "prefix") {
      const trimmed = pending.trimStart();
      if (!final && "<think>".startsWith(trimmed) && trimmed.length < "<think>".length) return;
      if (!nativeThinking && trimmed.startsWith("<think>")) {
        mode = "thinking";
        pending = trimmed.slice("<think>".length);
      } else {
        mode = "text";
      }
    }
    if (mode === "thinking") {
      const closing = "</think>";
      const end = pending.indexOf(closing);
      if (end !== -1) {
        emitInline("thinking", pending.slice(0, end));
        if (inlineIndex !== undefined) endBlock(inlineIndex);
        inlineIndex = undefined;
        pending = pending.slice(end + closing.length);
        mode = "text";
      } else {
        let keep = 0;
        if (!final) {
          for (let length = 1; length < closing.length; length++) {
            if (pending.endsWith(closing.slice(0, length))) keep = length;
          }
        }
        emitInline("thinking", pending.slice(0, pending.length - keep));
        pending = pending.slice(pending.length - keep);
      }
    }
    if (mode === "text") {
      emitInline("text", pending);
      pending = "";
    }
    if (final && inlineIndex !== undefined) {
      endBlock(inlineIndex);
      inlineIndex = undefined;
    }
  }

  (async () => {
    try {
      if (limiter) await limiter.acquire(options?.signal);
      const source = openAICompletionsApi().streamSimple(model, context, options);
      for await (const event of source) {
        const original = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
        Object.assign(message, original, { content: message.content });
        if (event.type === "start") {
          stream.push({ type: "start", partial: message });
        } else if (event.type === "text_delta") {
          feed(event.delta);
        } else if (event.type === "text_end") {
          feed("", true);
        } else if (event.type === "done" || event.type === "error") {
          for (const [sourceIndex, contentIndex] of indexes) {
            Object.assign(message.content[contentIndex], structuredClone(original.content[sourceIndex]));
          }
          feed("", true);
          for (const index of open) endBlock(index);
          if (event.type === "done") stream.push({ ...event, message });
          else stream.push({ ...event, error: message });
          stream.end();
          return;
        } else if (event.type !== "text_start") {
          const originalBlock = original.content[event.contentIndex];
          if (event.type === "thinking_start") nativeThinking = true;
          if (event.type === "toolcall_start") feed("", true);
          let contentIndex = indexes.get(event.contentIndex);
          if (contentIndex === undefined) {
            contentIndex = message.content.length;
            indexes.set(event.contentIndex, contentIndex);
            message.content.push(originalBlock.type === "thinking"
              ? { ...originalBlock, thinking: "" }
              : structuredClone(originalBlock));
            open.add(contentIndex);
          }
          const block = message.content[contentIndex];
          if (event.type === "thinking_delta" && block.type === "thinking") block.thinking += event.delta;
          if (event.type === "thinking_end" && block.type === "thinking" && originalBlock.type === "thinking") {
            Object.assign(block, originalBlock, { thinking: event.content });
          }
          if (originalBlock.type === "toolCall") Object.assign(block, structuredClone(originalBlock));
          if (event.type === "thinking_end" || event.type === "toolcall_end") {
            endBlock(contentIndex);
          } else {
            stream.push({ ...event, contentIndex, partial: message } as AssistantMessageEvent);
          }
        }
      }
      throw new Error("Tudagpt stream ended without a terminal event");
    } catch (error) {
      feed("", true);
      for (const index of open) endBlock(index);
      message.stopReason = options?.signal?.aborted ? "aborted" : "error";
      message.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: "error", reason: message.stopReason, error: message });
      stream.end();
    }
  })();
  return stream;
}
