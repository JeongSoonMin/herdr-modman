// CAS read-modify-write coverage for store.js's updateJsonFileCas + readJsonFile.
// Runs against tests/herdr-stub.mjs, whose writeTextFile mirrors the runtime's
// stale-snapshot rejection and atomic replace (gpui-kit.d.ts contract).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const { updateJsonFileCas, readJsonFile } = await import("../mods/modman/store.js");

async function tmpFile(name) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "modman-cas-"));
  return join(dir, name);
}

test("updateJsonFileCas creates an absent file (expected=null)", async () => {
  const p = await tmpFile("keys.json");
  const res = await updateJsonFileCas(p, {}, (cur) => ({ data: { global: cur }, changed: true }));
  assert.equal(res.changed, true);
  const raw = await fs.readFile(p, "utf8");
  assert.deepEqual(JSON.parse(raw), { global: {} });
  // matches writeJsonFile's format: 2-space indent + trailing newline
  assert.ok(raw.endsWith("\n"));
});

test("updateJsonFileCas commits over unchanged content", async () => {
  const p = await tmpFile("keys.json");
  await fs.writeFile(p, JSON.stringify({ a: 1 }, null, 2) + "\n");
  const res = await updateJsonFileCas(p, {}, (cur) => ({ data: { ...cur, b: 2 }, changed: true }));
  assert.deepEqual(JSON.parse(await fs.readFile(p, "utf8")), { a: 1, b: 2 });
  assert.equal(res.data.b, 2);
});

test("updateJsonFileCas retries against fresh content after a stale conflict", async () => {
  const p = await tmpFile("keys.json");
  await fs.writeFile(p, JSON.stringify({ a: 1 }));
  let firstAttempt = true;
  const res = await updateJsonFileCas(p, {}, async (cur) => {
    if (firstAttempt) {
      firstAttempt = false;
      // simulate a concurrent editor saving while we were mutating
      await fs.writeFile(p, JSON.stringify({ a: 2 }));
    }
    return { data: { ...cur, added: true }, changed: true };
  });
  const final = JSON.parse(await fs.readFile(p, "utf8"));
  assert.deepEqual(final, { a: 2, added: true }); // external value kept, our merge applied on top
  assert.equal(res.data.a, 2);
});

test("updateJsonFileCas skips the write when changed === false", async () => {
  const p = await tmpFile("keys.json");
  const before = JSON.stringify({ untouched: true });
  await fs.writeFile(p, before);
  const res = await updateJsonFileCas(p, {}, (cur) => ({ data: cur, changed: false, conflicts: ["c1"] }));
  assert.equal(await fs.readFile(p, "utf8"), before);
  assert.deepEqual(res.conflicts, ["c1"]);
});

test("updateJsonFileCas throws after repeated stale conflicts", async () => {
  const p = await tmpFile("keys.json");
  await fs.writeFile(p, JSON.stringify({ v: 0 }));
  let attempts = 0;
  await assert.rejects(
    updateJsonFileCas(p, {}, async (cur) => {
      attempts += 1;
      await fs.writeFile(p, JSON.stringify({ v: attempts })); // always lands under us
      return { data: { ...cur, done: true }, changed: true };
    }),
    /Gave up after 3 attempts/
  );
  assert.equal(attempts, 3);
});

test("updateJsonFileCas commits over a corrupt file using its raw text as the snapshot", async () => {
  const p = await tmpFile("keys.json");
  await fs.writeFile(p, "{not json at all");
  const res = await updateJsonFileCas(p, { repaired: true }, (cur) => ({ data: cur, changed: true }));
  assert.deepEqual(JSON.parse(await fs.readFile(p, "utf8")), { repaired: true });
  assert.equal(res.data.repaired, true);
});

test("readJsonFile no longer stops at herdr's 1 MiB readTextFile cap", async () => {
  const p = await tmpFile("big.json");
  const big = { items: "x".repeat(1_200_000) };
  await fs.writeFile(p, JSON.stringify(big));
  const parsed = await readJsonFile(p, null);
  assert.equal(parsed.items.length, 1_200_000);
});

test("readJsonFile keeps its fallback contract for absent and corrupt files", async () => {
  const missing = await tmpFile("missing.json");
  assert.deepEqual(await readJsonFile(missing, {}), {});
  const corrupt = await tmpFile("corrupt.json");
  await fs.writeFile(corrupt, "{not json");
  assert.equal(await readJsonFile(corrupt, null), null);
});