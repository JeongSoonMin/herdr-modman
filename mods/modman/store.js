import * as fs from "fs/promises";
import { createHash } from "crypto";
import { appHome, exec, window, writeTextFile } from "herdr";

export const IGNORED_NAMES = new Set([
  ".git",
  ".modman.json",
  ".modman-snapshot.json",
  "node_modules",
  "jsconfig.json",
  "gpui-kit.d.ts",
  "herdr.d.ts",
  ".DS_Store",
]);

export function normalizePath(p) {
  return String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function joinPath(...parts) {
  return parts
    .filter((p) => p !== undefined && p !== null && p !== "")
    .map((p, idx) => {
      const s = String(p).replace(/\\/g, "/");
      return idx === 0 ? s.replace(/\/+$/, "") : s.replace(/^\/+|\/+$/g, "");
    })
    .filter((p) => p !== "")
    .join("/");
}

export function parentDir(p) {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf("/");
  return idx > 0 ? norm.slice(0, idx) : "/";
}

export function dataRoot() {
  return joinPath(appHome(), "data", "modman");
}

export function statePath() {
  return joinPath(dataRoot(), "state.json");
}

export function disabledRoot() {
  return joinPath(dataRoot(), "disabled");
}

export function backupsRoot() {
  return joinPath(dataRoot(), "backups");
}

export function tmpRoot() {
  return joinPath(dataRoot(), "tmp");
}

export function layoutSourcesRoot() {
  return joinPath(dataRoot(), "layout-sources");
}

export async function isSymlinkPath(targetPath) {
  if (!targetPath || window()?.platform === "windows") return false;
  try {
    const r = await exec("test", ["-L", targetPath]);
    return r.code === 0;
  } catch {
    return false;
  }
}

export async function readSymlinkTarget(targetPath) {
  if (!targetPath || window()?.platform === "windows") return null;
  try {
    const r = await exec("readlink", [targetPath]);
    return r.code === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

export async function listFilesRecursive(dir, relPrefix = "", { skipIgnored = true } = {}) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (skipIgnored && IGNORED_NAMES.has(entry.name)) continue;
    const abs = joinPath(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await listFilesRecursive(abs, rel, { skipIgnored });
      files.push(...nested);
    } else {
      files.push(rel);
    }
  }
  files.sort();
  return files;
}

export async function copyDirRecursive(src, dest, { skipIgnored = true } = {}) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    if (skipIgnored && IGNORED_NAMES.has(entry.name)) continue;
    const srcPath = joinPath(src, entry.name);
    const destPath = joinPath(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath, { skipIgnored });
    } else {
      const bytes = await fs.readFile(srcPath);
      await fs.writeFile(destPath, bytes);
    }
  }
}

// Windows holds file/directory handles (Herdr's watcher, hot reload, antivirus) far
// longer than macOS does: a Disable/Delete racing such a handle fails with EPERM/EBUSY.
// Only these transient classes are retried; real errors (ENOENT, permission denials
// that are not lock-related) propagate immediately as before.
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "ESTALE"]);

export function isTransientFsError(err) {
  if (TRANSIENT_FS_CODES.has(String(err?.code ?? ""))) return true;
  // Some runtime fs errors carry no .code — recognize the lock wording instead.
  return /locked|being used by another process|\bin use\b/i.test(String(err?.message ?? err ?? ""));
}

// Backoff via setTimeout when the host provides one (tests/Node do); runtimes without
// timers retry immediately — even a burst still absorbs short-lived handles.
async function fsBackoff(ms) {
  if (typeof globalThis.setTimeout !== "function") return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Runs `op` until it succeeds or fails with a non-transient error; rethrows the last transient error otherwise. */
export async function withTransientRetry(op, { attempts = 4, baseDelayMs = 150 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await op();
    } catch (err) {
      if (!isTransientFsError(err)) throw err;
      lastErr = err;
      if (attempt < attempts - 1) await fsBackoff(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastErr;
}

function assertSafeAppSubpath(dir) {
  const normApp = normalizePath(appHome());
  const normDir = normalizePath(dir);
  if (!normDir || normDir === "/" || !normApp) {
    throw new Error(`Refusing unsafe path removal: ${dir}`);
  }
  if (!normDir.startsWith(`${normApp}/`) || normDir === normApp) {
    throw new Error(`Refusing to remove path outside appHome: ${dir}`);
  }
}

export async function removeDirRecursive(dir) {
  assertSafeAppSubpath(dir);
  const exists = await fs.exists(dir).catch(() => false);
  const linked = await isSymlinkPath(dir);
  if (!exists && !linked) return;

  if (linked) {
    try {
      await withTransientRetry(() => fs.unlink(dir));
    } catch {
      await exec("rm", [dir]);
    }
    return;
  }

  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const child = joinPath(dir, entry.name);
    if (await isSymlinkPath(child)) {
      try {
        await withTransientRetry(() => fs.unlink(child));
      } catch {
        await exec("rm", [child]);
      }
    } else if (entry.isDirectory()) {
      await removeDirRecursive(child);
    } else {
      await withTransientRetry(() => fs.unlink(child));
    }
  }
  await withTransientRetry(() => fs.rmdir(dir));
}

export async function hashDirectory(dir) {
  const relFiles = await listFilesRecursive(dir, "", { skipIgnored: true });
  const files = {};
  for (const rel of relFiles) {
    const buf = await fs.readFile(joinPath(dir, rel));
    files[rel] = createHash("sha256").update(buf).digest("hex");
  }
  const treeInput = relFiles.map((rel) => `${rel}:${files[rel]}`).join("\n");
  const treeHash = createHash("sha256").update(treeInput).digest("hex");
  return {
    files,
    treeHash,
    fileCount: relFiles.length,
  };
}

export function diffHashes(baselineFiles, currentFiles) {
  const base = baselineFiles ?? {};
  const curr = currentFiles ?? {};
  const modified = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(curr)]);
  for (const k of keys) {
    if (base[k] !== curr[k]) modified.push(k);
  }
  modified.sort();
  return modified;
}

