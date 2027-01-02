import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
// Point appHome at a scratch dir BEFORE the first call so IO tests never touch
// the real ~/.config/herdr-app.
process.env.HERDR_MODMAN_TEST_HOME = mkdtempSync(join(tmpdir(), "modman-keys-test-"));

const keys = await import("../mods/modman/keys.js");

test("parseSectionInput accepts global/terminal and validates layout:/mod: targets", () => {
  assert.deepEqual(keys.parseSectionInput("global"), { ok: true, section: "global" });
  assert.deepEqual(keys.parseSectionInput("  Terminal "), { ok: true, section: "terminal" });

  const known = {
    layouts: new Set(["jesomi-cozy", "Jesomi-Cozy"]),
    mods: new Set(["modman"]),
    existing: new Set(["layout:gone-away"]), // present in keys.json but no longer installed
  };
  assert.deepEqual(keys.parseSectionInput("layout:jesomi-cozy", known), { ok: true, section: "layout:jesomi-cozy" });
  assert.deepEqual(keys.parseSectionInput("mod:modman", known), { ok: true, section: "mod:modman" });
  // A stale section stays editable even though its layout/mod is gone.
  assert.deepEqual(keys.parseSectionInput("layout:gone-away", known), { ok: true, section: "layout:gone-away" });

  // A layout/mod name keeps its case when the section is echoed back.
  assert.deepEqual(keys.parseSectionInput("layout:Jesomi-Cozy", known), { ok: true, section: "layout:Jesomi-Cozy" });
  assert.equal(keys.parseSectionInput("mod:NoSuch-Mod", known).ok, false);

  assert.equal(keys.parseSectionInput("", known).ok, false);
  assert.match(keys.parseSectionInput("foo", known).error, /Unknown section/);
  const missing = keys.parseSectionInput("layout:nope", known);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /No layout named "nope"/);
});

test("parseChordInput normalizes case and rejects malformed chords", () => {
  assert.deepEqual(keys.parseChordInput("CMD-Shift-K"), { ok: true, chord: "cmd-shift-k", warning: null });
  // The minus key written as a trailing hyphen is legitimate ("cmd--" = zoom out).
  assert.equal(keys.parseChordInput("cmd--").ok, true);

  assert.match(keys.parseChordInput("").error, /required/);
  assert.match(keys.parseChordInput("cmd shift k").error, /hyphenated chord/);
  assert.match(keys.parseChordInput("ctrl-shift").error, /only modifier keys/);
  assert.match(keys.parseChordInput("shift").error, /only modifier keys/);
});

test("parseChordInput warns about keys terminal programs rely on", () => {
  const ctrlC = keys.parseChordInput("ctrl-c");
  assert.equal(ctrlC.ok, true);
  assert.match(ctrlC.warning, /copy \/ interrupt/);

  const alt5 = keys.parseChordInput("alt-5");
  assert.equal(alt5.ok, true);
  assert.match(alt5.warning, /special characters/);

  const bareA = keys.parseChordInput("a");
  assert.equal(bareA.ok, true);
  assert.match(bareA.warning, /every keystroke/);

  // A normal chord earns no warning.
  assert.equal(keys.parseChordInput("cmd-shift-k").warning, null);
});

test("parseActionInput accepts string and JSON-object actions", () => {
  assert.deepEqual(keys.parseActionInput("mod.open:modman"), { ok: true, action: "mod.open:modman" });
  assert.deepEqual(keys.parseActionInput("send:text"), { ok: true, action: "send:text" });

  const obj = keys.parseActionInput('{"command":"layout.resize","args":{"id":"sidebar","px":240}}');
  assert.equal(obj.ok, true);
  assert.deepEqual(obj.action, { command: "layout.resize", args: { id: "sidebar", px: 240 } });

  // Object form without args keeps just the command.
  const noArgs = keys.parseActionInput('{"command":"app.settings"}');
  assert.deepEqual(noArgs.action, { command: "app.settings" });

  assert.match(keys.parseActionInput("").error, /required/);
  assert.match(keys.parseActionInput("{bad json").error, /invalid/i);
  assert.match(keys.parseActionInput('{"args":{}}').error, /command/);
  assert.match(keys.parseActionInput('{"command":"x","args":[1]}').error, /"args"/);
});

