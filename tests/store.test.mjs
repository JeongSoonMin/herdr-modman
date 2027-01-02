import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { appHome } = stub;
const { saveState, writeJsonFile, atomicSwapDir, loadState, withTransientRetry, isTransientFsError } =
  await import("../mods/modman/store.js");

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

test("atomicSwapDir embeds Windows paths as literals — no $args reliance", async () => {
  // Regression: `powershell -Command` does not bind trailing argv to $args, so the old
  // "...$args[0]...$args[1]" script ran with empty paths and every Windows update/restore
  // failed at the swap. The command text must contain the quoted paths themselves.
  stub.setPlatformOverride("windows");
  try {
    const dir = join(appHome(), "data", "modman", "swap-win");
    const stageDir = join(dir, "stage");
    const targetDir = join(dir, "target");
    await fs.mkdir(stageDir, { recursive: true });

    stub.execCalls.length = 0;
    try {
      // powershell usually cannot run on macOS runners — the argv shape is what matters.
      await atomicSwapDir(stageDir, targetDir);
    } catch {
      /* expected off-Windows */
    }

    const call = stub.execCalls.find((c) => c.cmd === "powershell");
    assert.ok(call, "expected a powershell invocation on the Windows branch");
    assert.deepEqual(call.args.slice(0, 2), ["-NoProfile", "-Command"]);
    const script = call.args[2];
    assert.doesNotMatch(script, /\$args/, "script must not rely on $args binding");

    // Paths embedded as single-quoted literals with backslashes (joinPath yields "/").
    const lit = (p) => `'${p.replace(/\//g, "\\")}'`;
    assert.ok(script.includes(lit(targetDir)), `target path literal missing from: ${script}`);
    assert.ok(script.includes(lit(stageDir)), `stage path literal missing from: ${script}`);

    // Fail-fast ordering: a failed Remove-Item must not fall through to Move-Item.
    assert.match(script, /\$ErrorActionPreference = 'Stop'/);
    assert.match(script, /catch \{ Write-Error \$_; exit 1 \}/);
    assert.ok(!call.args.includes(targetDir), "paths must travel inside the script only");
  } finally {
    stub.setPlatformOverride(null);
  }
});

test("loadState quarantines a corrupt state file without any shell command", async () => {
  // Regression: the quarantine used exec("mv"), which fails silently wherever no POSIX
  // shell exists (Windows) — the corrupt file stayed and was overwritten by the next save.
  const dir = join(appHome(), "data", "modman");
  await fs.mkdir(dir, { recursive: true });
  const p = join(dir, "state.json");
  const corruptText = "{ not json !!";
  await fs.writeFile(p, corruptText);

  stub.execCalls.length = 0;
  const state = await loadState();
  assert.deepEqual(state.mods, {}); // default state rendered instead of a crash

  const quarantined = (await fs.readdir(dir)).filter((n) => n.startsWith("state.json.corrupt-"));
  assert.equal(quarantined.length, 1);
  assert.equal(await fs.readFile(join(dir, quarantined[0]), "utf8"), corruptText);
  await assert.rejects(() => fs.readFile(p, "utf8"), /ENOENT/); // original moved aside
  assert.deepEqual(stub.execCalls, [], "quarantine must not depend on exec at all");
});

test("withTransientRetry retries transient errors with backoff and rethrows others immediately", async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) {
      const e = new Error("resource busy");
      e.code = "EBUSY";
      throw e;
    }
    return "ok";
  };
  assert.equal(await withTransientRetry(flaky, { baseDelayMs: 1 }), "ok");
  assert.equal(calls, 3);

  let permanent = 0;
  await assert.rejects(
    withTransientRetry(async () => {
      permanent += 1;
      const e = new Error("missing");
      e.code = "ENOENT";
      throw e;
    }, { baseDelayMs: 1 }),
    /missing/,
  );
  assert.equal(permanent, 1, "non-transient errors must not be retried");

  // Lock wording without a .code (some runtime fs errors) is transient too.
  let byMessage = 0;
  const lockedByMessage = async () => {
    byMessage += 1;
    if (byMessage === 1) throw new Error("The process cannot access the file because it is being used by another process");
    return true;
  };
  assert.equal(await withTransientRetry(lockedByMessage, { baseDelayMs: 1 }), true);
  assert.equal(byMessage, 2);

  // Exhausted transient errors rethrow the last one rather than resolve.
  let exhausted = 0;
  await assert.rejects(
    withTransientRetry(async () => {
      exhausted += 1;
      const e = new Error("still busy");
      e.code = "EPERM";
      throw e;
    }, { attempts: 3, baseDelayMs: 1 }),
    /still busy/,
  );
  assert.equal(exhausted, 3);
});

