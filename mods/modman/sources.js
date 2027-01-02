import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { exec } from "herdr";
import { joinPath, normalizePath, parentDir, removeDirRecursive, tmpRoot } from "./store.js";

const VALID_SLUG = /^[A-Za-z0-9_.-]+$/;
const MOD_MARKER_FILES = ["main.js", "mod.json", "link.js"];
const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "herdr-modman",
};

export async function isGitAvailable() {
  try {
    const r = await exec("git", ["--version"], { timeout: 5000 });
    return r.code === 0;
  } catch {
    return false;
  }
}

// When the user is signed in through the GitHub CLI, authenticated API requests raise the
// ceiling from 60/hour (unauthenticated) to 5000/hour — an "Update All" burst or a shared
// machine exhausts the anonymous quota easily. The token lives in memory only: never written
// to state files, logs, or error messages, and never passed on a command line.
const GH_TOKEN_TTL_MS = 10 * 60_000; // re-resolve periodically so `gh auth login` mid-session is picked up
let ghTokenCache = null; // { token: string|null, at: number }
let ghTokenPromise = null; // single-flight: a concurrent burst fires at most one `gh auth token`

async function resolveGhToken() {
  try {
    const r = await exec("gh", ["auth", "token"], { timeout: 5000 });
    if (r.code !== 0) return null; // gh present but not logged in
    const token = String(r.stdout ?? "").trim();
    return token || null;
  } catch {
    return null; // gh not installed — stay unauthenticated like before
  }
}

export async function githubAuthToken() {
  if (ghTokenCache && Date.now() - ghTokenCache.at < GH_TOKEN_TTL_MS) return ghTokenCache.token;
  if (!ghTokenPromise) {
    ghTokenPromise = resolveGhToken().then((token) => {
      ghTokenCache = { token, at: Date.now() };
      ghTokenPromise = null;
      return token;
    });
  }
  return ghTokenPromise;
}

/** Test-only: drop the cached token so a test can change the injected `gh` response. */
export function invalidateGhTokenCache() {
  ghTokenCache = null;
  ghTokenPromise = null;
}

/** Headers for every api.github.com request, with Bearer auth when a gh login exists. */
export async function ghHeaders() {
  const headers = { ...GH_HEADERS };
  const token = await githubAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function cleanRepoName(repo) {
  return String(repo ?? "").replace(/\.git$/i, "");
}

function validateOwnerRepo(owner, repo, rawInput) {
  if (!owner || !repo || !VALID_SLUG.test(owner) || !VALID_SLUG.test(repo)) {
    throw new Error(`Invalid repository reference: "${rawInput}"`);
  }
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new Error(`Invalid repository reference: "${rawInput}"`);
  }
}

