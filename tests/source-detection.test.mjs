// Regressions for the source-detection fixes in sources.js:
// - M2: a mod folder that merely sits inside a larger repository (a dotfiles repo
//   tracking ~/.config, say) must not be proposed as a source of that repository
//   unless git actually tracks files under the folder.
// - M3: a subpath source must never fall back to a repo-wide `git ls-remote`,
//   whose HEAD would fabricate a false "update available".
// - M4: a herdr.dev page whose only GitHub links are the Herdr app repo itself
//   must fall back to the direct owner/repo mapping, never track herdrdev/herdr.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const sources = await import("../mods/modman/sources.js");

const REAL_FETCH = globalThis.fetch;
const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_B = "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function withGitResponses(responses, fn) {
  stub.execCalls.length = 0;
  stub.failCommands.add("gh"); // keep the token path hermetic (no real `gh auth`)
  for (const [key, value] of Object.entries(responses)) stub.execResponses.set(key, value);
  return Promise.resolve(fn()).finally(() => {
    stub.failCommands.delete("gh");
    for (const key of Object.keys(responses)) stub.execResponses.delete(key);
  });
}

test("detectGitSource ignores a mod folder git does not track (dotfiles repo)", async () => {
  await withGitResponses(
    {
      "git rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "git ls-files -- .": { stdout: "" }, // inside a work tree, nothing tracked here
    },
    async () => {
      const res = await sources.detectGitSource("/home/u/.config/herdr-app/mods/x");
      assert.equal(res, null);
    }
  );
});

test("detectGitSource proposes the repository when the mod folder is tracked", async () => {
  await withGitResponses(
    {
      "git rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "git ls-files -- .": { stdout: "main.js\nmod.json\n" },
      "git remote get-url origin": { stdout: "https://github.com/owner/repo.git\n" },
      "git rev-parse HEAD": { stdout: `${SHA_A}\n` },
      "git rev-parse --abbrev-ref HEAD": { stdout: "main\n" },
      "git rev-parse --show-prefix": { stdout: "mods/x/\n" },
    },
    async () => {
      const res = await sources.detectGitSource("/repo/mods/x");
      assert.ok(res, "a tracked mod folder inside a repo is a real source");
      assert.equal(res.source.repoUrl, "https://github.com/owner/repo.git");
      assert.equal(res.source.owner, "owner");
      assert.equal(res.source.repo, "repo");
      assert.equal(res.source.subpath, "mods/x");
      assert.equal(res.sha, SHA_A);
      assert.equal(res.branch, "main");
    }
  );
});

test("detectGitSource rejects non-GitHub remotes instead of adopting the raw URL", async () => {
  await withGitResponses(
    {
      "git rev-parse --is-inside-work-tree": { stdout: "true\n" },
      "git ls-files -- .": { stdout: "main.js\n" },
      "git remote get-url origin": { stdout: "file:///somewhere/else\n" },
      "git rev-parse HEAD": { stdout: `${SHA_A}\n` },
      "git rev-parse --abbrev-ref HEAD": { stdout: "main\n" },
      "git rev-parse --show-prefix": { stdout: "" },
    },
    async () => {
      assert.equal(await sources.detectGitSource("/repo/mods/x"), null);
    }
  );
});

test("checkRemoteUpdate never falls back to a repo-wide ls-remote for a subpath source", async () => {
  stub.execCalls.length = 0;
  stub.failCommands.add("gh");
  globalThis.fetch = async () => {
    throw new Error("api down");
  };
  try {
    const source = {
      repoUrl: "https://github.com/owner/repo.git",
      webUrl: "https://github.com/owner/repo",
      owner: "owner",
      repo: "repo",
      branch: null,
      subpath: "mods/x",
      rawInput: "owner/repo",
    };
    await assert.rejects(
      () => sources.checkRemoteUpdate(source, SHA_B),
      /subpath sources need the GitHub API/,
    );
    const lsRemote = stub.execCalls.filter((c) => c.cmd === "git" && c.args[0] === "ls-remote");
    assert.deepEqual(lsRemote, [], "repo-wide HEAD would fabricate a false update for a subpath source");
  } finally {
    stub.failCommands.delete("gh");
    globalThis.fetch = REAL_FETCH;
  }
});

test("resolveSourceInput never picks the Herdr app repo as the mod's source", async () => {
  const html = [
    '<html><body>',
    '<a href="https://github.com/herdrdev/herdr">herdr app</a>',
    '<a href="https://github.com/herdrdev/herdr/releases">releases</a>',
    "</body></html>",
  ].join("\n");
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => html });
  try {
    const res = await sources.resolveSourceInput("https://herdr.dev/mods/someone/cool-mod");
    assert.equal(res.repoUrl.includes("herdrdev/herdr"), false, "the app repo must never become the mod source");
    // Falls back to the direct herdr.dev owner/repo mapping.
    assert.equal(res.owner, "someone");
    assert.equal(res.repo, "cool-mod");
  } finally {
    globalThis.fetch = REAL_FETCH;
  }
});

test("resolveSourceInput picks the first non-app GitHub link on a herdr.dev page", async () => {
  const html = '<a href="https://github.com/herdrdev/herdr">app</a> <a href="https://github.com/someone/cool-mod/tree/main/mods/cool-mod">mod</a>';
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => html });
  try {
    const res = await sources.resolveSourceInput("herdr.dev/mods/someone/cool-mod");
    assert.equal(res.owner, "someone");
    assert.equal(res.repo, "cool-mod");
    assert.equal(res.subpath, "mods/cool-mod");
  } finally {
    globalThis.fetch = REAL_FETCH;
  }
});