export function defaultSettings() {
  return {
    autoCheck: true,
    lastAutoCheckAt: null,
    // Set once Modman has tried to register its own global shortcut. The cut-off
    // keeps a binding the user removed on purpose from being re-added on open.
    selfKeybindAt: null,
    // Handover slot for an Update All that ended in a Modman self-update: the
    // old build's task dies at the hot reload, so it leaves its summary here and
    // the NEW build's init picks it up (and clears it) instead of the summary
    // being lost mid-reload. { level, text } or null.
    pendingUpdateSummary: null,
  };
}

export function defaultState() {
  return {
    version: 1,
    mods: {},
    layouts: {},
    disabled: {},
    // Block ids removed from a layout by modman, keyed layout → mod. Re-enabling
    // reuses the remembered id so the layout's panel buttons / palette /
    // keybindings keep finding the block (foreign templates carry duplicates).
    removals: {},
    settings: defaultSettings(),
  };
}

// Atomic JSON file replacement within herdr's fs/promises surface (no rename API):
// write a temp file next to the target, then move it into place with `mv`.
// Readers never observe a half-written file; on failure we fall back to a direct write.
/**
 * @param {string} filePath
 * @param {string} content
 */
export async function writeFileAtomic(filePath, content) {
  const dir = parentDir(filePath);
  await fs.mkdir(dir, { recursive: true });
  if (window()?.platform === "windows") {
    // No POSIX mv on Windows shells; keep the previous direct-write behavior there.
    await fs.writeFile(filePath, content);
    return;
  }
  const tmpPath = joinPath(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(tmpPath, content);
  try {
    const r = await exec("mv", [tmpPath, filePath], { timeout: 10_000 });
    if (r.code !== 0) throw new Error(r.stderr || `mv failed with code ${r.code}`);
  } catch {
    // mv unavailable or failed — fall back to a direct write so data is never lost.
    await fs.writeFile(filePath, content);
    await fs.unlink(tmpPath).catch(() => {});
  }
}

// Raw-snapshot key loadState attaches to the state object (non-enumerable, so it
// never reaches JSON payloads or spreads). saveState commits with it as the CAS
// expected value: a state.json changed on disk since the load rejects instead of
// being silently clobbered by this copy's older in-memory state.
const RAW_KEY = "__modmanRaw";

export async function loadState() {
  const path = statePath();
  if (!(await fs.exists(path).catch(() => false))) return defaultState();
  let text;
  try {
    text = await fs.readFile(path, "utf8");
  } catch {
    return defaultState();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Corrupt state file: quarantine it instead of silently discarding, so the
    // evidence stays on disk and a human can recover tracking data from it.
    // Pure fs operations only — the old exec("mv") failed silently wherever no
    // POSIX shell exists (Windows), leaving the corrupt file to be overwritten.
    const corruptPath = `${path}.corrupt-${Date.now()}`;
    try {
      await fs.writeFile(corruptPath, text);
      await fs.unlink(path);
    } catch {
      // Could not move it aside — leave state.json untouched for a human and
      // still render Modman with the default state.
    }
    return defaultState();
  }
  const rawSettings = parsed?.settings && typeof parsed.settings === "object" ? parsed.settings : {};
  const state = {
    version: 1,
    mods: parsed?.mods && typeof parsed.mods === "object" ? parsed.mods : {},
    layouts: parsed?.layouts && typeof parsed.layouts === "object" ? parsed.layouts : {},
    disabled: parsed?.disabled && typeof parsed.disabled === "object" ? parsed.disabled : {},
    removals: parsed?.removals && typeof parsed.removals === "object" ? parsed.removals : {},
    settings: {
      ...defaultSettings(),
      autoCheck: rawSettings.autoCheck !== false,
      lastAutoCheckAt: typeof rawSettings.lastAutoCheckAt === "number" ? rawSettings.lastAutoCheckAt : null,
      selfKeybindAt: typeof rawSettings.selfKeybindAt === "number" ? rawSettings.selfKeybindAt : null,
      pendingUpdateSummary:
        rawSettings.pendingUpdateSummary && typeof rawSettings.pendingUpdateSummary === "object" &&
        typeof rawSettings.pendingUpdateSummary.text === "string" && rawSettings.pendingUpdateSummary.text
          ? {
              level: rawSettings.pendingUpdateSummary.level === "warning" || rawSettings.pendingUpdateSummary.level === "error"
                ? rawSettings.pendingUpdateSummary.level
                : "success",
              text: rawSettings.pendingUpdateSummary.text,
            }
          : null,
    },
  };
  try { Object.defineProperty(state, RAW_KEY, { value: text, enumerable: false, writable: true, configurable: true }); } catch { }
  return state;
}

let stateSaveTail = Promise.resolve();

export async function saveState(state) {
  // Serialized saves: several workers can mutate the same state object
  // (checkUpdatesForMods + checkUpdatesForLayouts in Check All). Each queued
  // save reads the committed RAW snapshot right before writing, so chained
  // saves of the same state see the previous writer's text and the CAS passes
  // instead of failing on a stale baseline.
  const task = stateSaveTail.then(async () => {
    const payload = {
      version: 1,
      mods: state?.mods ?? {},
      layouts: state?.layouts && typeof state.layouts === "object" ? state.layouts : {},
      disabled: state?.disabled ?? {},
      removals: state?.removals && typeof state.removals === "object" ? state.removals : {},
      settings: {
        ...defaultSettings(),
        ...(state?.settings ?? {}),
      },
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    // CAS against the raw snapshot this state was loaded with (null: the file
    // must still be absent). A conflict means another writer committed in
    // between — fail loudly instead of dropping their tracking changes.
    const expected = state?.[RAW_KEY] ?? null;
    await fs.mkdir(dataRoot(), { recursive: true });
    try {
      await writeTextFile(statePath(), text, expected);
    } catch (err) {
      throw new Error(`state.json changed on disk since Modman loaded it (${String(err?.message ?? err)}). This save was skipped to avoid clobbering the other change — reload and retry.`);
    }
    // Remember the new snapshot (non-enumerable) so the next save CASes
    // against it.
    try { Object.defineProperty(state, RAW_KEY, { value: text, enumerable: false, writable: true, configurable: true }); } catch { }
  });
  stateSaveTail = task.then(() => {}, () => {});
  return task;
}

export async function cleanupTmpDir() {
  const dir = tmpRoot();
  try {
    if (!(await fs.exists(dir))) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      await removeDirRecursive(joinPath(dir, entry.name)).catch(() => {});
    }
  } catch {
    // Ignore cleanup failures if tmp directory is absent or locked.
  }
}

// Copy the ignored housekeeping entries (.modman.json, .git, node_modules,
// jsconfig.json, gpui-kit.d.ts, herdr.d.ts) from `fromDir` into `toDir` for
// names that are not already present. Used before a directory swap so a
// replace never silently drops entries the mod's own tooling left behind.
export async function preserveIgnoredEntries(fromDir, toDir) {
  if (!(await fs.exists(fromDir).catch(() => false))) return;
  let entries;
  try {
    entries = await fs.readdir(fromDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || !IGNORED_NAMES.has(entry.name)) continue;
    const src = joinPath(fromDir, entry.name);
    if (!(await fs.exists(src).catch(() => false))) continue;
    const dest = joinPath(toDir, entry.name);
    if (await fs.exists(dest).catch(() => false)) continue;
    try {
      if (entry.isDirectory()) {
        await copyDirRecursive(src, dest, { skipIgnored: false });
      } else {
        const bytes = await fs.readFile(src);
        await fs.writeFile(dest, bytes);
      }
    } catch {
      // Best effort: a swap must not fail because one leftover entry is unreadable.
    }
  }
}

export async function atomicSwapDir(stageDir, targetDir) {
  assertSafeAppSubpath(stageDir);
  assertSafeAppSubpath(targetDir);
  // The swap replaces targetDir with stageDir; carry over the ignored
  // housekeeping entries from the replaced directory so they survive.
  await preserveIgnoredEntries(targetDir, stageDir);
  // Move the old target aside first, and move it back if the stage move
  // fails — so a failed swap leaves the live directory intact instead of
  // deleting it and then failing (the old rm-then-mv left no target at all
  // when the move failed).
  const backupDir = joinPath(tmpRoot(), `swap-old-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await fs.mkdir(tmpRoot(), { recursive: true }).catch(() => {});
  let r;
  if (window()?.platform === "windows") {
    // `powershell -Command` never populates $args from trailing argv — extra tokens are
    // concatenated into the command text — so all three paths must be embedded in the
    // script itself as single-quoted literals ('' escapes an inner quote). The target
    // is moved to the backup first; if the stage move fails, the backup is moved back.
    // Slashes become backslashes for canonical Win32 paths.
    const psLiteral = (p) => `'${String(p).replace(/\//g, "\\").replace(/'/g, "''")}'`;
    const t = psLiteral(targetDir);
    const s = psLiteral(stageDir);
    const b = psLiteral(backupDir);
    const script = `$ErrorActionPreference = 'Stop'; try { if (Test-Path -LiteralPath ${t}) { Move-Item -LiteralPath ${t} -Destination ${b} }; try { Move-Item -LiteralPath ${s} -Destination ${t} } catch { if (Test-Path -LiteralPath ${b}) { try { Move-Item -LiteralPath ${b} -Destination ${t} } catch { } } throw } }; if (Test-Path -LiteralPath ${b}) { try { Remove-Item -LiteralPath ${b} -Recurse -Force } catch { } } } catch { Write-Error $_; exit 1 }`;
    r = await exec(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        script,
      ],
      { timeout: 15000 }
    );
  } else {
    const shScript = [
      'set -e',
      'target="$1"; stage="$2"; backup="$3"; had=0',
      'if [ -e "$target" ] || [ -L "$target" ]; then',
      '  mv "$target" "$backup" || exit 1',
      '  had=1',
      'fi',
      'mv "$stage" "$target" || { if [ "$had" = 1 ]; then mv "$backup" "$target" || true; fi; exit 1; }',
      'if [ "$had" = 1 ]; then rm -rf "$backup" || true; fi',
    ].join("\n");
    r = await exec("sh", ["-c", shScript, "modman-swap", targetDir, stageDir, backupDir], {
      timeout: 15000,
    });
  }
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || `Swap failed with code ${r.code}`).trim());
  }
}

