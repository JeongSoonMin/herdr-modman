// fs/promises stand-in for tests: the Herdr runtime's injected fs surface
// includes `exists`, which plain Node removed years ago (see RECIPE.md
// "Watch out"). Mapping both specifiers to this module keeps mod code
// testable under `node --test` without diverging from the runtime contract.
// Everything else passes through untouched.
import * as fsp from "node:fs/promises";

export * from "node:fs/promises";

/** Mirrors the runtime's exists(): boolean, never throws on missing paths. */
export async function exists(targetPath) {
  try {
    await fsp.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

// Default-import compatibility (`import fs from "fs/promises"` style callers).
const shim = { ...fsp, exists };
export default shim;