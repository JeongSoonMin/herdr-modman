import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { switchActiveLayout } = await import("../mods/modman/herdr-ops.js");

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