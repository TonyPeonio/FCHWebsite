// Lets Node load the assistant's TypeScript as it is: imports written without ".ts" (the portal's
// style) are found, and the AI service's library is swapped for the stand-in in this folder so no
// key or network is needed. Loaded by register.mjs.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = new URL(".", import.meta.url);
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("npm:@anthropic-ai/sdk")) return { url: new URL("fake-anthropic.mjs", here).href, shortCircuit: true };
  if (specifier.startsWith(".") && !/\.[a-z]+$/.test(specifier) && context.parentURL) {
    const withTs = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(withTs))) return { url: withTs.href, shortCircuit: true };
  }
  return next(specifier, context);
}
