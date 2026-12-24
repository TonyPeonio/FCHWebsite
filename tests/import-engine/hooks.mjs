// Swaps the portal's server calls (src/lib/api) and photo resizing (src/lib/photoPrep) for the
// stand-ins in this folder, so the import engine can run in Node. Loaded by register.mjs.
const here = new URL(".", import.meta.url);
export async function resolve(specifier, context, next) {
  if (specifier.endsWith("/lib/api")) return { url: new URL("mock-api.mjs", here).href, shortCircuit: true };
  if (specifier.endsWith("/lib/photoPrep")) return { url: new URL("mock-prep.mjs", here).href, shortCircuit: true };
  return next(specifier, context);
}