test("listBindings orders global first, terminal last, and skips malformed sections", () => {
  const data = {
    terminal: { "ctrl-b": "terminal" },
    "layout:b": { "cmd-g": "tabs.graph" },
    global: { "cmd-shift-l": "layout.switch", "cmd-p": "mod.open:picker" },
    broken: "not-a-map", // malformed sections are skipped, never crash the list
    "mod:z": { "f9": "z.mod.command" },
  };
  const sections = keys.listBindings(data).map((b) => b.section);
  assert.deepEqual(sections, ["global", "global", "layout:b", "mod:z", "terminal"]);
});

test("findBinding and findChordConflicts distinguish same-slot from cross-section chords", () => {
  const data = {
    global: { "cmd-g": "graph" },
    "layout:x": { "cmd-g": "x.graph" },
  };
  assert.equal(keys.findBinding(data, "global", "cmd-g"), "graph");
  assert.equal(keys.findBinding(data, "global", "cmd-h"), null); // free slot
  assert.equal(keys.findBinding(data, "nope", "cmd-g"), null);

  const conflicts = keys.findChordConflicts(data, "layout:x", "cmd-g");
  assert.deepEqual(conflicts.map((c) => c.section), ["global"]);
  assert.deepEqual(keys.findChordConflicts(data, "layout:y", "cmd-z"), []); // no conflict anywhere
});

test("applyUpsertBinding creates or overwrites without mutating the input", () => {
  const data = { global: { "cmd-p": "mod.open:picker" } };
  const created = keys.applyUpsertBinding(data, "global", "cmd-k", "command.palette");
  assert.equal(created.created, true);
  assert.equal(created.data.global["cmd-k"], "command.palette");
  assert.equal(data.global["cmd-k"], undefined); // input untouched

  const overwritten = keys.applyUpsertBinding(created.data, "global", "cmd-p", "other.action");
  assert.equal(overwritten.created, false);
  assert.equal(overwritten.data.global["cmd-p"], "other.action");
});

test("planSelfOpenBinding adds a free chord, reports conflicts, and never clobbers", () => {
  // Free chord → add the string action that opens modman.
  assert.deepEqual(keys.planSelfOpenBinding({}, { modName: "modman", chord: "cmd-shift-x" }), {
    action: "add",
    chord: "cmd-shift-x",
    binding: "mod.open:modman",
  });

  // A global binding on another chord already makes it reachable → present.
  const present = keys.planSelfOpenBinding(
    { global: { "cmd-shift-m": "mod.open:modman" } },
    { modName: "modman", chord: "cmd-shift-x" }
  );
  assert.equal(present.action, "present");
  assert.equal(present.chord, "cmd-shift-m");

  // A layout-scoped binding does not open it everywhere, so still add a global one.
  const layoutOnly = keys.planSelfOpenBinding(
    { "layout:work": { "cmd-shift-x": "mod.open:modman" } },
    { modName: "modman", chord: "cmd-shift-x" }
  );
  assert.equal(layoutOnly.action, "add");

  // Object form counts too.
  const objectForm = keys.planSelfOpenBinding(
    { global: { "cmd-shift-x": { command: "mod.open", args: { name: "modman" } } } },
    { modName: "modman", chord: "cmd-shift-x" }
  );
  assert.equal(objectForm.action, "present");

  // Target chord taken by another action → conflict, with the existing binding.
  const conflict = keys.planSelfOpenBinding(
    { global: { "cmd-shift-x": "send:something" } },
    { modName: "modman", chord: "cmd-shift-x" }
  );
  assert.equal(conflict.action, "conflict");
  assert.equal(conflict.existing, "send:something");
});

