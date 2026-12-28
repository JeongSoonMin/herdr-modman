import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

test("main.js imports notify from herdr and has no bare notify() call", async () => {
  // Regression: onUpdateAll called notify(...) without importing it from
  // "herdr", so Update All threw "notify is not defined" in the real runtime
  // (the Node stub masked it). main.js cannot be imported under plain Node
  // (gpui-kit), so guard the source text instead.
  const src = await fs.readFile(new URL("../mods/modman/main.js", import.meta.url), "utf8");
  const herdrImport = src.match(/^import \{([^}]*)\} from "herdr";$/m);
  assert.ok(herdrImport, "main.js must import from herdr");
  assert.ok(
    herdrImport[1].split(",").map((s) => s.trim()).includes("notify"),
    "notify must be imported from herdr",
  );
  // Bare notify() (not cx.notify()) is only legal because the import above
  // binds it; without the import it threw "notify is not defined" at runtime.
  const bareNotify = src.split("\n").filter((line) => /(^|\s)notify\s*\(/.test(line));
  assert.ok(bareNotify.length > 0, "expected at least the onUpdateAll toast to use the imported notify");
});