test("isTransientFsError classifies lock errors only", () => {
  const withCode = (code) => Object.assign(new Error("x"), { code });
  assert.ok(isTransientFsError(withCode("EBUSY")));
  assert.ok(isTransientFsError(withCode("EPERM")));
  assert.ok(isTransientFsError(withCode("ENOTEMPTY")));
  assert.ok(!isTransientFsError(withCode("ENOENT")));
  assert.ok(!isTransientFsError(new Error("plain failure")));
  assert.ok(isTransientFsError(new Error("file is locked")));
});

test("atomicSwapDir escapes single quotes in Windows paths", async () => {
  const weird = join(appHome(), "data", "modman", "o'brien stage");
  await fs.mkdir(weird, { recursive: true });
  stub.setPlatformOverride("windows");
  try {
    stub.execCalls.length = 0;
    try {
      await atomicSwapDir(weird, join(appHome(), "data", "modman", "o'brien target"));
    } catch {
      /* expected off-Windows */
    }
    const script = stub.execCalls.find((c) => c.cmd === "powershell")?.args[2] ?? "";
    assert.ok(script.includes(`'${weird.replace(/\//g, "\\").replace(/'/g, "''")}'`), `quote escaping missing from: ${script}`);
  } finally {
    stub.setPlatformOverride(null);
  }
});
test("removals survive a save/load round trip and default to {}", async () => {
  const statePath2 = join(appHome(), "data", "modman", "state.json");
  const removals = { "jesomi-diary": { "files-editor": { id: "files", parentId: "panel-body" } } };
  await fs.mkdir(join(appHome(), "data", "modman"), { recursive: true });
  await fs.writeFile(statePath2, JSON.stringify({ version: 1, mods: {}, layouts: {}, disabled: {}, removals, settings: {} }));

  // The real flow: load (which captures the CAS snapshot), mutate, save.
  const state = await loadState();
  assert.deepEqual(state.removals, removals);
  state.settings.autoCheck = false;
  await saveState(state);
  const loaded = await loadState();
  assert.deepEqual(loaded.removals, removals);
  assert.equal(loaded.settings.autoCheck, false);

  // Older state files carry no removals map; loading must not crash or invent one.
  await fs.writeFile(statePath2, JSON.stringify({ version: 1, mods: {} }));
  const legacy = await loadState();
  assert.deepEqual(legacy.removals, {});
});

test("saveState refuses to clobber a state.json changed on disk since load", async () => {
  const statePath2 = join(appHome(), "data", "modman", "state.json");
  await fs.mkdir(join(appHome(), "data", "modman"), { recursive: true });
  await fs.writeFile(statePath2, JSON.stringify({ version: 1, mods: { mine: {} }, settings: {} }));
  const state = await loadState();
  // Another writer commits while this copy holds its snapshot.
  await fs.writeFile(statePath2, JSON.stringify({ version: 1, mods: { theirs: {} }, settings: {} }));
  state.mods.mine2 = {};
  await assert.rejects(() => saveState(state), /changed on disk/i);
  // The other writer's content survived; the rejected save changed nothing.
  const raw = JSON.parse(await fs.readFile(statePath2, "utf8"));
  assert.deepEqual(Object.keys(raw.mods), ["theirs"]);
  // The CAS snapshot is untouched by the failed save, so a reload-then-save works.
  const fresh = await loadState();
  fresh.mods.mine3 = {};
  await saveState(fresh);
  const after = JSON.parse(await fs.readFile(statePath2, "utf8"));
  assert.deepEqual(Object.keys(after.mods).sort(), ["mine3", "theirs"]);
});

