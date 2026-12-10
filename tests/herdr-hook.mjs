// Module-customization hook: maps the bare "herdr" specifier (only resolvable
// inside the Herdr runtime) to a local stub so mod modules can be imported
// under plain Node for unit tests. Test files call register() before importing.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "herdr") {
    return { url: new URL("./herdr-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}