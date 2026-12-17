// Layout asset sidecar: +install used to copy only the layout JSON, leaving the
// files it references (themes, background/preview images) dangling on fresh
// machines — the layout rendered with a default-theme fallback and a magenta
// placeholder backdrop. These tests cover reference collection plus
// materialization from a clone (install) and from upstream (sync).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { collectLayoutAssetRefs, copyLayoutAssetsFromClone, syncLayoutSource } =
  await import("../mods/modman/herdr-ops.js");
const { fetchRepoFileBuffer } = await import("../mods/modman/sources.js");
const { defaultState } = await import("../mods/modman/store.js");

const REAL_FETCH = globalThis.fetch;

// A diary-style layout: theme pair, root background, preview, and wallpaper
// option patches that swap the background image. "chrome" is a color token,
// not an image, and must not be collected.
const DIARY_LAYOUT = {
  id: "root",
  title: "Jesomi Pastel Diary",
  theme: { dark: "jesomi-diary-dark", light: "jesomi-diary-light" },
  background: { image: "backgrounds/jesomi-diary-dark.png", fit: "cover" },
  preview: "layouts/jesomi-diary.png",
  options: {
    wallpaper: {
      kind: "choice",
      default: "dark",
      set: {
        dark: { root: { background: { image: "backgrounds/jesomi-diary-dark.png" } } },
        light: { root: { background: { image: "backgrounds/jesomi-diary-light.png" } } },
        off: { root: { background: { image: "chrome" } } },
      },
    },
  },
  children: [
    {
      id: "sidebar",
      type: "column",
      children: [
        { id: "spaces-card", type: "block", content: { mod: "jesomi-tree" } },
        { id: "buddy-card", type: "block", content: { mod: "jesomi-buddy" } },
      ],
    },
  ],
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x7f, 0x42]);

async function withHome(fn) {
  const home = stub.appHome();
  for (const dir of ["layouts", "themes", "backgrounds", "data"]) {
    await fs.rm(path.join(home, dir), { recursive: true, force: true });
  }
  await fs.mkdir(path.join(home, "layouts"), { recursive: true });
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

test("collectLayoutAssetRefs finds theme names and image paths, skips color tokens", () => {
  const refs = collectLayoutAssetRefs(DIARY_LAYOUT);
  assert.deepEqual(
    refs.imagePaths.sort(),
    [
      "backgrounds/jesomi-diary-dark.png",
      "backgrounds/jesomi-diary-light.png",
      "layouts/jesomi-diary.png",
    ]
  );
  assert.deepEqual(refs.themeNames.sort(), ["jesomi-diary-dark", "jesomi-diary-light"]);
});

test("collectLayoutAssetRefs accepts a bare-string theme and ignores path escapes", () => {
  const refs = collectLayoutAssetRefs({
    theme: "solo-theme",
    background: { image: "../../etc/passwd.png" },
    preview: "not-an-image.txt",
  });
  assert.deepEqual(refs.themeNames, ["solo-theme"]);
  assert.deepEqual(refs.imagePaths, []);
});

test("copyLayoutAssetsFromClone materializes referenced files and reports misses", async () => {
  await withHome(async (home) => {
    const clone = await fs.mkdtemp(path.join(os.tmpdir(), "modman-clone-"));
    await fs.mkdir(path.join(clone, "themes"), { recursive: true });
    await fs.mkdir(path.join(clone, "backgrounds"), { recursive: true });
    await fs.mkdir(path.join(clone, "layouts"), { recursive: true });
    const themeJson = JSON.stringify({ background: "#211b20" });
    await fs.writeFile(path.join(clone, "themes", "jesomi-diary-dark.json"), themeJson);
    await fs.writeFile(path.join(clone, "themes", "jesomi-diary-light.json"), themeJson);
    await fs.writeFile(path.join(clone, "backgrounds", "jesomi-diary-dark.png"), PNG_BYTES);
    await fs.writeFile(path.join(clone, "backgrounds", "jesomi-diary-light.png"), PNG_BYTES);
    await fs.writeFile(path.join(clone, "layouts", "jesomi-diary.png"), PNG_BYTES);

    const layout = JSON.parse(JSON.stringify(DIARY_LAYOUT));
    // one reference the repo does not carry → reported, not fatal
    layout.options.wallpaper.set.off.root.background.image = "backgrounds/nope.png";

    const res = await copyLayoutAssetsFromClone(layout, clone);
    assert.ok(!res.missing.includes("backgrounds/jesomi-diary-dark.png"));
    assert.ok(res.missing.includes("backgrounds/nope.png"));

    // theme JSONs land in appHome/themes with their content intact
    const themeWritten = await fs.readFile(path.join(home, "themes", "jesomi-diary-dark.json"), "utf8");
    assert.equal(JSON.parse(themeWritten).background, "#211b20");
    // binary assets round-trip byte-exact
    const pngWritten = await fs.readFile(path.join(home, "backgrounds", "jesomi-diary-dark.png"));
    assert.deepEqual(pngWritten, PNG_BYTES);
    const previewWritten = await fs.readFile(path.join(home, "layouts", "jesomi-diary.png"));
    assert.deepEqual(previewWritten, PNG_BYTES);
    await fs.rm(clone, { recursive: true, force: true });
  });
});

function mockFetchByPath(files) {
  // files: { urlSuffix: string | Buffer }. api.github.com always fails so the
  // raw CDN path (the only one binary-safe without the API) is exercised.
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith("https://api.github.com/")) throw new Error("mocked API outage");
    if (u.startsWith("https://raw.githubusercontent.com/")) {
      for (const [suffix, body] of Object.entries(files)) {
        if (u.endsWith(suffix)) {
          const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
            text: async () => buf.toString("utf8"),
          };
        }
      }
      throw new Error(`unexpected raw path: ${u}`);
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return calls;
}