export function parseSourceInput(raw) {
  const rawInput = String(raw ?? "").trim();
  if (!rawInput) {
    throw new Error("Please enter a GitHub repo (owner/repo), GitHub URL, or herdr.dev URL.");
  }

  // git@github.com:owner/repo.git
  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(rawInput);
  if (sshMatch) {
    const owner = sshMatch[1];
    const repo = cleanRepoName(sshMatch[2]);
    validateOwnerRepo(owner, repo, rawInput);
    return {
      repoUrl: `https://github.com/${owner}/${repo}.git`,
      webUrl: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      branch: null,
      subpath: null,
      rawInput,
    };
  }

  // Shorthand: owner/repo[/tree/branch[/subpath]] (no protocol, no domain)
  if (!rawInput.includes("://") && !rawInput.startsWith("github.com/") && !rawInput.startsWith("herdr.dev/")) {
    const parts = rawInput.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length >= 2) {
      const owner = parts[0];
      const repo = cleanRepoName(parts[1]);
      validateOwnerRepo(owner, repo, rawInput);
      let branch = null;
      let subpath = null;
      if (parts[2] === "tree" && parts.length >= 4) {
        branch = parts[3];
        subpath = parts.length > 4 ? parts.slice(4).join("/") : null;
      } else if (parts.length > 2) {
        throw new Error(`Unsupported shorthand path: "${rawInput}". Use owner/repo or owner/repo/tree/<branch>[/<subpath>].`);
      }
      validateSubpath(subpath, rawInput);
      return {
        repoUrl: `https://github.com/${owner}/${repo}.git`,
        webUrl: `https://github.com/${owner}/${repo}`,
        owner,
        repo,
        branch,
        subpath,
        rawInput,
      };
    }
    throw new Error(`Invalid source format: "${rawInput}". Use owner/repo, github.com/..., or a herdr.dev URL.`);
  }

  const normalized = rawInput.includes("://") ? rawInput : `https://${rawInput}`;
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`Invalid URL: "${rawInput}"`);
  }

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);

  if (host === "herdr.dev" || host === "www.herdr.dev") {
    if ((segments[0] !== "mods" && segments[0] !== "layouts") || segments.length < 3) {
      throw new Error(
        `Invalid herdr.dev URL: "${rawInput}". Use herdr.dev/mods/<owner>/<repo> or herdr.dev/layouts/<owner>/<repo>.`
      );
    }
    const owner = segments[1];
    const repo = cleanRepoName(segments[2]);
    validateOwnerRepo(owner, repo, rawInput);
    let branch = null;
    let subpath = null;
    if (segments[3] === "tree" && segments.length >= 5) {
      branch = segments[4];
      subpath = segments.length > 5 ? segments.slice(5).join("/") : null;
    } else if (segments.length > 3) {
      subpath = segments.slice(3).join("/");
    }
    validateSubpath(subpath, rawInput);
    return {
      repoUrl: `https://github.com/${owner}/${repo}.git`,
      webUrl: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      branch,
      subpath,
      rawInput,
    };
  }

  if (host === "github.com" || host === "www.github.com") {
    if (segments.length < 2) {
      throw new Error(`Invalid GitHub URL: "${rawInput}"`);
    }
    const owner = segments[0];
    const repo = cleanRepoName(segments[1]);
    validateOwnerRepo(owner, repo, rawInput);
    let branch = null;
    let subpath = null;
    if (segments[2] === "tree" && segments.length >= 4) {
      branch = segments[3];
      subpath = segments.length > 4 ? segments.slice(4).join("/") : null;
    } else if (segments.length > 2) {
      throw new Error(`Unsupported GitHub path: "${rawInput}". Use repo root or /tree/<branch>[/<subpath>].`);
    }
    validateSubpath(subpath, rawInput);
    return {
      repoUrl: `https://github.com/${owner}/${repo}.git`,
      webUrl: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
      branch,
      subpath,
      rawInput,
    };
  }

  throw new Error(`Unsupported host "${host}". Use GitHub or herdr.dev URLs.`);
}

// Subpaths are joined onto the clone directory, so reject anything that could escape it.
// Backslashes are treated as separators (joinPath converts them), so they must be
// normalized BEFORE splitting — otherwise "..\\..\\etc" slips past the segment check.
/**
 * @param {string|null} subpath
 * @param {string} [rawInput]
 * @returns {string|null} normalized forward-slash path, or null when empty
 */
export function assertSafeSubpath(subpath, rawInput = subpath) {
  if (subpath === undefined || subpath === null || subpath === "") return null;
  const raw = String(subpath);
  if (raw.includes("\0")) {
    throw new Error(`Invalid subpath in "${rawInput}": path contains a NUL byte.`);
  }
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Invalid subpath in "${rawInput}": path must be relative.`);
  }
  const segments = normalized.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid subpath in "${rawInput}": path segments must not be empty, ".", or "..".`);
  }
  return segments.join("/");
}

/**
 * @param {string|null} subpath
 * @param {string} rawInput
 */
function validateSubpath(subpath, rawInput) {
  assertSafeSubpath(subpath, rawInput);
}

// Resolve a validated relative path under baseDir and prove the result cannot
// escape it (defense in depth on top of assertSafeSubpath).
function resolveInside(baseDir, relPath, rawInput = relPath) {
  const safeRel = assertSafeSubpath(relPath, rawInput);
  if (!safeRel) throw new Error(`Invalid empty path in "${rawInput}".`);
  const base = normalizePath(baseDir);
  const abs = normalizePath(joinPath(base, safeRel));
  if (!abs.startsWith(`${base}/`)) {
    throw new Error(`Invalid subpath in "${rawInput}": path escapes the target directory.`);
  }
  return abs;
}

