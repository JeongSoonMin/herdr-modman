import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { switchActiveLayout, checkModHealth, healthNote } = await import("../mods/modman/herdr-ops.js");

test("checkModHealth reports missingCli when no herdr-app binary can run", async () => {
  // Windows installs often have no `herdr-app` CLI on PATH; the update flows must then
  // report an explicit skip (missingCli) instead of pretending validation passed.
  stub.failCommands.add("herdr-app");
  try {
    const res = await checkModHealth(stub.appHome());
    assert.equal(res.ok, true); // a skipped check must not fail the operation itself
    assert.equal(res.missingCli, true);
    assert.match(res.output, /not found/i);
  } finally {
    stub.failCommands.delete("herdr-app");
  }
});

test("healthNote surfaces warnings and skipped validations", () => {
  assert.equal(healthNote(null), "");
  assert.equal(healthNote(undefined), "");
  assert.equal(healthNote({ ok: true }), "");
  assert.equal(healthNote({ ok: false, output: "boom" }), "Check warning: boom");
  assert.match(
    healthNote({ ok: true, missingCli: true, output: "herdr-app CLI not found on PATH; skipped check." }),
    /^Validation skipped — /,
  );
});

test("switchActiveLayout dispatches layout.switch with the trimmed name", () => {
  stub.runCalls.length = 0;
  switchActiveLayout("  jesomi-cozy  ");
  assert.deepEqual(stub.runCalls, [{ name: "layout.switch", args: { name: "jesomi-cozy" } }]);
});

test("switchActiveLayout rejects empty or non-string names without dispatching", () => {
  stub.runCalls.length = 0;
  assert.throws(() => switchActiveLayout(""), /name is required/);
  assert.throws(() => switchActiveLayout("   "), /name is required/);
  assert.throws(() => switchActiveLayout(null), /name is required/);
  assert.equal(stub.runCalls.length, 0);
});