export async function writeJsonFile(filePath, obj) {
  await writeFileAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

export async function readJsonFile(filePath, fallback = null) {
  let text;
  try {
    // fs/promises has no size cap — herdr's readTextFile stops at 1 MiB and would
    // make an oversized JSON file look absent (read failure confused with "missing").
    text = await fs.readFile(filePath, "utf8");
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Read-modify-write with stale-snapshot protection. Captures the raw file text,
 * runs `mutate(data)` (must be pure — no IO of its own), then commits via herdr's
 * writeTextFile, which rejects when the on-disk content changed since capture and
 * replaces atomically otherwise. On a stale conflict the whole read-mutate-write
 * cycle retries against fresh content; throws after `maxAttempts` so callers can
 * surface a retry error instead of clobbering concurrent edits.
 * Contract: mutate returns { data, changed?, ...extras }; when `changed === false`
 * nothing is written and its result is returned as-is.
 * @param {string} filePath
 * @param {*} fallback
 * @param {(data: *, raw: string | null) => *} mutate
 * @param {number} [maxAttempts]
 */
export async function updateJsonFileCas(filePath, fallback, mutate, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let raw = null;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      raw = null; // absent — CAS expected=null requires it to still be absent at commit
    }
    let data = fallback;
    if (raw !== null) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = fallback; // corrupt file — mutate the fallback shape; committing over raw repairs it
      }
    }
    const result = await mutate(data, raw);
    if (result && result.changed === false) return result;
    const text = `${JSON.stringify(result?.data ?? data, null, 2)}\n`;
    try {
      await fs.mkdir(parentDir(filePath), { recursive: true });
      await writeTextFile(filePath, text, raw);
      return result;
    } catch (err) {
      lastErr = err; // stale snapshot or IO failure — retry against fresh content
    }
  }
  throw new Error(`Gave up after ${maxAttempts} attempts — the file kept changing on disk: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

export async function openFolderInOS(dirPath) {
  const platform = window()?.platform;
  const cmd = platform === "windows" ? "explorer" : platform === "macos" ? "open" : "xdg-open";
  const r = await exec(cmd, [dirPath], { timeout: 10000 });
  if (r.code !== 0 && platform !== "windows") {
    throw new Error((r.stderr || r.stdout || `Failed to open ${dirPath}`).trim());
  }
}