// Validate a path coming from a GitHub tree entry (arbitrary depth, may be
// nested). Returns the normalized path or null when it could escape the clone.
function safeTreePath(p) {
  try {
    return assertSafeSubpath(p, p);
  } catch {
    return null;
  }
}

export async function resolveSourceInput(raw) {
  const direct = parseSourceInput(raw);
  const trimmed = String(raw ?? "").trim();
  const isHerdrUrl = /^(?:https?:\/\/)?(?:www\.)?herdr\.dev\/mods\//i.test(trimmed);
  if (!isHerdrUrl) return direct;

  try {
    const pageUrl = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    const res = await fetch(pageUrl, { headers: { "User-Agent": "herdr-modman" } });
    if (!res.ok) return direct;
    const html = await res.text();
    const matches = html.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/tree\/[A-Za-z0-9_.-]+(?:\/[^\s"'<>)]*)?)?/gi) ?? [];
    const filtered = matches.filter((u) => !/^https:\/\/github\.com\/herdrdev\/herdr(?:\/|$)/i.test(u));
    // Only a non-Herdr-app link may become the source: if every link on the page is the
    // Herdr app repo itself, fall through to the direct owner/repo mapping instead of
    // tracking the app as the mod's source.
    const candidateUrl = filtered[0] ?? null;
    if (candidateUrl) {
      const resolved = parseSourceInput(candidateUrl.replace(/[.,;]+$/, ""));
      return {
        ...resolved,
        rawInput: direct.rawInput,
      };
    }
  } catch {
    // Fall back to direct herdr.dev/mods owner/repo mapping when offline or unparseable.
  }
  return direct;
}

export async function detectGitSource(modDir) {
  try {
    const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: modDir });
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;

    // The folder may merely sit inside a larger repository (~/.config tracked by a
    // dotfiles repo, say) without being part of it — ignored or untracked content.
    // Then the repo's origin/HEAD says nothing about this mod and adopting would track
    // it under an unrelated repository, so require git to actually track files here.
    const tracked = await exec("git", ["ls-files", "--", "."], { cwd: modDir }).catch(() => null);
    if (!tracked || tracked.code !== 0 || !tracked.stdout.trim()) return null;

    const [remoteRes, shaRes, branchRes, prefixRes] = await Promise.all([
      exec("git", ["remote", "get-url", "origin"], { cwd: modDir }).catch(() => null),
      exec("git", ["rev-parse", "HEAD"], { cwd: modDir }).catch(() => null),
      exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: modDir }).catch(() => null),
      exec("git", ["rev-parse", "--show-prefix"], { cwd: modDir }).catch(() => null),
    ]);

    const remoteUrl = remoteRes?.code === 0 ? remoteRes.stdout.trim() : "";
    if (!remoteUrl) return null;

    const sha = shaRes?.code === 0 ? shaRes.stdout.trim() : null;
    const rawBranch = branchRes?.code === 0 ? branchRes.stdout.trim() : null;
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
    const subpath = prefixRes?.code === 0 ? normalizePath(prefixRes.stdout.trim()) || null : null;

    // Only GitHub / herdr.dev remotes are adoptable: parseSourceInput
    // rejects other hosts (file://, other git hosts, local paths). Falling
    // back to the raw URL would adopt an unrelated repository as this mod's
    // source, with clone/ls-remote later pointed at it.
    let parsed;
    try {
      parsed = parseSourceInput(remoteUrl);
    } catch {
      return null;
    }
    const source = {
      ...parsed,
      branch: branch || parsed.branch,
      subpath,
    };

    return { source, sha, branch };
  } catch {
    return null;
  }
}

