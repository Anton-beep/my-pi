import { join } from "node:path";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createTudagptProvider } from "./provider.ts";

export default async function (pi: ExtensionAPI) {
  const notified = new Set<string>();
  const pending = new Set<string>();
  let ui: ExtensionContext["ui"] | undefined;
  let session = new AbortController();
  let initial = true;
  let bootstrapError: Error | undefined;

  function notifyUnknownModels() {
    if (!ui) return;
    const ids = [...pending].filter((id) => !notified.has(id)).sort();
    pending.clear();
    if (!ids.length) return;
    ui.notify(
      `Unrecognized Tudagpt models: ${ids.join(", ")}. Add reviewed metadata to extensions/tudagpt-thinking/known-models.json. `
      + "Missing metadata uses conservative defaults: 8192 context tokens, 2048 output tokens, text-only input and no adjustable thinking controls.",
      "warning",
    );
    for (const id of ids) notified.add(id);
  }

  const provider = createTudagptProvider({
    onCatalog: (ids) => {
      for (const id of ids) pending.add(id);
      notifyUnknownModels();
    },
  });
  pi.registerProvider(provider);

  async function updateSelectedModel(ctx: ExtensionContext) {
    if (ctx.model?.provider !== "tudagpt") return;
    const updated = ctx.modelRegistry.find("tudagpt", ctx.model.id);
    if (updated) await pi.setModel(updated);
    else ctx.ui.notify(`Tudagpt no longer advertises the selected model ${ctx.model.id}. Choose another model with /model.`, "warning");
  }

  async function refresh(ctx: ExtensionContext, manual = false) {
    const activeSession = session;
    try {
      const result = await ctx.modelRegistry.refresh({
        providers: ["tudagpt"], allowNetwork: true, force: true,
        signal: AbortSignal.any([activeSession.signal, ...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(15000)]),
      });
      if (activeSession.signal.aborted) return;
      if (result.aborted) throw new Error("Tudagpt model discovery was cancelled or timed out");
      const error = result.errors.get("tudagpt");
      if (error) throw error;
      await updateSelectedModel(ctx);
      if (manual) ctx.ui.notify("Tudagpt model catalog refreshed", "info");
    } catch (error) {
      if (!activeSession.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : "Tudagpt model discovery failed", "error");
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    session.abort();
    session = new AbortController();
    notified.clear();
    ui = ctx.hasUI ? ctx.ui : undefined;
    if (initial) {
      initial = false;
      if (bootstrapError) ctx.ui.notify(bootstrapError.message, "error");
      else await updateSelectedModel(ctx);
    } else await refresh(ctx);
    notifyUnknownModels();
  });
  pi.on("session_shutdown", () => { session.abort(); ui = undefined; });
  pi.registerCommand("tudagpt-refresh", {
    description: "Fetch the live Tudagpt model catalog and report unrecognized models",
    handler: async (_args, ctx) => { await refresh(ctx, true); },
  });

  try {
    const agentDir = getAgentDir();
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"),
      modelsStore: new InMemoryModelsStore(), allowModelNetwork: false,
    });
    runtime.registerNativeProvider(provider);
    await runtime.refresh({ providers: ["tudagpt"], allowNetwork: false });
    const result = await runtime.refresh({
      providers: ["tudagpt"], allowNetwork: true, signal: AbortSignal.timeout(15000),
    });
    bootstrapError = result.aborted ? new Error("Tudagpt model discovery was cancelled or timed out") : result.errors.get("tudagpt");
  } catch {
    bootstrapError = new Error("Tudagpt startup model discovery failed; try /tudagpt-refresh");
  }
}