test("applyRemoveBinding drops emptied non-global sections but keeps global", () => {
  const data = { global: { "cmd-g": "graph" }, "layout:x": { "cmd-g": "x.graph" } };

  const removedLast = keys.applyRemoveBinding(data, "layout:x", "cmd-g");
  assert.equal(removedLast.removed, true);
  assert.equal("layout:x" in removedLast.data, false); // emptied section is dropped
  assert.deepEqual(removedLast.data.global, { "cmd-g": "graph" });

  const missing = keys.applyRemoveBinding(data, "global", "cmd-z");
  assert.equal(missing.removed, false); // removing a free slot is a no-op

  const removedFromGlobal = keys.applyRemoveBinding(data, "global", "cmd-g");
  assert.deepEqual(removedFromGlobal.data.global, {}); // global stays as an empty map
});

test("keys.json IO round-trips and refuses to parse corrupt files", async () => {
  const path = keys.keysPath();
  await fs.rm(path, { force: true });

  // Missing file reads as an empty dataset.
  let res = await keys.readKeysFile();
  assert.deepEqual(res, { data: {}, exists: false, raw: null });

  // Write → read round-trip keeps the exact structure and trailing newline.
  const data = { global: { "cmd-shift-k": "command.palette" }, terminal: { "ctrl-b": "terminal" } };
  await keys.writeKeysFile(data);
  res = await keys.readKeysFile();
  assert.equal(res.exists, true);
  assert.deepEqual(res.data, data);
  const rawOnDisk = await fs.readFile(path, "utf8");
  assert.ok(rawOnDisk.endsWith("\n"));

  // Corrupt content throws a user-facing error instead of returning garbage.
  await fs.writeFile(path, "{ not json", "utf8");
  await assert.rejects(() => keys.readKeysFile(), /not valid JSON/);

  // restoreKeysRaw(null) removes the file; restoring raw text puts it back exactly.
  await keys.restoreKeysRaw(null);
  res = await keys.readKeysFile();
  assert.equal(res.exists, false);
  await keys.restoreKeysRaw('{"global":{}}\n');
  assert.equal(await fs.readFile(path, "utf8"), '{"global":{}}\n');
  await fs.rm(path, { force: true });
});
test("planLegacySelfChordMigration only moves Modman's own old registration", () => {
  const opts = { modName: "modman", legacyChord: "ctrl-shift-x", chord: "cmd-shift-x" };

  // The auto-registered old default migrates to the free new chord.
  assert.deepEqual(
    keys.planLegacySelfChordMigration({ global: { "ctrl-shift-x": "mod.open:modman" } }, opts),
    { action: "migrate", binding: "mod.open:modman" },
  );
  // Object-form actions count as Modman's own registration too.
  assert.deepEqual(
    keys.planLegacySelfChordMigration({ global: { "ctrl-shift-x": { command: "mod.open", args: { name: "modman" } } } }, opts),
    { action: "migrate", binding: "mod.open:modman" },
  );

  // A user-created or repurposed binding at the legacy chord is never touched.
  assert.equal(keys.planLegacySelfChordMigration({ global: { "ctrl-shift-x": "command.palette" } }, opts).action, "skip");
  assert.equal(keys.planLegacySelfChordMigration({ global: {} }, opts).action, "skip"); // removed on purpose — stays gone

  // The new chord being taken by something else blocks the migration.
  const conflict = keys.planLegacySelfChordMigration(
    { global: { "ctrl-shift-x": "mod.open:modman", "cmd-shift-x": "command.palette" } },
    opts,
  );
  assert.equal(conflict.action, "conflict");

  // The new chord already opening Modman (manual keys.json merge) still migrates —
  // the upsert is then a no-op that just cleans up the legacy duplicate.
  assert.equal(
    keys.planLegacySelfChordMigration({ global: { "ctrl-shift-x": "mod.open:modman", "cmd-shift-x": "mod.open:modman" } }, opts).action,
    "migrate",
  );

  // Identical chords are a no-op plan.
  assert.deepEqual(keys.planLegacySelfChordMigration({}, { ...opts, chord: opts.legacyChord }), { action: "skip" });
});