test("pendingUpdateSummary survives the save/load round trip and sanitizes junk", async () => {
  const statePath2 = join(appHome(), "data", "modman", "state.json");
  await fs.mkdir(join(appHome(), "data", "modman"), { recursive: true });

  // The handover slot defaults to null and round-trips a summary.
  const fresh = await loadState();
  assert.equal(fresh.settings.pendingUpdateSummary, null);
  fresh.settings.pendingUpdateSummary = { level: "warning", text: "Updated 2 · synced 1/1" };
  await saveState(fresh);
  const reloaded = await loadState();
  assert.deepEqual(reloaded.settings.pendingUpdateSummary, { level: "warning", text: "Updated 2 · synced 1/1" });

  // Junk in the slot (hand-edited file, older writer) sanitizes to null —
  // the init pickup must never render a broken status line.
  await fs.writeFile(statePath2, JSON.stringify({
    version: 1,
    mods: {},
    settings: { pendingUpdateSummary: { level: "hacked", text: 42 } },
  }));
  assert.equal((await loadState()).settings.pendingUpdateSummary, null);
  await fs.writeFile(statePath2, JSON.stringify({
    version: 1,
    mods: {},
    settings: { pendingUpdateSummary: { level: "error", text: "kept", extra: "dropped" } },
  }));
  assert.deepEqual((await loadState()).settings.pendingUpdateSummary, { level: "error", text: "kept" });
});

test("atomicSwapDir preserves ignored entries from the replaced target", async () => {
  const base = join(appHome(), "data", "modman", "swap-preserve");
  const targetDir = join(base, "target");
  const stageDir = join(base, "stage");
  await fs.mkdir(join(targetDir, "node_modules"), { recursive: true });
  await fs.writeFile(join(targetDir, ".modman.json"), "{}");
  await fs.writeFile(join(targetDir, "node_modules", "x.js"), "x");
  await fs.writeFile(join(targetDir, "main.js"), "// old\n");
  await fs.mkdir(stageDir, { recursive: true });
  await fs.writeFile(join(stageDir, "main.js"), "// new\n");

  await atomicSwapDir(stageDir, targetDir);

  assert.equal(await fs.readFile(join(targetDir, "main.js"), "utf8"), "// new\n");
  assert.equal(await fs.readFile(join(targetDir, ".modman.json"), "utf8"), "{}");
  assert.equal(await fs.readFile(join(targetDir, "node_modules", "x.js"), "utf8"), "x");
  // The stage directory was moved, not copied.
  assert.equal(await fs.stat(join(stageDir)).then(() => true, () => false), false);
});

test("atomicSwapDir leaves the target intact when the stage move fails", async () => {
  const base = join(appHome(), "data", "modman", "swap-fail");
  const targetDir = join(base, "target");
  await fs.mkdir(targetDir, { recursive: true });
  await fs.writeFile(join(targetDir, "main.js"), "// old\n");
  const stageDir = join(base, "stage"); // never created: the stage move must fail

  // Either the shell reports the failed move or the swap wrapper does.
  await assert.rejects(() => atomicSwapDir(stageDir, targetDir), /No such file or directory|Swap failed/);
  assert.equal(await fs.readFile(join(targetDir, "main.js"), "utf8"), "// old\n");
  assert.equal(await fs.readdir(targetDir).then((e) => e.sort().join(",")), "main.js");
});

test("saveState serializes concurrent saves of the same state", async () => {
  const state = await loadState();
  state.mods = { first: { installedSha: "aaa" } };
  const p1 = saveState(state);
  // Mutate again before the queued first save runs; the second save must see
  // the first save's committed snapshot as its CAS baseline.
  state.mods = { first: { installedSha: "aaa" }, second: { installedSha: "bbb" } };
  const p2 = saveState(state);
  await Promise.all([p1, p2]);
  const parsed = JSON.parse(await fs.readFile(join(appHome(), "data", "modman", "state.json"), "utf8"));
  assert.deepEqual(Object.keys(parsed.mods).sort(), ["first", "second"]);
});
