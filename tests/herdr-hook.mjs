// Module-customization hook: maps the bare "herdr" specifier (only resolvable
// inside the Herdr runtime) to a local stub so mod modules can be imported
// under plain Node for unit tests. Also maps fs/promises specifiers to a shim
// that adds the runtime's `exists()` API, which Node's fs/promises no longer
// provides — mod code is written against the runtime surface, not Node's.
// Test files call register() before importing.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "herdr") {
    return { url: new URL("./herdr-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  // The shim itself must reach the real builtin — mapping its own imports here
  // would make it import itself and blow up on a circular namespace.
  const isShim = typeof context?.parentURL === "string" && context.parentURL.endsWith("fs-promises-shim.mjs");
  if (!isShim && (specifier === "fs/promises" || specifier === "node:fs/promises")) {
    return { url: new URL("./fs-promises-shim.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}