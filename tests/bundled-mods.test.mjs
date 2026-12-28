import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { installBundledMods } = await import("../mods/modman/herdr-ops.js");
const { defaultState, joinPath } = await import("../mods/modman/store.js");

const SHA = "a".repeat(40);

test("installBundledMods installs mods/ from a layout clone and tracks them", async () => {
  stub.failCommands.add("herdr-app"); // no CLI → health check reports missingCli (ok)
  const cloneDir = mkdtempSync(join(tmpdir(), "bundled-"));
  try {
    await fs.mkdir(join(cloneDir, "mods", "demo"), { recursive: true });
    await fs.writeFile(join(cloneDir, "mods", "demo", "main.js"), "export default class {};\n");
    await fs.writeFile(join(cloneDir, "mods", "demo", "mod.json"), "{}\n");
    await fs.mkdir(join(cloneDir, "mods", "no-marker"), { recursive: true });
    await fs.writeFile(join(cloneDir, "mods", "no-marker", "README.md"), "not a mod\n");
    // Pre-existing install must be skipped, not overwritten.
    await fs.mkdir(join(stub.appHome(), "mods", "already"), { recursive: true });
    await fs.writeFile(join(stub.appHome(), "mods", "already", "main.js"), "original\n");

    const state = defaultState();
    const res = await installBundledMods(
      cloneDir,
      { owner: "a", repo: "b", branch: "main", subpath: "layouts/x.json" },
      SHA,
      state,
    );
    assert.deepEqual(res.installed, ["demo"]);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.failed, []);
    assert.equal(state.mods.demo.source.subpath, "mods/demo");
    assert.equal(state.mods.demo.installedSha, SHA);
    assert.equal(await fs.readFile(join(stub.appHome(), "mods", "demo", "main.js"), "utf8"), "export default class {};\n");
  } finally {
    stub.failCommands.delete("herdr-app");
    await fs.rm(cloneDir, { recursive: true, force: true });
  }
});

test("installBundledMods skips already-installed mods", async () => {
  stub.failCommands.add("herdr-app");
  const cloneDir = mkdtempSync(join(tmpdir(), "bundled-"));
  try {
    await fs.mkdir(join(cloneDir, "mods", "already"), { recursive: true });
    await fs.writeFile(join(cloneDir, "mods", "already", "main.js"), "upstream\n");
    const res = await installBundledMods(cloneDir, { owner: "a", repo: "b", branch: null }, SHA, defaultState());
    assert.deepEqual(res.installed, []);
    assert.deepEqual(res.skipped, ["already"]);
    assert.equal(await fs.readFile(join(stub.appHome(), "mods", "already", "main.js"), "utf8"), "original\n");
  } finally {
    stub.failCommands.delete("herdr-app");
    await fs.rm(cloneDir, { recursive: true, force: true });
  }
});
