import * as fs from "fs/promises";
import { exec } from "herdr";
import { joinPath, normalizePath, tmpRoot } from "./store.js";

const VALID_SLUG = /^[A-Za-z0-9_.-]+$/;
const MOD_MARKER_FILES = ["main.js", "mod.json", "link.js"];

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
    throw new Error("Please enter a GitHub repo, GitHub URL, or herdr.dev/mods URL.");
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

  // Shorthand: owner/repo (no protocol, no domain)
  if (!rawInput.includes("://") && !rawInput.startsWith("github.com/") && !rawInput.startsWith("herdr.dev/")) {
    const parts = rawInput.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length === 2) {
      const owner = parts[0];
      const repo = cleanRepoName(parts[1]);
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
    throw new Error(`Invalid source format: "${rawInput}". Use owner/repo, github.com/..., or herdr.dev/mods/...`);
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
    if (segments[0] !== "mods" || segments.length < 3) {
      throw new Error(`Invalid herdr.dev/mods URL: "${rawInput}"`);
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

  throw new Error(`Unsupported host "${host}". Use GitHub or herdr.dev/mods URLs.`);
}

export async function detectGitSource(modDir) {
  try {
    const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: modDir });
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return null;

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

    let source;
    try {
      const parsed = parseSourceInput(remoteUrl);
      source = {
        ...parsed,
        branch: branch || parsed.branch,
        subpath,
      };
    } catch {
      source = {
        repoUrl: remoteUrl,
        webUrl: remoteUrl.replace(/\.git$/i, ""),
        owner: null,
        repo: null,
        branch,
        subpath,
        rawInput: remoteUrl,
      };
    }

    return { source, sha, branch };
  } catch {
    return null;
  }
}

async function fetchIncomingCommits(owner, repo, installedSha, remoteSha) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "herdr-modman",
  };
  try {
    if (installedSha && remoteSha) {
      const compareUrl = `https://api.github.com/repos/${owner}/${repo}/compare/${installedSha}...${remoteSha}`;
      const res = await fetch(compareUrl, { headers });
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
    const res = await fetch(listUrl, { headers });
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
  const ref = source.branch ? `refs/heads/${source.branch}` : "HEAD";
  const r = await exec("git", ["ls-remote", source.repoUrl, ref], { timeout: 15000 });
  if (r.code !== 0) {
    const err = (r.stderr || r.stdout || "git ls-remote failed").trim();
    throw new Error(err);
  }
  const firstLine = r.stdout.trim().split(/\r?\n/)[0] ?? "";
  const shaMatch = /^([0-9a-f]{40})\b/i.exec(firstLine);
  if (!shaMatch) {
    throw new Error(`Could not resolve remote ref "${ref}" for ${source.repoUrl}`);
  }
  const remoteSha = shaMatch[1].toLowerCase();
  const hasUpdate = Boolean(remoteSha && installedSha && remoteSha !== installedSha.toLowerCase());
  const commits = hasUpdate && source.owner && source.repo
    ? await fetchIncomingCommits(source.owner, source.repo, installedSha, remoteSha)
    : [];
  return { remoteSha, hasUpdate, commits };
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

  const args = ["clone", "--depth", "1"];
  if (source.branch) args.push("--branch", source.branch);
  args.push(source.repoUrl, cloneDir);

  const cloneRes = await exec("git", args, { timeout: 60000 });
  if (cloneRes.code !== 0) {
    throw new Error((cloneRes.stderr || cloneRes.stdout || "git clone failed").trim());
  }

  const [shaRes, branchRes] = await Promise.all([
    exec("git", ["rev-parse", "HEAD"], { cwd: cloneDir }),
    exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: cloneDir }),
  ]);
  const commitSha = shaRes.code === 0 ? shaRes.stdout.trim().toLowerCase() : null;
  const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : null;
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : source.branch;

  const candidates = [];
  if (source.subpath) {
    const absPath = joinPath(cloneDir, source.subpath);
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
    candidates,
    hasKeysJson,
    keysJsonPath: hasKeysJson ? rootKeys : null,
    hasRecipe,
  };
}

export async function discoverCommunityMods(query = "") {
  const q = query.trim() ? `topic:herdr-mod ${query.trim()}` : "topic:herdr-mod";
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&per_page=20`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "herdr-modman",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub search failed (${res.status})`);
  }
  const data = await res.json();
  const items = Array.isArray(data?.items) ? data.items : [];
  return items.map((item) => ({
    fullName: item.full_name,
    owner: item.owner?.login ?? item.full_name?.split("/")[0] ?? "",
    repo: item.name,
    description: item.description ?? "",
    stars: Number(item.stargazers_count ?? 0),
    updatedAt: item.updated_at ?? null,
    htmlUrl: item.html_url,
    defaultBranch: item.default_branch ?? "main",
  }));
}