test("fetchRepoFileBuffer keeps binary bytes intact via the raw fallback", async () => {
  await withHome(async () => {
    mockFetchByPath({ "backgrounds/x.png": PNG_BYTES });
    const buf = await fetchRepoFileBuffer({
      owner: "acme",
      repo: "repo",
      branch: null,
      subpath: "backgrounds/x.png",
    });
    assert.deepEqual(buf, PNG_BYTES);
  });
});

test("fetchRepoFileBuffer throws when both download paths fail", async () => {
  await withHome(async () => {
    globalThis.fetch = async () => {
      throw new Error("total outage");
    };
    await assert.rejects(
      fetchRepoFileBuffer({ owner: "acme", repo: "repo", branch: null, subpath: "themes/t.json" }),
      /total outage|Could not download/
    );
  });
});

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

test("syncLayoutSource refreshes referenced assets alongside the layout", async () => {
  await withHome(async (home) => {
    // a live layout from before the asset feature, plus its source link
    await fs.writeFile(
      path.join(home, "layouts", "jesomi-cozy.json"),
      JSON.stringify({ id: "root", title: "old" })
    );
    const state = linkedState("jesomi-cozy");

    const newLayout = JSON.parse(JSON.stringify(DIARY_LAYOUT));
    mockFetchByPath({
      "layouts/jesomi-cozy.json": JSON.stringify(newLayout),
      "themes/jesomi-diary-dark.json": JSON.stringify({ background: "#211b20" }),
      "themes/jesomi-diary-light.json": JSON.stringify({ background: "#fcf8f0" }),
      "backgrounds/jesomi-diary-dark.png": PNG_BYTES,
      "backgrounds/jesomi-diary-light.png": PNG_BYTES,
      "layouts/jesomi-diary.png": PNG_BYTES,
    });

    const res = await syncLayoutSource("jesomi-cozy", state);
    assert.equal(res.sha, null); // API down → no fresh sha
    assert.equal(state.layouts["jesomi-cozy"].lastError, null);

    // layout itself updated
    const written = JSON.parse(
      await fs.readFile(path.join(home, "layouts", "jesomi-cozy.json"), "utf8")
    );
    assert.equal(written.title, "Jesomi Pastel Diary");
    // referenced assets materialized from upstream, binary-exact
    const theme = JSON.parse(
      await fs.readFile(path.join(home, "themes", "jesomi-diary-dark.json"), "utf8")
    );
    assert.equal(theme.background, "#211b20");
    assert.deepEqual(
      await fs.readFile(path.join(home, "backgrounds", "jesomi-diary-dark.png")),
      PNG_BYTES
    );
    assert.deepEqual(
      await fs.readFile(path.join(home, "layouts", "jesomi-diary.png")),
      PNG_BYTES
    );
  });
});
