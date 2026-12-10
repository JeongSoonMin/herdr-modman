import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const { parseSourceInput } = await import("../mods/modman/sources.js");

test("shorthand owner/repo parses to repo root", () => {
  const s = parseSourceInput("JeongSoonMin/herdr-modman");
  assert.equal(s.owner, "JeongSoonMin");
  assert.equal(s.repo, "herdr-modman");
  assert.equal(s.branch, null);
  assert.equal(s.subpath, null);
});

test("shorthand with tree branch and subpath", () => {
  const s = parseSourceInput("a/b/tree/main/layouts/x.json");
  assert.equal(s.branch, "main");
  assert.equal(s.subpath, "layouts/x.json");
});

test("github URL with tree branch and subpath", () => {
  const s = parseSourceInput("https://github.com/acme/tool/tree/dev/mods/cool");
  assert.equal(s.owner, "acme");
  assert.equal(s.repo, "tool");
  assert.equal(s.branch, "dev");
  assert.equal(s.subpath, "mods/cool");
});

test("herdr.dev layouts URL parses like github", () => {
  const s = parseSourceInput("https://herdr.dev/layouts/a/b/tree/main/layouts/x.json");
  assert.equal(s.owner, "a");
  assert.equal(s.repo, "b");
  assert.equal(s.branch, "main");
  assert.equal(s.subpath, "layouts/x.json");
});

test("shorthand rejects .. traversal in subpath", () => {
  assert.throws(() => parseSourceInput("a/b/tree/main/../../etc"), /Invalid subpath/);
});

test("github URL never yields an escaping subpath", () => {
  // WHATWG URL collapses dot segments before parsing; whatever comes out must be safe.
  let result = null;
  try {
    result = parseSourceInput("https://github.com/a/b/tree/main/../../etc");
  } catch {
    return; // rejection is also fine
  }
  assert.ok(!String(result.subpath ?? "").includes(".."));
});

test("herdr.dev URL never yields an escaping subpath", () => {
  let result = null;
  try {
    result = parseSourceInput("https://herdr.dev/layouts/a/b/tree/main/../../../etc");
  } catch {
    return;
  }
  assert.ok(!String(result.subpath ?? "").includes(".."));
});

test("unsupported host is rejected", () => {
  assert.throws(() => parseSourceInput("https://evil.com/a/b"), /Unsupported host/);
});

test("empty input is rejected", () => {
  assert.throws(() => parseSourceInput(""));
});