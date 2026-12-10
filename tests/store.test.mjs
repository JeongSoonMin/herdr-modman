import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const { appHome } = await import("./herdr-stub.mjs");
const { saveState, writeJsonFile } = await import("../mods/modman/store.js");

test("saveState persists mods and layouts (regression: layouts used to be dropped)", async () => {
  const state = {
    mods: { demo: { installedSha: "abc123" } },
    layouts: { cozy: { source: { owner: "a", repo: "b" }, installedSha: "def456" } },
    disabled: {},
    settings: { autoCheck: false, lastAutoCheckAt: 42 },
  };
  await saveState(state);
  const raw = await fs.readFile(join(appHome(), "data", "modman", "state.json"), "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.mods.demo.installedSha, "abc123");
  assert.equal(parsed.layouts.cozy.source.repo, "b");
  assert.equal(parsed.settings.autoCheck, false);
});

test("writeJsonFile writes valid JSON with no temp files left behind", async () => {
  const dir = join(appHome(), "data", "modman", "test-write");
  const target = join(dir, "out.json");
  await writeJsonFile(target, { hello: "world" });
  const parsed = JSON.parse(await fs.readFile(target, "utf8"));
  assert.equal(parsed.hello, "world");
  const entries = await fs.readdir(dir);
  assert.deepEqual(
    entries.filter((e) => e.startsWith(".tmp-")),
    []
  );
});

test("writeJsonFile overwrites existing content", async () => {
  const target = join(appHome(), "data", "modman", "test-write", "out.json");
  await writeJsonFile(target, { v: 2 });
  const parsed = JSON.parse(await fs.readFile(target, "utf8"));
  assert.equal(parsed.v, 2);
});