export async function fetchSubpathLatestSha(source) {
  if (!source?.owner || !source?.repo) return null;
  try {
    const params = ["per_page=1"];
    if (source.branch) params.push(`sha=${encodeURIComponent(source.branch)}`);
    if (source.subpath) params.push(`path=${encodeURIComponent(source.subpath)}`);
    const url = `https://api.github.com/repos/${source.owner}/${source.repo}/commits?${params.join("&")}`;
    const res = await fetch(url, { headers: await ghHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    const sha = Array.isArray(data) ? data[0]?.sha : null;
    return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function fetchRepoFileContent(source) {
  if (!source?.owner || !source?.repo || !source.subpath) {
    throw new Error("A repository subpath is required to download a file.");
  }
  const ref = source.branch ? `?ref=${encodeURIComponent(source.branch)}` : "";
  const encodedPath = String(source.subpath).split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${source.owner}/${source.repo}/contents/${encodedPath}${ref}`;
  const res = await fetch(url, { headers: await ghHeaders() });
  if (!res.ok) {
    throw new Error(`GitHub API returned ${res.status} for ${source.owner}/${source.repo}/${source.subpath}`);
  }
  const data = await res.json();
  if (data?.encoding !== "base64" || typeof data.content !== "string") {
    throw new Error("GitHub API did not return file content.");
  }
  // GitHub returns base64 with newlines; normalize before decoding so runtimes
  // whose Buffer polyfill does not strip whitespace still decode it.
  const text = Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8");
  if (!text.trim()) {
    // "OK" response, empty after decode: either GitHub sent empty content or
    // this runtime's base64 decode misbehaves (observed on a Windows install
    // where mod flows never touched this path). Treat it as a stage failure —
    // NOT a successful download — so callers fall through to the next path,
    // and carry the raw field length so the two causes can be told apart.
    throw new Error(
      `GitHub API returned empty content for ${source.owner}/${source.repo}/${source.subpath} (content field length ${data.content.length})`
    );
  }
  return text;
}

// Second download path for single files: the raw CDN. It has no API quota and
// needs no git, so it rescues syncs where the contents API is rate-limited or
// unreachable. `HEAD` resolves to the repository's default branch, which is
// what a branch-less source wants.
export async function fetchRepoFileRaw(source) {
  if (!source?.owner || !source?.repo || !source.subpath) {
    throw new Error("A repository subpath is required to download a file.");
  }
  const ref = source.branch ?? "HEAD";
  const encodedPath = String(source.subpath).split("/").map(encodeURIComponent).join("/");
  const url = `https://raw.githubusercontent.com/${source.owner}/${source.repo}/${encodeURIComponent(ref)}/${encodedPath}`;
  const res = await fetch(url, { headers: { "User-Agent": "herdr-modman" } });
  if (!res.ok) {
    throw new Error(`raw.githubusercontent.com returned ${res.status} for ${source.owner}/${source.repo}/${source.subpath}`);
  }
  const text = await res.text();
  if (!text.trim()) {
    // Same rule as the contents API: an empty body is a stage failure, not a
    // download, so the chain falls through to the git clone instead of writing
    // an empty layout file.
    throw new Error(`raw.githubusercontent.com returned empty content for ${source.owner}/${source.repo}/${source.subpath}`);
  }
  return text;
}

// Binary-capable single-file download for layout assets (background PNGs, etc.):
// the contents API (base64) first, then the raw CDN. Unlike fetchRepoFileContent
// and fetchRepoFileRaw — which decode as text and would corrupt binary files —
// this returns the bytes untouched.
export async function fetchRepoFileBuffer(source) {
  if (!source?.owner || !source?.repo || !source.subpath) {
    throw new Error("A repository subpath is required to download a file.");
  }
  const encodedPath = String(source.subpath).split("/").map(encodeURIComponent).join("/");
  const ref = source.branch ? `?ref=${encodeURIComponent(source.branch)}` : "";
  try {
    const res = await fetch(
      `https://api.github.com/repos/${source.owner}/${source.repo}/contents/${encodedPath}${ref}`,
      { headers: await ghHeaders() }
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.encoding === "base64" && typeof data.content === "string") {
        const buf = Buffer.from(data.content.replace(/\s+/g, ""), "base64");
        if (buf.length > 0) return buf;
      }
    }
  } catch {
    // fall through to the raw CDN
  }
  const rawRef = source.branch ?? "HEAD";
  const rawRes = await fetch(
    `https://raw.githubusercontent.com/${source.owner}/${source.repo}/${encodeURIComponent(rawRef)}/${encodedPath}`,
    { headers: { "User-Agent": "herdr-modman" } }
  );
  if (!rawRes.ok) {
    throw new Error(
      `Could not download ${source.owner}/${source.repo}/${source.subpath} from the API or the raw CDN`
    );
  }
  const buf = Buffer.from(await rawRes.arrayBuffer());
  if (buf.length === 0) {
    throw new Error(
      `raw.githubusercontent.com returned empty content for ${source.owner}/${source.repo}/${source.subpath}`
    );
  }
  return buf;
}

async function fetchIncomingCommits(owner, repo, installedSha, remoteSha, subpath = null) {
  try {
    if (subpath) {
      const listUrl = `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(remoteSha)}&path=${encodeURIComponent(subpath)}&per_page=6`;
      const res = await fetch(listUrl, { headers: await ghHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const out = [];
          for (const c of data) {
            if (installedSha && String(c.sha ?? "").toLowerCase() === installedSha.toLowerCase()) break;
            out.push({
              sha: String(c.sha ?? "").slice(0, 7),
              message: String(c.commit?.message ?? "").split("\n")[0],
              date: c.commit?.author?.date ?? null,
            });
            if (out.length >= 5) break;
          }
          return out;
        }
      }
    }
    if (installedSha && remoteSha) {
      const compareUrl = `https://api.github.com/repos/${owner}/${repo}/compare/${installedSha}...${remoteSha}`;
      const res = await fetch(compareUrl, { headers: await ghHeaders() });
      if (res.ok) {
        const data = await res.json();
        const commits = Array.isArray(data?.commits) ? data.commits : [];
        if (commits.length > 0) {
          return commits.slice(-5).reverse().map((c) => ({
            sha: String(c.sha ?? "").slice(0, 7),
            message: String(c.commit?.message ?? "").split("\n")[0],
            date: c.commit?.author?.date ?? null,
          }));
        }
      }
    }
    const listUrl = `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(remoteSha)}&per_page=5`;
    const res = await fetch(listUrl, { headers: await ghHeaders() });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.slice(0, 5).map((c) => ({
      sha: String(c.sha ?? "").slice(0, 7),
      message: String(c.commit?.message ?? "").split("\n")[0],
      date: c.commit?.author?.date ?? null,
    }));
  } catch {
    return [];
  }
}

export async function checkRemoteUpdate(source, installedSha) {
  let remoteSha = null;
  let viaApi = false;
  let gitErr = null;

  if (source.subpath && source.owner && source.repo) {
    remoteSha = await fetchSubpathLatestSha(source);
    if (remoteSha) viaApi = true;
  }

  if (!remoteSha && !source.subpath) {
    // ls-remote cannot be scoped to a monorepo subpath — it would return the whole
    // repository HEAD, which is almost never the subpath-scoped installedSha and would
    // fabricate a false "update available". Subpath sources rely on the API (retried
    // below) and report the failure instead of guessing.
    const ref = source.branch ? `refs/heads/${source.branch}` : "HEAD";
    try {
      const r = await exec("git", ["ls-remote", source.repoUrl, ref], { timeout: 15000 });
      if (r.code === 0) {
        const firstLine = r.stdout.trim().split(/\r?\n/)[0] ?? "";
        const shaMatch = /^([0-9a-f]{40})\b/i.exec(firstLine);
        if (shaMatch) remoteSha = shaMatch[1].toLowerCase();
        else gitErr = `Could not resolve remote ref "${ref}" for ${source.repoUrl}`;
      } else {
        gitErr = (r.stderr || r.stdout || "git ls-remote failed").trim();
      }
    } catch (err) {
      gitErr = String(err?.message ?? err ?? "git unavailable");
    }
  }

  if (!remoteSha && source.owner && source.repo) {
    remoteSha = await fetchSubpathLatestSha(source);
    if (remoteSha) viaApi = true;
  }

  if (!remoteSha) {
    throw new Error(gitErr || `Failed to check remote updates for ${source.repoUrl}${source.subpath ? " (subpath sources need the GitHub API — it is unreachable or rate-limited)" : ""}`);
  }

  const hasUpdate = Boolean(remoteSha && installedSha && remoteSha !== installedSha.toLowerCase());
  const commits = hasUpdate && source.owner && source.repo
    ? await fetchIncomingCommits(source.owner, source.repo, installedSha, remoteSha, source.subpath)
    : [];
  return { remoteSha, hasUpdate, commits, viaApi };
}

// Materialize a repository checkout through the GitHub API (the fallback when
// `git clone` is unavailable, e.g. no git on PATH on Windows). Without
// `layoutRepo`, only root files and `mods/` are fetched — enough for mod
// installs. With `layoutRepo`, `layouts/`, `themes/`, `backgrounds/` and image
// files are fetched too, since layout installs need the layout JSON, its
// themes and its bundled mods; omitting `layouts/` made every git-less layout
// install fail with "No layout JSON files were found".
export async function downloadRepoViaGitHubApi(source, cloneDir, { layoutRepo = false } = {}) {
  const { owner, repo } = source;
  let branch = source.branch;
  if (!branch) {
    const repoRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: await ghHeaders() });
    if (!repoRes.ok) {
      throw new Error(`GitHub API repo lookup failed (${repoRes.status})`);
    }
    const repoInfo = await repoRes.json();
    branch = repoInfo?.default_branch ?? "main";
  }

  const commitRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`,
    { headers: await ghHeaders() }
  );
  if (!commitRes.ok) {
    throw new Error(`GitHub API commit lookup failed (${commitRes.status})`);
  }
  const commitData = await commitRes.json();
  const commitSha = String(commitData?.sha ?? "").toLowerCase();
  if (!commitSha) throw new Error("GitHub API did not return a commit SHA.");

  const treeRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${commitSha}?recursive=1`,
    { headers: await ghHeaders() }
  );
  if (!treeRes.ok) {
    throw new Error(`GitHub API tree lookup failed (${treeRes.status})`);
  }
  const treeData = await treeRes.json();
  // A truncated tree means GitHub returned only part of it (huge repositories): installing
  // that would silently drop files, and a health check looking at the present ones could
  // still pass. Fail loudly instead.
  if (treeData?.truncated === true) {
    throw new Error("GitHub API tree response was truncated — the repository is too large to download through the API; install from a git clone instead.");
  }
  const tree = Array.isArray(treeData?.tree) ? treeData.tree : [];

  const safeSubpath = source.subpath ? assertSafeSubpath(source.subpath, source.subpath) : null;
  const normSubpath = safeSubpath ? normalizePath(safeSubpath) : null;
  const IMAGE_EXT = /\.(png|jpe?g|svg|webp|gif|avif)$/i;
  const blobs = [];
  for (const item of tree) {
    if (item.type !== "blob" || !item.path) continue;
    // A tree path is attacker-controlled JSON: reject backslashes, "..",
    // absolute paths and drive prefixes before it is ever joined onto cloneDir.
    const p = safeTreePath(item.path);
    if (!p) {
      throw new Error(`GitHub API tree contained an unsafe path: ${JSON.stringify(String(item.path)).slice(0, 120)}`);
    }
    if (p.startsWith(".git/") || p.includes("/node_modules/") || p.startsWith("node_modules/")) continue;
    if (p === "preview.png") continue;
    const keep = (normSubpath && (p === normSubpath || p.startsWith(`${normSubpath}/`) || p === "keys.json" || p === "RECIPE.md"))
      || (!(normSubpath && !layoutRepo) && (p.startsWith("mods/") || !p.includes("/")
        || (layoutRepo && (p.startsWith("layouts/") || p.startsWith("themes/") || p.startsWith("backgrounds/") || IMAGE_EXT.test(p)))));
    if (keep) blobs.push({ ...item, path: p });
  }

  await fs.mkdir(cloneDir, { recursive: true });
  const concurrency = 5;
  let idx = 0;

  async function worker() {
    while (idx < blobs.length) {
      const blob = blobs[idx++];
      const blobRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/git/blobs/${blob.sha}`,
        { headers: await ghHeaders() }
      );
      if (!blobRes.ok) {
        throw new Error(`GitHub API blob download failed (${blobRes.status}) for ${blob.path}`);
      }
      const blobData = await blobRes.json();
      const content = String(blobData?.content ?? "").replace(/\s+/g, "");
      const bytes = blobData?.encoding === "base64"
        ? Buffer.from(content, "base64")
        : Buffer.from(String(blobData?.content ?? ""), "utf8");
      const dest = resolveInside(cloneDir, blob.path);
      await fs.mkdir(parentDir(dest), { recursive: true });
      await fs.writeFile(dest, bytes);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, blobs.length)) }, worker));
  return { commitSha, branch, viaApi: true };
}

async function hasModMarker(dir) {
  for (const file of MOD_MARKER_FILES) {
    if (await fs.exists(joinPath(dir, file)).catch(() => false)) {
      return true;
    }
  }
  return false;
}

function basenameOf(p) {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export async function cloneAndInspectRepo(source, targetModName = null) {
  const tmpDir = tmpRoot();
  await fs.mkdir(tmpDir, { recursive: true });
  const cloneDir = joinPath(
    tmpDir,
    `clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  let commitSha = null;
  let branch = source.branch;
  let viaApi = false;

  try {
    const args = ["clone", "--depth", "1"];
    if (source.branch) args.push("--branch", source.branch);
    args.push(source.repoUrl, cloneDir);

    let gitCloneErr = null;
    try {
      const cloneRes = await exec("git", args, { timeout: 60000 });
      if (cloneRes.code === 0) {
        const [shaRes, branchRes] = await Promise.all([
          exec("git", ["rev-parse", "HEAD"], { cwd: cloneDir }),
          exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: cloneDir }),
        ]);
        commitSha = shaRes.code === 0 ? shaRes.stdout.trim().toLowerCase() : null;
        const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
        branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : source.branch;
      } else {
        gitCloneErr = (cloneRes.stderr || cloneRes.stdout || "git clone failed").trim();
      }
    } catch (err) {
      gitCloneErr = String(err?.message ?? err ?? "git unavailable");
    }

    if (gitCloneErr) {
      if (source.owner && source.repo) {
        const apiRes = await downloadRepoViaGitHubApi(source, cloneDir);
        commitSha = apiRes.commitSha;
        branch = apiRes.branch;
        viaApi = true;
      } else {
        throw new Error(gitCloneErr);
      }
    }

    const candidates = [];
    if (source.subpath) {
      const absPath = resolveInside(cloneDir, source.subpath);
      if (!(await fs.exists(absPath).catch(() => false))) {
        throw new Error(`Subpath "${source.subpath}" was not found in repository.`);
      }
      if (!(await hasModMarker(absPath))) {
        throw new Error(`Subpath "${source.subpath}" does not contain main.js, mod.json, or link.js.`);
      }
      candidates.push({
        name: targetModName || basenameOf(source.subpath),
        subpath: normalizePath(source.subpath),
        absPath,
      });
    } else {
      const modsDir = joinPath(cloneDir, "mods");
      if (await fs.exists(modsDir).catch(() => false)) {
        const entries = await fs.readdir(modsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const absPath = joinPath(modsDir, entry.name);
          if (await hasModMarker(absPath)) {
            candidates.push({
              name: targetModName && entries.length === 1 ? targetModName : entry.name,
              subpath: `mods/${entry.name}`,
              absPath,
            });
          }
        }
      }
      if (candidates.length === 0 && (await hasModMarker(cloneDir))) {
        const fallbackName = (source.repo ?? "mod").replace(/^herdr-/, "");
        candidates.push({
          name: targetModName || fallbackName,
          subpath: "",
          absPath: cloneDir,
        });
      }
    }

    candidates.sort((a, b) => a.name.localeCompare(b.name));

    const rootKeys = joinPath(cloneDir, "keys.json");
    const hasKeysJson = await fs.exists(rootKeys).catch(() => false);
    const hasRecipe = await fs.exists(joinPath(cloneDir, "RECIPE.md")).catch(() => false);

    return {
      cloneDir,
      commitSha,
      branch,
      viaApi,
      candidates,
      hasKeysJson,
      keysJsonPath: hasKeysJson ? rootKeys : null,
      hasRecipe,
    };
  } catch (err) {
    await removeDirRecursive(cloneDir).catch(() => {});
    throw err;
  }
}

