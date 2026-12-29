// GitHub API fallback when `git clone` is unavailable: inspectLayoutRepo must
// still find layouts/*.json (the API materializer used to download only
// mods/ + root files, so git-less layout installs failed with "No layout
// JSON files were found"), and a layout sync must install a newly bundled
// mod through the same fallback instead of leaving it missing.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs";
import path from "node:path";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { inspectLayoutRepo } = await import("../mods/modman/sources.js");
const { syncLayoutSource } = await import("../mods/modman/herdr-ops.js");
const { defaultState } = await import("../mods/modman/store.js");

const REAL_FETCH = globalThis.fetch;
const SHA = "a".repeat(40);
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

// Mock api.github.com: repo lookup, branch commit, recursive tree, blobs.
// `contents` serves a layout JSON (for sync's first download path).
function mockGitHubApi({ layoutBody = null, treeFiles = {} } = {}) {
  const blobs = {};
  const tree = Object.entries(treeFiles).map(([p, body]) => {
    const sha = `blob-${p}`;
    blobs[sha] = body;
    return { type: "blob", path: p, sha };
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === "https://api.github.com/repos/acme/repo") {
      return { ok: true, status: 200, json: async () => ({ default_branch: "main" }) };
    }
    if (u.startsWith("https://api.github.com/repos/acme/repo/commits/main")) {
      return { ok: true, status: 200, json: async () => ({ sha: SHA }) };
    }
    if (u.startsWith("https://api.github.com/repos/acme/repo/commits?")) {
      return { ok: true, status: 200, json: async () => [] };
    }
    if (u.startsWith("https://api.github.com/repos/acme/repo/git/trees/")) {
      return { ok: true, status: 200, json: async () => ({ tree, truncated: false }) };
    }
    const blobMatch = u.match(/\/git\/blobs\/(.+)$/);
    if (blobMatch && blobs[blobMatch[1]] !== undefined) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64(blobs[blobMatch[1]]) }) };
    }
    if (u.includes("/contents/layouts/jesomi-diary.json") && layoutBody) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64(layoutBody) }) };
    }
    if (u.includes("/contents/layouts/jesomi-cozy.json") && layoutBody) {
      return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: b64(layoutBody) }) };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
}

async function withNoGit(fn) {
  const home = stub.appHome();
  await fs.promises.rm(path.join(home, "layouts"), { recursive: true, force: true });
  await fs.promises.mkdir(path.join(home, "layouts"), { recursive: true });
  await fs.promises.rm(path.join(home, "mods"), { recursive: true, force: true });
  await fs.promises.rm(path.join(home, "data"), { recursive: true, force: true });
  stub.failCommands.clear();
  stub.execResponses.clear();
  stub.failCommands.add("git");
  stub.failCommands.add("gh");
  stub.failCommands.add("herdr-app");
  try {
    return await fn(home);
  } finally {
    stub.failCommands.clear();
    stub.execResponses.clear();
    globalThis.fetch = REAL_FETCH;
  }
}

test("inspectLayoutRepo finds layouts/ and mods/ through the API fallback", async () => {
  await withNoGit(async () => {
    mockGitHubApi({
      treeFiles: {
        "layouts/jesomi-diary.json": JSON.stringify({ type: "root" }),
        "layouts/jesomi-diary.png": "png-bytes",
        "themes/jesomi-diary-dark.json": "{}",
        "backgrounds/jesomi-diary-dark.png": "png-bytes",
        "mods/jesomi-statusbar/main.js": "export default class {};\n",
        "mods/jesomi-statusbar/mod.json": "{}\n",
        "README.md": "# diary",
        "preview.png": "should be excluded",
      },
    });
    const res = await inspectLayoutRepo({
      owner: "acme", repo: "repo", branch: null,
      repoUrl: "https://github.com/acme/repo.git", subpath: null,
    });
    try {
      assert.equal(res.viaApi, true);
      assert.deepEqual(res.candidates.map((c) => c.name), ["jesomi-diary"]);
      assert.equal(res.candidates[0].subpath, "layouts/jesomi-diary.json");
      assert.equal(JSON.parse(fs.readFileSync(res.candidates[0].absPath, "utf8")).type, "root");
      assert.ok(fs.existsSync(path.join(res.cloneDir, "mods", "jesomi-statusbar", "main.js")));
      assert.ok(fs.existsSync(path.join(res.cloneDir, "themes", "jesomi-diary-dark.json")));
      assert.ok(!fs.existsSync(path.join(res.cloneDir, "preview.png")));
    } finally {
      await fs.promises.rm(res.cloneDir, { recursive: true, force: true });
    }
  });
});

test("sync installs a newly bundled mod through the API fallback when git is unavailable", async () => {
  await withNoGit(async (home) => {
    fs.writeFileSync(path.join(home, "layouts", "jesomi-cozy.json"), JSON.stringify({ type: "root", local: true }));
    const upstream = JSON.stringify({
      type: "root",
      children: [{ id: "statusbar", type: "block", size: { px: 30 }, content: { mod: "jesomi-statusbar" } }],
    });
    mockGitHubApi({
      layoutBody: upstream,
      treeFiles: {
        "layouts/jesomi-cozy.json": upstream,
        "mods/jesomi-statusbar/main.js": "export default class JesomiStatusBar {};\n",
        "mods/jesomi-statusbar/mod.json": JSON.stringify({ place: "none", title: "Jesomi Status Bar" }),
      },
    });
    const state = defaultState();
    state.layouts["jesomi-cozy"] = {
      source: {
        repoUrl: "https://github.com/acme/repo.git",
        webUrl: "https://github.com/acme/repo",
        owner: "acme", repo: "repo", branch: null,
        subpath: "layouts/jesomi-cozy.json", rawInput: "acme/repo",
      },
      installedSha: null, remoteSha: null, lastCheckedAt: null, lastError: null,
    };
    await syncLayoutSource("jesomi-cozy", state);
    assert.equal(
      fs.readFileSync(path.join(home, "mods", "jesomi-statusbar", "main.js"), "utf8"),
      "export default class JesomiStatusBar {};\n",
    );
    assert.equal(state.mods["jesomi-statusbar"].source.subpath, "mods/jesomi-statusbar");
    assert.equal(state.mods["jesomi-statusbar"].installedSha, SHA);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8")).children[0].content.mod, "jesomi-statusbar");
  });
});
