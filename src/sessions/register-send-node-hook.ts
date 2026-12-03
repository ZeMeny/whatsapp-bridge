/**
 * Install the sendNode rewrite before Baileys is evaluated.
 * Static imports of this module must come before any import of "baileys".
 */
import { registerHooks } from "node:module";
import { patchBaileysSocketSource } from "./send-node-gate.js";

function sourceText(source: unknown): string {
  if (typeof source === "string") return source;
  if (source instanceof Uint8Array) return Buffer.from(source).toString("utf8");
  return "";
}

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.includes("/baileys/lib/Socket/socket.js")) return loaded;
    const text = sourceText(loaded.source);
    if (text === "") return loaded;
    return {
      format: loaded.format ?? "module",
      source: patchBaileysSocketSource(text),
      shortCircuit: true,
    };
  },
});
