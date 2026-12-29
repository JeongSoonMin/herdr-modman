import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { parseSourceInput, ghHeaders, githubAuthToken, invalidateGhTokenCache, discoverCommunityMods } =
  await import("../mods/modman/sources.js");

test("ghHeaders carries a Bearer token when the GitHub CLI is logged in", async () => {
  // Update checks hit api.github.com; with `gh auth login` present they must authenticate
  // (5000 req/h) instead of burning the anonymous 60 req/h quota.
  invalidateGhTokenCache();
  stub.execResponses.set("gh auth token", { stdout: "fake-token-abc\n" });
  try {
    const headers = await ghHeaders();
    assert.equal(headers.Authorization, "Bearer fake-token-abc");
    assert.equal(headers.Accept, "application/vnd.github+json");
    assert.equal(headers["User-Agent"], "herdr-modman");
    // The token must never reach the command line — only `gh auth token` with no args.
    const ghCalls = stub.execCalls.filter((c) => c.cmd === "gh");
    assert.deepEqual(ghCalls.map((c) => c.args), [["auth", "token"]]);
  } finally {
    stub.execResponses.delete("gh auth token");
    invalidateGhTokenCache();
  }
});

test("ghHeaders omits Authorization when gh is missing or logged out", async () => {
  invalidateGhTokenCache();
  try {
    // No gh on PATH at all (spawn miss) → unauthenticated, exactly like before.
    stub.failCommands.add("gh");
    const offline = await ghHeaders();
    assert.equal(offline.Authorization, undefined);
    assert.equal(offline.Accept, "application/vnd.github+json");

    // gh installed but not logged in (non-zero exit) → still unauthenticated.
    invalidateGhTokenCache();
    stub.failCommands.delete("gh");
    stub.execResponses.set("gh auth token", { code: 1, stdout: "" });
    const loggedOut = await ghHeaders();
    assert.equal(loggedOut.Authorization, undefined);
  } finally {
    stub.failCommands.delete("gh");
    stub.execResponses.delete("gh auth token");
    invalidateGhTokenCache();
  }
});

test("concurrent header requests resolve the gh token at most once (single-flight)", async () => {
  invalidateGhTokenCache();
  stub.execResponses.set("gh auth token", { stdout: "tok\n" });
  try {
    const before = stub.execCalls.filter((c) => c.cmd === "gh").length;
    const [a, b] = await Promise.all([githubAuthToken(), githubAuthToken()]);
    assert.equal(a, "tok");
    assert.equal(b, "tok");
    const ghCalls = stub.execCalls.filter((c) => c.cmd === "gh");
    assert.equal(ghCalls.length - before, 1, "a burst must fire a single `gh auth token`");

    // Cached within the TTL — no second exec after resolution.
    await githubAuthToken();
    assert.equal(stub.execCalls.filter((c) => c.cmd === "gh").length - before, 1);
  } finally {
    stub.execResponses.delete("gh auth token");
    invalidateGhTokenCache();
  }
});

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
test("discoverCommunityMods requests the requested page and reports the total", async () => {
  const REAL_FETCH = globalThis.fetch;
  stub.failCommands.add("gh");
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        total_count: 37,
        items: [
          {
            full_name: "acme/newest",
            name: "newest",
            description: "newest",
            stargazers_count: 3,
            updated_at: "2026-12-30T00:00:00Z",
            html_url: "https://github.com/acme/newest",
            default_branch: "main",
            owner: { login: "acme" },
          },
        ],
      }),
    };
  };
  try {
    const res = await discoverCommunityMods("", "layout", { page: 2, perPage: 20 });
    assert.match(calls[0], /topic%3Aherdr-layout/);
    assert.match(calls[0], /sort=updated/);
    assert.match(calls[0], /per_page=20/);
    assert.match(calls[0], /page=2/);
    assert.equal(res.totalCount, 37);
    assert.equal(res.repos[0].fullName, "acme/newest");
    assert.equal(res.repos[0].stars, 3);
  } finally {
    globalThis.fetch = REAL_FETCH;
    stub.failCommands.clear();
  }
  });
