// syncLayoutSource download chain: contents API → raw CDN → shallow clone.
// Every stage failure must surface in the thrown message (and land in
// state.layouts[name].lastError) — a chain that swallows its errors once made
// "Could not download" impossible to diagnose on Windows installs.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { syncLayoutSource } = await import("../mods/modman/herdr-ops.js");
const { defaultState } = await import("../mods/modman/store.js");

const REAL_FETCH = globalThis.fetch;

// Route every fetch by host: api.github.com fails, raw.githubusercontent.com
// serves `rawBody`. Records the URLs that were attempted.
function mockFetch({ apiError = "network", rawBody = null, rawStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith("https://api.github.com/")) {
      if (apiError instanceof Error) throw apiError;
      throw new Error(`mocked API outage (${apiError})`);
    }
    if (u.startsWith("https://raw.githubusercontent.com/")) {
      if (rawBody === null) throw new Error("mocked raw outage");
      return {
        ok: rawStatus >= 200 && rawStatus < 300,
        status: rawStatus,
        text: async () => rawBody,
        json: async () => JSON.parse(rawBody),
      };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return calls;
}

const LAYOUT_BODY = JSON.stringify({ type: "root", upstream: "v9" }, null, 2);

async function withHome(fn) {
  const home = stub.appHome();
  await fs.promises.rm(path.join(home, "layouts"), { recursive: true, force: true });
  await fs.promises.mkdir(path.join(home, "layouts"), { recursive: true });
  await fs.promises.rm(path.join(home, "data"), { recursive: true, force: true });
  stub.failCommands.clear();
  stub.execResponses.clear();
  stub.failCommands.add("gh"); // keep the token path hermetic
  try {
    return await fn(home);
  } finally {
    stub.failCommands.clear();
    stub.execResponses.clear();
    globalThis.fetch = REAL_FETCH;
  }
}

function writeLiveLayout(home, name, body = JSON.stringify({ type: "root", local: true })) {
  fs.writeFileSync(path.join(home, "layouts", `${name}.json`), body);
}

function linkedState(name, repoUrl = "https://github.com/acme/repo.git") {
  const state = defaultState();
  state.layouts[name] = {
    source: {
      repoUrl,
      webUrl: "https://github.com/acme/repo",
      owner: "acme",
      repo: "repo",
      branch: null,
      subpath: `layouts/${name}.json`,
      rawInput: "acme/repo",
    },
    installedSha: null,
    remoteSha: null,
    lastCheckedAt: null,
    lastError: null,
  };
  return state;
}

test("sync falls back to the raw CDN when the contents API is unreachable", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    const calls = mockFetch({ rawBody: LAYOUT_BODY });
    const state = linkedState("jesomi-cozy");
    const res = await syncLayoutSource("jesomi-cozy", state);
    assert.equal(res.sha, null); // no API → no fresh sha; falls back to remoteSha (null here)
    const written = fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8");
    assert.equal(JSON.parse(written).upstream, "v9");
    assert.equal(state.layouts["jesomi-cozy"].lastError, null);
    assert.ok(calls.some((u) => u.startsWith("https://api.github.com/")));
    assert.ok(calls.some((u) => u.startsWith("https://raw.githubusercontent.com/acme/repo/HEAD/layouts/jesomi-cozy.json")));
  });
});

test("raw CDN 404 falls through to git and reports every stage in the error", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    mockFetch({ rawBody: null }); // API throws, raw throws
    stub.failCommands.add("git"); // git stage: not on PATH
    const state = linkedState("jesomi-cozy");
    await assert.rejects(
      () => syncLayoutSource("jesomi-cozy", state),
      (err) => {
        assert.match(err.message, /^Could not download layouts\/jesomi-cozy\.json from acme\/repo — /);
        assert.match(err.message, /API: mocked API outage/);
        assert.match(err.message, /raw: mocked raw outage/);
        assert.match(err.message, /git: git is not on PATH/);
        return true;
      },
    );
    // The full diagnosis also lands in state for the layout detail's "Last error".
    assert.match(state.layouts["jesomi-cozy"].lastError, /Sync download failed — API: .*git: git is not on PATH/);
    // The live file must be untouched when every path fails.
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8")).local, true);
  });
});

// A real local repo to clone from — exercises the git stage end to end.
function makeLocalRepo(layoutsDir, files) {
  fs.mkdirSync(layoutsDir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(layoutsDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git(["init", "-q", "-b", "main"], layoutsDir);
  git(["config", "user.email", "test@test.local"], layoutsDir);
  git(["config", "user.name", "test"], layoutsDir);
  git(["add", "-A"], layoutsDir);
  git(["commit", "-qm", "init"], layoutsDir);
  return layoutsDir;
}

test("git clone fallback downloads the layout file when both HTTP paths fail", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    const repoDir = path.join(home, "git-src");
    makeLocalRepo(repoDir, { "layouts/jesomi-cozy.json": LAYOUT_BODY });
    mockFetch({}); // both HTTP paths throw
    const state = linkedState("jesomi-cozy", repoDir);
    const res = await syncLayoutSource("jesomi-cozy", state);
    // The clone's HEAD sha becomes the tracking baseline even though the API
    // is unreachable — the layout must not stay stuck on "Needs Sync".
    assert.match(res.sha ?? "", /^[0-9a-f]{40}$/);
    assert.equal(state.layouts["jesomi-cozy"].installedSha, res.sha);
    const written = fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8");
    assert.equal(JSON.parse(written).upstream, "v9");
    // The clone directory must not linger.
    const tmpEntries = fs.existsSync(path.join(home, "data", "modman", "tmp"))
      ? fs.readdirSync(path.join(home, "data", "modman", "tmp"))
      : [];
    assert.deepEqual(tmpEntries.filter((e) => e.startsWith("layout-")), []);
  });
});

