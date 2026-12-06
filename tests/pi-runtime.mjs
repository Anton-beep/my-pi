import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = mkdtempSync(join(tmpdir(), "pi-tudagpt-tests-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
const piAiEntry = require.resolve.paths("@earendil-works/pi-ai")
  .map((path) => join(path, "@earendil-works/pi-ai/dist/index.js")).find(existsSync);
assert.ok(piAiEntry, "Set NODE_PATH to the node_modules directory containing Pi");
export const piAiUrl = pathToFileURL(piAiEntry);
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
