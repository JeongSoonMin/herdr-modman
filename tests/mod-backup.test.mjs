// Mod backup snapshot lifecycle (herdr-ops.js): create/list/prune, restore of
// snapshot and legacy flat entries, delete, rollback delegation — plus the
// store-level guarantee that snapshot sidecar files never pollute hashes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
// Keep health checks deterministic and fast: with only /usr/bin:/bin on PATH,
// checkModHealth's first candidate fails instantly (the stub maps ENOENT to
// code 1) instead of running the real herdr-app CLI against synthetic dirs.
process.env.PATH = "/usr/bin:/bin";

const { appHome } = stub;
const ops = await import("../mods/modman/herdr-ops.js");
const store = await import("../mods/modman/store.js");

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);

function modDir(name) {
  return join(appHome(), "mods", name);
}
function backupRoot(name) {
  return join(appHome(), "data", "modman", "backups", name);
}
async function writeModFiles(name, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(modDir(name), rel);
    await fs.mkdir(dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
}
async function readModFile(name, rel) {
  return fs.readFile(join(modDir(name), rel), "utf8");
}

// Local existence check: this file's static fs import links before register()
// runs, so it is plain Node's fs/promises — which has no exists(). (The mod
// modules get the runtime-shaped shim via dynamic imports after register().)
async function pathExists(targetPath) {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

test("parseModBackupDir accepts snapshot dir names and rejects everything else", () => {
  assert.deepEqual(ops.parseModBackupDir("1730000000000-abc1234"), {
    dirName: "1730000000000-abc1234",
    ts: 1730000000000,
    label: "abc1234",
  });
  assert.equal(ops.parseModBackupDir("1730000000000-legacy").label, "legacy");
  assert.equal(ops.parseModBackupDir("1730000000000-local").label, "local");
  assert.equal(ops.parseModBackupDir(""), null);
  assert.equal(ops.parseModBackupDir(null), null);
  assert.equal(ops.parseModBackupDir("abc-def"), null); // no timestamp prefix
  assert.equal(ops.parseModBackupDir("1730000000000-abc123"), null); // label too short
  assert.equal(ops.parseModBackupDir("17300000000x-abc1234"), null); // non-numeric ts
});

test("createModBackup snapshots live files, writes the SHA sidecar and prunes old snapshots", async () => {
  await writeModFiles("bk-snap", { "main.js": "// v1\n", "mod.json": "{}" });
  const e1 = await ops.createModBackup("bk-snap", { sha: SHA_A });
  assert.equal(e1.kind, "snapshot");
  assert.equal(e1.label, "aaaaaaa");
  assert.ok(e1.dirName.endsWith("-aaaaaaa"));
  assert.equal(await fs.readFile(join(backupRoot("bk-snap"), e1.dirName, "main.js"), "utf8"), "// v1\n");
  const marker = JSON.parse(
    await fs.readFile(join(backupRoot("bk-snap"), e1.dirName, ".modman-snapshot.json"), "utf8")
  );
  assert.equal(marker.sha, SHA_A);

  // Three more snapshots push the first one out (keep = MOD_BACKUP_KEEP).
  await writeModFiles("bk-snap", { "main.js": "// v2\n" });
  const e2 = await ops.createModBackup("bk-snap", { sha: SHA_B });
  await writeModFiles("bk-snap", { "main.js": "// v3\n" });
  await ops.createModBackup("bk-snap", { sha: SHA_C });
  await writeModFiles("bk-snap", { "main.js": "// v4\n" });
  const e4 = await ops.createModBackup("bk-snap", { sha: SHA_D });

  assert.equal(await pathExists(join(backupRoot("bk-snap"), e1.dirName)), false); // pruned
  assert.equal(await pathExists(join(backupRoot("bk-snap"), e2.dirName)), true);
  assert.equal(await pathExists(join(backupRoot("bk-snap"), e4.dirName)), true);
  const list = await ops.listModBackups("bk-snap");
  assert.deepEqual(list.map((b) => b.label), ["ddddddd", "ccccccc", "bbbbbbb"]);

  // Unknown/missing SHAs: no live mod → nothing to back up; no SHA → "local".
  assert.equal(await ops.createModBackup("bk-missing-mod"), null);
  await writeModFiles("bk-local", { "main.js": "// l\n" });
  const localEntry = await ops.createModBackup("bk-local", {});
  assert.equal(localEntry.label, "local");
  assert.equal(localEntry.sha, null);
});

test("listModBackups sorts newest first and surfaces flat legacy content", async () => {
  const root = backupRoot("bk-list");
  await fs.mkdir(join(root, "2000000000000-abc1234"), { recursive: true });
  await fs.mkdir(join(root, "3000000000000-def5678"), { recursive: true });
  await fs.writeFile(
    join(root, "3000000000000-def5678", ".modman-snapshot.json"),
    JSON.stringify({ ts: 3000000000000, sha: SHA_B, label: "def5678" })
  );
  await fs.writeFile(join(root, "stray.txt"), "x"); // flat content → legacy entry

  const list = await ops.listModBackups("bk-list", 1234);
  assert.deepEqual(list.map((b) => b.kind), ["snapshot", "snapshot", "legacy"]);
  assert.equal(list[0].sha, SHA_B); // sidecar recovers the full SHA
  assert.equal(list[1].sha, null); // no sidecar → unknown SHA
  assert.equal(list[2].ts, 1234); // fallbackTs hint for undated legacy content
  assert.deepEqual(await ops.listModBackups("bk-nonexistent"), []);
});

test("restoreModBackup replaces live files and records the snapshot's SHA", async () => {
  // Snapshot v1 (with an extra file), then let the live copy drift to v2.
  await writeModFiles("bk-restore", { "main.js": "// old\n", "keep.txt": "kept" });
  const entry = await ops.createModBackup("bk-restore", { sha: SHA_A });
  await fs.rm(modDir("bk-restore"), { recursive: true, force: true });
  await writeModFiles("bk-restore", { "main.js": "// new\n", "extra.txt": "x" });

  const state = await store.loadState();
  state.mods["bk-restore"] = { installedSha: SHA_B };
  await ops.restoreModBackup("bk-restore", entry, state);

  assert.equal(await readModFile("bk-restore", "main.js"), "// old\n"); // full replacement…
  assert.equal(await readModFile("bk-restore", "keep.txt"), "kept"); // …snapshot content wins…
  assert.equal(await pathExists(join(modDir("bk-restore"), "extra.txt")), false); // …drift-only files gone
  assert.equal(
    await pathExists(join(modDir("bk-restore"), ".modman-snapshot.json")),
    false,
    "sidecar must not leak into the live mod"
  );
  assert.equal(state.mods["bk-restore"].installedSha, SHA_A); // snapshot SHA beats drift
  assert.ok(state.mods["bk-restore"].hashes?.fileCount >= 2);
});

test("restoreModBackup migrates and restores flat legacy content", async () => {
  // Pre-scheme shape: flat files directly under backups/<name>/.
  const root = backupRoot("bk-legacy");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(join(root, "main.js"), "// flat\n");
  await writeModFiles("bk-legacy", { "main.js": "// live\n" });

  const list = await ops.listModBackups("bk-legacy");
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, "legacy");

  const state = await store.loadState();
  state.mods["bk-legacy"] = { backupSha: SHA_B };
  await ops.restoreModBackup("bk-legacy", list[0], state);

  assert.equal(await readModFile("bk-legacy", "main.js"), "// flat\n");
  assert.equal(state.mods["bk-legacy"].installedSha, SHA_B); // legacy falls back to meta.backupSha

  // The migration moved the flat content into a "-legacy" snapshot dir, so the
  // same backup now lists as a regular (label "legacy") snapshot entry.
  const dirs = (await fs.readdir(root)).filter((n) => n.endsWith("-legacy"));
  assert.equal(dirs.length, 1);
  const after = await ops.listModBackups("bk-legacy");
  assert.deepEqual(after.map((b) => [b.kind, b.label]), [["snapshot", "legacy"]]);
});

test("deleteModBackup removes one snapshot, clears flat legacy files, rejects unknown entries", async () => {
  await writeModFiles("bk-del", { "main.js": "// x\n" });
  const e1 = await ops.createModBackup("bk-del", { sha: SHA_A });
  await writeModFiles("bk-del", { "main.js": "// y\n" });
  const e2 = await ops.createModBackup("bk-del", { sha: SHA_B });

  await ops.deleteModBackup("bk-del", e1);
  const left = await ops.listModBackups("bk-del");
  assert.deepEqual(left.map((b) => b.dirName), [e2.dirName]);

  // Legacy flat content deletes entry-by-entry (no migration involved).
  const root = backupRoot("bk-del-legacy");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(join(root, "main.js"), "// flat\n");
  await fs.writeFile(join(root, "notes.txt"), "n");
  const legacyList = await ops.listModBackups("bk-del-legacy");
  assert.equal(legacyList[0].kind, "legacy");
  await ops.deleteModBackup("bk-del-legacy", legacyList[0]);
  assert.deepEqual(await fs.readdir(root), []);

  await assert.rejects(() => ops.deleteModBackup("bk-del", { kind: "weird" }), /Unknown backup entry/);
});

test("rollbackMod throws without backups and restores the newest entry otherwise", async () => {
  await assert.rejects(() => ops.rollbackMod("bk-ghost", { mods: {} }), /No backup found/);

  await writeModFiles("bk-rb", { "main.js": "// v1\n" });
  await ops.createModBackup("bk-rb", { sha: SHA_A });
  await writeModFiles("bk-rb", { "main.js": "// v2\n" });

  const state = await store.loadState();
  await ops.rollbackMod("bk-rb", state); // picks the only (newest) entry
  assert.equal(await readModFile("bk-rb", "main.js"), "// v1\n");
  assert.equal(state.mods["bk-rb"].installedSha, SHA_A);
});

test("restoreModBackup copies flat legacy content when no mv is available", async () => {
  // Simulates a host where POSIX `mv` cannot run (but sh can): migration's direct
  // exec("mv") fails, so restore must copy the flat entries into a staging dir instead.
  const root = backupRoot("bk-flat-nowhere");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(join(root, "main.js"), "// flat\n");
  await writeModFiles("bk-flat-nowhere", { "main.js": "// live\n" });

  // Injected per-command: the final atomicSwapDir still resolves real mv inside sh.
  stub.failCommands.add("mv");
  try {
    const list = await ops.listModBackups("bk-flat-nowhere");
    assert.equal(list[0].kind, "legacy");
    await ops.restoreModBackup("bk-flat-nowhere", list[0], await store.loadState());
    assert.equal(await readModFile("bk-flat-nowhere", "main.js"), "// flat\n");
  } finally {
    stub.failCommands.delete("mv");
  }

  // The staging copies are cleaned up afterwards.
  const tmpDir = join(appHome(), "data", "modman", "tmp");
  assert.deepEqual(await fs.readdir(tmpDir).catch(() => []), []);
});

test("restoreModBackup aborts without touching live files when no swap shell exists", async () => {
  // The staged copy happens before any deletion, so an unusable swap must reject
  // while the live mod stays intact — never a half-deleted directory.
  const root = backupRoot("bk-noshell");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(join(root, "main.js"), "// flat\n");
  await writeModFiles("bk-noshell", { "main.js": "// live\n" });

  stub.failCommands.add("mv");
  stub.failCommands.add("sh"); // atomicSwapDir's POSIX branch cannot run at all
  stub.failCommands.add("powershell"); // ...nor its Windows branch
  try {
    const list = await ops.listModBackups("bk-noshell");
    const state = await store.loadState();
    await assert.rejects(
      () => ops.restoreModBackup("bk-noshell", list[0], state),
      /command not found/,
    );
    assert.equal(await readModFile("bk-noshell", "main.js"), "// live\n"); // untouched
  } finally {
    stub.failCommands.delete("mv");
    stub.failCommands.delete("sh");
    stub.failCommands.delete("powershell");
  }

  const tmpDir = join(appHome(), "data", "modman", "tmp");
  assert.deepEqual(await fs.readdir(tmpDir).catch(() => []), []);
});

test("hashDirectory ignores the snapshot sidecar file", async () => {
  const dir = join(appHome(), "mods", "bk-hash");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, "main.js"), "// h\n");
  await fs.writeFile(join(dir, ".modman-snapshot.json"), "{}");
  const hashed = await store.hashDirectory(dir);
  assert.equal(hashed.fileCount, 1);
  assert.deepEqual(Object.keys(hashed.files), ["main.js"]);
});