test("an API 200 with empty content falls through to the raw CDN instead of aborting", async () => {
  // The Windows report: the contents API answered OK but the decoded content
  // was empty, and the old code treated that as a successful download — the
  // chain stopped there and sync died with "every download path returned
  // empty content" without ever trying raw or git.
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    const calls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith("https://api.github.com/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ encoding: "base64", content: "" }),
        };
      }
      if (u.startsWith("https://raw.githubusercontent.com/")) {
        return { ok: true, status: 200, text: async () => LAYOUT_BODY };
      }
      throw new Error(`unexpected fetch: ${u}`);
    };
    const state = linkedState("jesomi-cozy");
    const res = await syncLayoutSource("jesomi-cozy", state);
    assert.equal(res.sha, null); // raw path → no sha from the API
    const written = fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8");
    assert.equal(JSON.parse(written).upstream, "v9");
    assert.ok(calls.some((u) => u.startsWith("https://raw.githubusercontent.com/")), "raw must be attempted after the empty API body");
  });
});

test("empty content from every path lists each stage's diagnosis", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith("https://api.github.com/")) {
        return { ok: true, status: 200, json: async () => ({ encoding: "base64", content: "" }) };
      }
      if (u.startsWith("https://raw.githubusercontent.com/")) {
        return { ok: true, status: 200, text: async () => "   " };
      }
      throw new Error(`unexpected fetch: ${u}`);
    };
    stub.failCommands.add("git");
    const state = linkedState("jesomi-cozy");
    await assert.rejects(
      () => syncLayoutSource("jesomi-cozy", state),
      (err) => {
        assert.match(err.message, /API: GitHub API returned empty content .* \(content field length 0\)/);
        assert.match(err.message, /raw: raw\.githubusercontent\.com returned empty content/);
        assert.match(err.message, /git: git is not on PATH/);
        return true;
      },
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8")).local, true);
  });
});

test("sync installs a newly bundled mod the layout references but the machine lacks", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    // Upstream layout now mounts jesomi-statusbar, a mod added after this
    // machine first installed the layout (the reported "did not load" case).
    const upstream = JSON.stringify({
      type: "root",
      children: [{ id: "statusbar", type: "block", size: { px: 30 }, content: { mod: "jesomi-statusbar" } }],
    });
    const repoDir = path.join(home, "git-src-bundled");
    makeLocalRepo(repoDir, {
      "layouts/jesomi-cozy.json": upstream,
      "mods/jesomi-statusbar/main.js": "export default class JesomiStatusBar {};\n",
      "mods/jesomi-statusbar/mod.json": JSON.stringify({ place: "none", title: "Jesomi Status Bar" }),
    });
    mockFetch({}); // both HTTP paths throw → layout itself comes from git
    stub.failCommands.add("herdr-app"); // health check reports missingCli (ok)
    const state = linkedState("jesomi-cozy", repoDir);
    await syncLayoutSource("jesomi-cozy", state);
    assert.equal(
      fs.readFileSync(path.join(home, "mods", "jesomi-statusbar", "main.js"), "utf8"),
      "export default class JesomiStatusBar {};\n",
    );
    assert.equal(state.mods["jesomi-statusbar"].source.subpath, "mods/jesomi-statusbar");
    assert.match(state.mods["jesomi-statusbar"].installedSha ?? "", /^[0-9a-f]{40}$/);
    // The layout JSON itself was synced, and no clone directories linger.
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "layouts", "jesomi-cozy.json"), "utf8")).children[0].content.mod, "jesomi-statusbar");
    const tmpEntries = fs.existsSync(path.join(home, "data", "modman", "tmp"))
      ? fs.readdirSync(path.join(home, "data", "modman", "tmp"))
      : [];
    assert.deepEqual(tmpEntries.filter((e) => e.startsWith("layout-")), []);
  });
});

test("a clone that exits 0 without the file reports what the checkout contains", async () => {
  await withHome(async (home) => {
    writeLiveLayout(home, "jesomi-cozy");
    const repoDir = path.join(home, "git-src2");
    makeLocalRepo(repoDir, { "layouts/other.json": "{}", "README.md": "# hi" });
    mockFetch({});
    // The linked subpath does not exist in the repo — the clone still succeeds.
    const state = linkedState("jesomi-cozy", repoDir);
    state.layouts["jesomi-cozy"].source.subpath = "layouts/jesomi-cozy.json";
    await assert.rejects(
      () => syncLayoutSource("jesomi-cozy", state),
      (err) => {
        assert.match(err.message, /Could not download/);
        assert.match(err.message, /git clone exited 0 but layouts\/jesomi-cozy\.json is not in the checkout/);
        const rootPart = err.message.match(/clone root contains: ([^)]+)/)?.[1] ?? "";
        const rootNames = rootPart.split(", ");
        assert.ok(rootNames.includes("layouts"), `clone root should list layouts/, got: ${rootPart}`);
        assert.ok(rootNames.includes("README.md"), `clone root should list README.md, got: ${rootPart}`);
        return true;
      },
    );
  });
});