export async function inspectLayoutRepo(source) {
  const tmpDir = tmpRoot();
  await fs.mkdir(tmpDir, { recursive: true });
  const cloneDir = joinPath(
    tmpDir,
    `layout-clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  let commitSha = null;
  let branch = source.branch;
  let viaApi = false;

  try {
    const args = ["clone", "--depth", "1"];
    if (source.branch) args.push("--branch", source.branch);
    args.push(source.repoUrl, cloneDir);

    let gitCloneErr = null;
    try {
      const cloneRes = await exec("git", args, { timeout: 60000 });
      if (cloneRes.code === 0) {
        const [shaRes, branchRes] = await Promise.all([
          exec("git", ["rev-parse", "HEAD"], { cwd: cloneDir }),
          exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: cloneDir }),
        ]);
        commitSha = shaRes.code === 0 ? shaRes.stdout.trim().toLowerCase() : null;
        const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
        branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : source.branch;
      } else {
        gitCloneErr = (cloneRes.stderr || cloneRes.stdout || "git clone failed").trim();
      }
    } catch (err) {
      gitCloneErr = String(err?.message ?? err ?? "git unavailable");
    }

    if (gitCloneErr) {
      if (source.owner && source.repo) {
        const apiRes = await downloadRepoViaGitHubApi(source, cloneDir, { layoutRepo: true });
        commitSha = apiRes.commitSha;
        branch = apiRes.branch;
        viaApi = true;
      } else {
        throw new Error(gitCloneErr);
      }
    }

    const candidates = [];
    if (source.subpath) {
      // Explicit path: must point at a .json layout file.
      const absPath = resolveInside(cloneDir, source.subpath);
      if (!(await fs.exists(absPath).catch(() => false))) {
        throw new Error(`Subpath "${source.subpath}" was not found in repository.`);
      }
      if (!source.subpath.endsWith(".json")) {
        throw new Error(`Layout subpath must point to a .json file, got "${source.subpath}".`);
      }
      candidates.push({
        name: basenameOf(source.subpath).replace(/\.json$/, ""),
        subpath: normalizePath(source.subpath),
        absPath,
      });
    } else {
      // Convention: layout JSON files live in the repository's layouts/ directory.
      const layoutsDir = joinPath(cloneDir, "layouts");
      if (await fs.exists(layoutsDir).catch(() => false)) {
        const entries = (await fs.readdir(layoutsDir)).sort();
        for (const entry of entries) {
          if (!entry.endsWith(".json")) continue;
          candidates.push({
            name: entry.replace(/\.json$/, ""),
            subpath: `layouts/${entry}`,
            absPath: joinPath(layoutsDir, entry),
          });
        }
      }
    }

    return { cloneDir, commitSha, branch, viaApi, candidates };
  } catch (err) {
    await removeDirRecursive(cloneDir).catch(() => {});
    throw err;
  }
}

/**
 * Build the GitHub repository-search query for community discovery.
 * Free text only matches repo name/description/README — never the owner —
 * so owner shorthand is rewritten to a qualifier: `@owner` → `user:owner`
 * (the API resolves it for orgs too) and `owner/repo` → `repo:owner/repo`.
 * Explicit qualifiers (`user:`, `org:`, `stars:`, …) pass through untouched.
 */
export function buildDiscoverQuery(query = "", kind = "mod") {
  const topic = kind === "layout" ? "herdr-layout" : "herdr-mod";
  const raw = String(query ?? "").trim();
  if (!raw) return `topic:${topic}`;
  const translated = raw.split(/\s+/).map((token) => {
    const atOwner = /^@([A-Za-z0-9_.-]+)$/.exec(token);
    if (atOwner) return `user:${atOwner[1]}`;
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(token)) return `repo:${token}`;
    return token;
  });
  return `topic:${topic} ${translated.join(" ")}`;
}

export async function discoverCommunityMods(
  query = "",
  kind = "mod",
  { page = 1, perPage = 20 } = {},
) {
  const q = buildDiscoverQuery(query, kind);
  // GitHub search pages 1-based, caps per_page at 100, and only indexes the
  // first 1000 matches; later pages come back empty.
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&per_page=${perPage}&page=${page}`;
  const res = await fetch(url, { headers: await ghHeaders() });
  if (!res.ok) {
    throw new Error(`GitHub search failed (${res.status})`);
  }
  const data = await res.json();
  const items = Array.isArray(data?.items) ? data.items : [];
  return {
    repos: items.map((item) => ({
      fullName: item.full_name,
      owner: item.owner?.login ?? item.full_name?.split("/")[0] ?? "",
      repo: item.name,
      description: item.description ?? "",
      stars: Number(item.stargazers_count ?? 0),
      updatedAt: item.updated_at ?? null,
      htmlUrl: item.html_url,
      defaultBranch: item.default_branch ?? "main",
    })),
    totalCount: Number(data?.total_count ?? 0),
    page,
    perPage,
  };
}
