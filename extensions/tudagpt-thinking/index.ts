import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamTudagpt } from "./stream.ts";

export default function (pi: ExtensionAPI) {
  pi.registerProvider("tudagpt", {
    api: "openai-completions",
    streamSimple: (model, context, options) => streamTudagpt(model as Parameters<typeof streamTudagpt>[0], context, options),
  });
}
