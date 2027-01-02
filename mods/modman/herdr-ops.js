import * as fs from "fs/promises";
import { appHome, exec, home, notify, readTextFile, run, shared } from "herdr";
import {
  atomicSwapDir,
  backupsRoot,
  cleanupTmpDir,
  copyDirRecursive,
  dataRoot,
  defaultSettings,
  diffHashes,
  disabledRoot,
  hashDirectory,
  isSymlinkPath,
  joinPath,
  layoutSourcesRoot,
  loadState,
  normalizePath,
  openFolderInOS,
  readJsonFile,
  readSymlinkTarget,
  removeDirRecursive,
  saveState,
  tmpRoot,
  updateJsonFileCas,
  writeFileAtomic,
  writeJsonFile,
} from "./store.js";
export { cleanupTmpDir, openFolderInOS };
import {
  assertSafeSubpath,
  checkRemoteUpdate,
  cloneAndInspectRepo,
  downloadRepoViaGitHubApi,
  detectGitSource,
  fetchRepoFileBuffer,
  fetchRepoFileContent,
  fetchRepoFileRaw,
  fetchSubpathLatestSha,
  inspectLayoutRepo,
  isGitAvailable,
  parseSourceInput,
  resolveSourceInput,
} from "./sources.js";

export const SELF_MOD_NAME = "modman";
export const AGENT_SYNC_START = "<!-- modman:start -->";
export const AGENT_SYNC_END = "<!-- modman:end -->";
export const AGENT_SYNC_BLOCK = `${AGENT_SYNC_START}
## Modman Tracking (auto-managed)

When installing or updating a third-party mod from GitHub or \`herdr.dev/mods\` into \`mods/<name>/\`, also write \`mods/<name>/.modman.json\` so Modman automatically tracks it for updates:

\`\`\`json
{
  "repo": "<owner>/<repo>",
  "branch": "<branch-name-or-null>",
  "subpath": "<subpath-inside-repo-or-null>",
  "sha": "<40-char-commit-sha-if-known>"
}
\`\`\`

When installing or updating a Herdr layout from GitHub into \`layouts/<name>.json\`, also write \`data/modman/layout-sources/<name>.json\` so Modman automatically tracks it for updates:

\`\`\`json
{
  "repo": "<owner>/<repo>",
  "branch": "<branch-name-or-null>",
  "subpath": "<repo-relative-path-to-the-layout-json>",
  "sha": "<40-char-commit-sha-if-known>"
}
\`\`\`
${AGENT_SYNC_END}`;

export function hasAgentSyncBlock(text) {
  if (typeof text !== "string" || !text) return false;
  return text.includes(AGENT_SYNC_START) && text.includes(AGENT_SYNC_END);
}

export function upsertAgentSyncBlock(existingText) {
  const raw = typeof existingText === "string" ? existingText : "";
  const startIdx = raw.indexOf(AGENT_SYNC_START);
  const endIdx = raw.indexOf(AGENT_SYNC_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = raw.slice(0, startIdx).replace(/\s+$/, "");
    const after = raw.slice(endIdx + AGENT_SYNC_END.length).replace(/^\s+/, "");
    const parts = [before, AGENT_SYNC_BLOCK, after].filter(Boolean);
    return `${parts.join("\n\n")}\n`;
  }
  const trimmed = raw.replace(/\s+$/, "");
  if (!trimmed) return `${AGENT_SYNC_BLOCK}\n`;
  return `${trimmed}\n\n${AGENT_SYNC_BLOCK}\n`;
}

export function removeAgentSyncBlock(existingText) {
  if (typeof existingText !== "string" || !existingText) return null;
  const startIdx = existingText.indexOf(AGENT_SYNC_START);
  const endIdx = existingText.indexOf(AGENT_SYNC_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    const trimmed = existingText.trim();
    return trimmed ? `${trimmed}\n` : null;
  }
  const before = existingText.slice(0, startIdx).replace(/\s+$/, "");
  const after = existingText.slice(endIdx + AGENT_SYNC_END.length).replace(/^\s+/, "");
  const combined = [before, after].filter(Boolean).join("\n\n").trim();
  return combined ? `${combined}\n` : null;
}

export function parseModmanMarker(obj) {
  if (!obj || typeof obj !== "object") return null;
  const rawRepo = obj.repo ?? obj.url ?? obj.repoUrl;
  if (typeof rawRepo !== "string" || !rawRepo.trim()) return null;
  try {
    const parsed = parseSourceInput(rawRepo.trim());
    const branch = typeof obj.branch === "string" && obj.branch.trim() ? obj.branch.trim() : parsed.branch;
    // The marker is written from an untrusted repository/agent: validate its
    // subpath with the same rules as a source URL (no "..", backslashes, or
    // absolute paths) before it is ever joined onto a clone directory.
    const rawSubpath = typeof obj.subpath === "string" && obj.subpath.trim()
      ? obj.subpath.trim().replace(/^\/+|\/+$/g, "")
      : null;
    const subpath = rawSubpath ? assertSafeSubpath(rawSubpath, rawSubpath) : parsed.subpath;
    const rawSha = obj.sha ?? obj.commit ?? obj.installedSha;
    const installedSha = typeof rawSha === "string" && /^[0-9a-f]{40}$/i.test(rawSha.trim())
      ? rawSha.trim().toLowerCase()
      : null;
    return {
      source: {
        ...parsed,
        branch: branch || null,
        subpath: subpath || null,
      },
      installedSha,
    };
  } catch {
    return null;
  }
}

// fs.readFile, not herdr's readTextFile: that caps at 1 MiB and returns null on any
// failure, which would make an oversized AGENTS.local.md look absent — and the upsert
// below would then replace the whole file with just the managed block, destroying the
// person's notes. A real read failure throws instead of being mistaken for absence.
async function readAgentSyncFile() {
  const path = joinPath(appHome(), "AGENTS.local.md");
  const exists = await fs.exists(path).catch(() => false);
  if (!exists) return { path, text: null };
  return { path, text: await fs.readFile(path, "utf8") };
}

export async function getAgentSyncStatus() {
  const { text } = await readAgentSyncFile();
  return hasAgentSyncBlock(text);
}

export async function setAgentSync(enabled) {
  const { path, text: current } = await readAgentSyncFile();
  if (enabled) {
    const next = upsertAgentSyncBlock(current);
    await writeFileAtomic(path, next);
    return true;
  }
  const next = removeAgentSyncBlock(current);
  if (next === null) {
    if (await fs.exists(path).catch(() => false)) {
      await fs.unlink(path);
    }
  } else {
    await writeFileAtomic(path, next);
  }
  return false;
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// The layout currently shown in the app, per herdr.d.ts: "Its name is
// shared(\"layout\")". Returns null outside the app context or when unset.
export function currentSharedLayoutName() {
  try {
    const val = shared("layout");
    if (typeof val === "string" && val.trim()) return val.trim();
    if (val && typeof val === "object") {
      const n = val.name ?? val.layout;
      if (typeof n === "string" && n.trim()) return n.trim();
    }
  } catch {
    // shared() is unavailable outside the running app — treat as unknown.
  }
  return null;
}

// Switching the shown layout is an app command (`layout.switch {name}`); mods
// dispatch it with run(), which is fire-and-forget (returns null, Herdr toasts
// on failure). Wrapped here so main.js stays UI-only and the call is testable.
export function switchActiveLayout(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) throw new Error("switchActiveLayout: a layout name is required");
  run("layout.switch", { name: trimmed });
}

function findNodeById(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findNodeById(child, id);
      if (found) return found;
    }
  }
  return null;
}

// Collect every mod reference inside a layout tree: block mods (with their
// block ids), floating blocks, pane/header mods and root fields. Entries with
// id === null cannot be targeted by keybindings but still count as usage.
export function collectLayoutRefs(layoutObj) {
  const entries = []; // { mod, id | null }
  if (!layoutObj || typeof layoutObj !== "object") return entries;

  const pushRoot = (value) => {
    if (typeof value === "string" && value.trim()) entries.push({ mod: value.trim(), id: null });
  };
  pushRoot(layoutObj.terminal_menu);
  pushRoot(layoutObj.toast);
  if (Array.isArray(layoutObj.link_handlers)) {
    for (const handler of layoutObj.link_handlers) pushRoot(handler);
  }

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "block" && typeof node.content?.mod === "string") {
      entries.push({ mod: node.content.mod, id: node.id ?? null });
    }
    const headerMod = node.header?.content?.mod ?? node.content?.pane?.header?.content?.mod;
    if (typeof headerMod === "string" && headerMod.trim()) {
      entries.push({ mod: headerMod.trim(), id: null });
    }
    if (Array.isArray(node.floating)) {
      for (const fl of node.floating) {
        if (typeof fl?.content?.mod === "string") {
          entries.push({ mod: fl.content.mod, id: fl.id ?? null });
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(layoutObj);
  return entries;
}

// Layouts can reference files beyond the layout JSON itself: themes
// (themes/<name>.json via the root "theme" object), background images
// ("background.image" plus wallpaper-option "set" patches) and preview images.
// Installing only the JSON on a fresh machine leaves those references dangling —
// the layout then renders with a default-theme fallback and a magenta
// placeholder backdrop. These helpers collect the references and materialize
// them from the source repository (clone on install, upstream on sync).
export function collectLayoutAssetRefs(layoutObj) {
  const imagePaths = new Set();
  const themeNames = new Set();
  const IMAGE_EXT = /\.(png|jpe?g|svg|webp|gif|avif)$/i;
  const NAME_RE = /^[A-Za-z0-9._-]+$/;

  const addThemeName = (value) => {
    if (typeof value === "string" && NAME_RE.test(value)) themeNames.add(value);
  };

  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const v of node) walk(v);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string") {
        if ((k === "image" || k === "preview") && IMAGE_EXT.test(v) && !v.includes("..")) {
          imagePaths.add(v);
        } else if (k === "theme") {
          addThemeName(v);
        }
      } else if (v && typeof v === "object") {
        if (k === "theme" && !Array.isArray(v)) {
          for (const tv of Object.values(v)) addThemeName(tv);
        }
        walk(v);
      }
    }
  };
  walk(layoutObj);
  return { imagePaths: [...imagePaths], themeNames: [...themeNames] };
}

async function writeAssetToAppHome(destRel, bytes) {
  const dest = joinPath(appHome(), destRel);
  const parent = destRel.includes("/") ? destRel.slice(0, destRel.lastIndexOf("/")) : "";
  if (parent) await fs.mkdir(joinPath(appHome(), parent), { recursive: true });
  await fs.writeFile(dest, bytes);
}

// Copy a layout's referenced theme/background/preview files out of a cloned
// repo into appHome. Repo wins over existing local copies: the repo is the
// install source. Returns { copied, missing } (appHome-/repo-relative paths).
export async function copyLayoutAssetsFromClone(parsedLayout, cloneDir) {
  const { imagePaths, themeNames } = collectLayoutAssetRefs(parsedLayout);
  const copied = [];
  const missing = [];
  const put = async (repoRel, destRel) => {
    try {
      const buf = await fs.readFile(joinPath(cloneDir, repoRel));
      await writeAssetToAppHome(destRel, buf);
      copied.push(destRel);
    } catch {
      missing.push(repoRel);
    }
  };
  for (const rel of imagePaths) await put(rel, rel);
  for (const name of themeNames) await put(`themes/${name}.json`, `themes/${name}.json`);
  return { copied, missing };
}

// Fetch a layout's referenced assets from upstream and overwrite the local
// copies (sync semantics: upstream wins). Best-effort: a failed fetch leaves
// the existing file untouched and is reported in the result.
async function fetchLayoutAssetsFromUpstream(parsedLayout, source) {
  const { imagePaths, themeNames } = collectLayoutAssetRefs(parsedLayout);
  const updated = [];
  const failed = [];
  const get = async (repoRel, destRel) => {
    try {
      const buf = await fetchRepoFileBuffer({ ...source, subpath: repoRel });
      await writeAssetToAppHome(destRel, buf);
      updated.push(destRel);
    } catch {
      failed.push(repoRel);
    }
  };
  for (const rel of imagePaths) await get(rel, rel);
  for (const name of themeNames) await get(`themes/${name}.json`, `themes/${name}.json`);
  return { updated, failed };
}

// Mods the layout references but that are not installed (neither in appHome/mods
// nor shipped). Surfaced in install/sync notifications so a half-installed
// layout is diagnosable instead of silently degraded.
async function missingModRefsForLayout(parsedLayout) {
  const { shippedMods } = await readShippedRegistry();
  const names = [...new Set(collectLayoutRefs(parsedLayout).map((e) => e.mod))];
  const missing = [];
  for (const m of names) {
    if (shippedMods.has(m)) continue;
    const ok = await fs.exists(joinPath(appHome(), "mods", m, "mod.json")).catch(() => false);
    if (!ok) missing.push(m);
  }
  return missing;
}

// Like actionReferencesMod but against a pre-built token set (mod names +
// block ids), used to count keybindings that touch a whole layout.
function actionTouchesTokens(action, tokens) {
  if (typeof action === "string") {
    const m = action.match(/^(?:mod\.open:|layout\.(?:toggle|show|hide):)(.+)$/);
    if (m) return tokens.has(m[1]);
    const dot = action.indexOf(".");
    return dot > 0 && tokens.has(action.slice(0, dot));
  }
  if (action && typeof action === "object") {
    const cmd = String(action.command ?? "");
    const args = action.args ?? {};
    if ((cmd === "layout.toggle" || cmd === "layout.show" || cmd === "layout.hide") && tokens.has(args.id)) return true;
    if (cmd === "mod.open" && typeof args.name === "string" && tokens.has(args.name)) return true;
    const dot = cmd.indexOf(".");
    return dot > 0 && tokens.has(cmd.slice(0, dot));
  }
  return false;
}

export function findModReferencesInLayout(layoutObj, modName) {
  const blockIds = [];
  const rootFields = [];
  let inLinkHandlers = false;
  let hasUnsafePlacement = false;

  if (!layoutObj || typeof layoutObj !== "object") {
    return { blockIds, rootFields, inLinkHandlers, hasUnsafePlacement };
  }

  if (layoutObj.terminal_menu === modName) rootFields.push("terminal_menu");
  if (layoutObj.toast === modName) rootFields.push("toast");
  if (Array.isArray(layoutObj.link_handlers) && layoutObj.link_handlers.includes(modName)) {
    inLinkHandlers = true;
  }

  function visit(node, isRoot) {
    if (!node || typeof node !== "object") return;
    if (node.type === "block" && node.content?.mod === modName) {
      if (node.id) blockIds.push(node.id);
      if (isRoot) hasUnsafePlacement = true;
    }
    if (node.content?.pane?.header?.content?.mod === modName) {
      hasUnsafePlacement = true;
    }
    if (node.header && typeof node.header === "object" && node.header?.content?.mod === modName) {
      hasUnsafePlacement = true;
    }
    if (Array.isArray(node.floating)) {
      for (const fl of node.floating) {
        if (fl?.content?.mod === modName && fl.id) {
          blockIds.push(fl.id);
        }
      }
    }
    if (Array.isArray(node.children)) {
      let matchingChildren = 0;
      for (const child of node.children) {
        if (child?.type === "block" && child.content?.mod === modName) {
          matchingChildren += 1;
        }
        visit(child, false);
      }
      if (matchingChildren > 0 && matchingChildren >= node.children.length) {
        hasUnsafePlacement = true;
      }
    }
  }

  visit(layoutObj, true);
  return {
    blockIds: [...new Set(blockIds)],
    rootFields,
    inLinkHandlers,
    hasUnsafePlacement,
  };
}

export function detachModFromLayout(layoutObj, modName) {
  if (!layoutObj || typeof layoutObj !== "object") {
    return { updatedLayout: layoutObj, removals: [], changed: false, unsafeReason: null };
  }

  const refs = findModReferencesInLayout(layoutObj, modName);
  if (refs.hasUnsafePlacement) {
    let unsafeReason = "Mod is in a required layout container and cannot be detached safely.";
    if (layoutObj.type === "block" && layoutObj.content?.mod === modName) {
      unsafeReason = "Mod is the root block of this layout.";
    } else if (layoutObj.content?.pane?.header?.content?.mod === modName) {
      unsafeReason = "Mod is used as a pane header.";
    }
    return { updatedLayout: layoutObj, removals: [], changed: false, unsafeReason };
  }

  const clone = cloneJson(layoutObj);
  const removals = [];

  for (const field of ["terminal_menu", "toast"]) {
    if (clone[field] === modName) {
      removals.push({ kind: "root_field", field, value: modName });
      delete clone[field];
    }
  }

  if (Array.isArray(clone.link_handlers)) {
    const nextHandlers = [];
    clone.link_handlers.forEach((entry, index) => {
      if (entry === modName) {
        removals.push({ kind: "link_handler", index, value: modName });
      } else {
        nextHandlers.push(entry);
      }
    });
    clone.link_handlers = nextHandlers;
  }

  function stripNode(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.floating)) {
      const nextFloating = [];
      node.floating.forEach((fl, index) => {
        if (fl?.content?.mod === modName) {
          removals.push({
            kind: "floating",
            parentId: node.id ?? null,
            index,
            node: cloneJson(fl),
          });
        } else {
          nextFloating.push(fl);
        }
      });
      node.floating = nextFloating;
    }

    if (Array.isArray(node.children)) {
      const nextChildren = [];
      node.children.forEach((child, index) => {
        if (child?.type === "block" && child.content?.mod === modName) {
          removals.push({
            kind: "block",
            parentId: node.id ?? null,
            index,
            node: cloneJson(child),
          });
        } else {
          stripNode(child);
          nextChildren.push(child);
        }
      });
      if (nextChildren.length !== node.children.length) {
        if (node.type === "stack" && node.active && !nextChildren.some((c) => c.id === node.active)) {
          removals.push({
            kind: "stack_active",
            stackId: node.id ?? null,
            value: node.active,
          });
          node.active = nextChildren[0]?.id ?? null;
        }
        node.children = nextChildren;
      }
    }
  }

  stripNode(clone);

  // Option `set` entries are keyed by node id (e.g. panel_opacity sets
  // `statusbar.background`). Leaving an entry behind for a removed block
  // makes Herdr reject the whole layout on apply ("unknown node"), so prune
  // those too and record them for restore.
  const removedIds = [...new Set(
    removals
      .filter((r) => (r.kind === "block" || r.kind === "floating") && r.node?.id)
      .map((r) => r.node.id),
  )];
  if (removedIds.length > 0 && clone.options && typeof clone.options === "object") {
    for (const [option, optionDef] of Object.entries(clone.options)) {
      const set = optionDef?.set;
      if (!set || typeof set !== "object") continue;
      for (const [choice, choiceSet] of Object.entries(set)) {
        if (!choiceSet || typeof choiceSet !== "object") continue;
        for (const nodeId of removedIds) {
          if (Object.prototype.hasOwnProperty.call(choiceSet, nodeId)) {
            removals.push({
              kind: "option_set_entry",
              option,
              choice,
              nodeId,
              index: Object.keys(choiceSet).indexOf(nodeId),
              value: cloneJson(choiceSet[nodeId]),
            });
            delete choiceSet[nodeId];
          }
        }
      }
    }
  }

  return {
    updatedLayout: clone,
    removals,
    changed: removals.length > 0,
    unsafeReason: null,
  };
}

export function restoreModToLayout(layoutObj, removals) {
  if (!layoutObj || typeof layoutObj !== "object" || !Array.isArray(removals) || removals.length === 0) {
    return { updatedLayout: layoutObj, changed: false };
  }

  const clone = cloneJson(layoutObj);
  let changed = false;

  for (const r of removals) {
    if (r.kind === "root_field") {
      if (clone[r.field] === undefined) {
        clone[r.field] = r.value;
        changed = true;
      }
    } else if (r.kind === "link_handler") {
      if (!Array.isArray(clone.link_handlers)) clone.link_handlers = [];
      if (!clone.link_handlers.includes(r.value)) {
        const idx = Math.min(Math.max(0, r.index ?? clone.link_handlers.length), clone.link_handlers.length);
        clone.link_handlers.splice(idx, 0, r.value);
        changed = true;
      }
    } else if (r.kind === "block") {
      const parent = r.parentId ? findNodeById(clone, r.parentId) : null;
      if (parent && Array.isArray(parent.children)) {
        const alreadyPresent = r.node?.id
          ? parent.children.some((c) => c?.id === r.node.id)
          : parent.children.some((c) => JSON.stringify(c) === JSON.stringify(r.node));
        if (!alreadyPresent) {
          const idx = Math.min(Math.max(0, r.index ?? parent.children.length), parent.children.length);
          parent.children.splice(idx, 0, cloneJson(r.node));
          changed = true;
        }
      }
    } else if (r.kind === "floating") {
      const parent = r.parentId ? findNodeById(clone, r.parentId) : null;
      if (parent) {
        if (!Array.isArray(parent.floating)) parent.floating = [];
        const alreadyPresent = r.node?.id
          ? parent.floating.some((c) => c?.id === r.node.id)
          : parent.floating.some((c) => JSON.stringify(c) === JSON.stringify(r.node));
        if (!alreadyPresent) {
          const idx = Math.min(Math.max(0, r.index ?? parent.floating.length), parent.floating.length);
          parent.floating.splice(idx, 0, cloneJson(r.node));
          changed = true;
        }
      }
    } else if (r.kind === "option_set_entry") {
      const optionDef = clone.options?.[r.option];
      if (optionDef && optionDef.set && typeof optionDef.set === "object") {
        if (!optionDef.set[r.choice] || typeof optionDef.set[r.choice] !== "object") {
          optionDef.set[r.choice] = {};
        }
        const target = optionDef.set[r.choice];
        if (!Object.prototype.hasOwnProperty.call(target, r.nodeId)) {
          const entries = Object.entries(target);
          const idx = Math.min(Math.max(0, r.index ?? entries.length), entries.length);
          entries.splice(idx, 0, [r.nodeId, cloneJson(r.value)]);
          optionDef.set[r.choice] = Object.fromEntries(entries);
          changed = true;
        }
      }
    }
  }

  for (const r of removals) {
    if (r.kind === "stack_active" && r.stackId) {
      const stack = findNodeById(clone, r.stackId);
      if (stack && Array.isArray(stack.children) && stack.children.some((c) => c.id === r.value)) {
        stack.active = r.value;
        changed = true;
      }
    }
  }

  return { updatedLayout: clone, changed };
}

function actionReferencesMod(action, modName, blockIds = []) {
  const blockSet = new Set([modName, ...blockIds]);
  if (typeof action === "string") {
    if (action === `mod.open:${modName}`) return true;
    if (action.startsWith(`${modName}.`)) return true;
    for (const id of blockSet) {
      if (
        action === `layout.toggle:${id}` ||
        action === `layout.show:${id}` ||
        action === `layout.hide:${id}`
      ) {
        return true;
      }
    }
    return false;
  }
  if (action && typeof action === "object") {
    const cmd = String(action.command ?? "");
    const args = action.args ?? {};
    if (cmd === "mod.open" && args.name === modName) return true;
    if (cmd.startsWith(`${modName}.`)) return true;
    if (
      (cmd === "layout.toggle" || cmd === "layout.show" || cmd === "layout.hide") &&
      blockSet.has(args.id)
    ) {
      return true;
    }
  }
  return false;
}

export function extractModKeys(keysObj, modName, blockIds = []) {
  if (!keysObj || typeof keysObj !== "object") {
    return { updatedKeys: keysObj, stashedKeys: {}, changed: false };
  }
  const clone = cloneJson(keysObj);
  const stashedKeys = {};
  let changed = false;

  for (const [section, bindings] of Object.entries(clone)) {
    if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) continue;
    for (const [chord, action] of Object.entries(bindings)) {
      if (actionReferencesMod(action, modName, blockIds)) {
        if (!stashedKeys[section]) stashedKeys[section] = {};
        stashedKeys[section][chord] = cloneJson(action);
        delete bindings[chord];
        changed = true;
      }
    }
    if (section !== "global" && Object.keys(bindings).length === 0) {
      delete clone[section];
    }
  }

  return { updatedKeys: clone, stashedKeys, changed };
}

const FORBIDDEN_KEY_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const KEY_SECTION_PATTERN = /^(?:global|terminal|(?:mod|layout):[A-Za-z0-9._-]+)$/;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// Only string actions or {command, args?} objects are valid key bindings; this
// is also the gate that keeps remote `keys.json` content from polluting
// prototypes when it is merged into the user's keys.
function sanitizeKeyAction(action) {
  if (typeof action === "string") return action;
  if (!isPlainObject(action) || typeof action.command !== "string" || !action.command.trim()) return null;
  if (action.args !== undefined && !isPlainObject(action.args)) return null;
  return cloneJson(action);
}

export function restoreModKeys(keysObj, stashedKeys) {
  const clone = isPlainObject(keysObj) ? cloneJson(keysObj) : {};
  const skippedConflicts = [];
  let changed = false;

  for (const [section, bindings] of Object.entries(isPlainObject(stashedKeys) ? stashedKeys : {})) {
    if (FORBIDDEN_KEY_NAMES.has(section) || !KEY_SECTION_PATTERN.test(section)) continue;
    if (!isPlainObject(bindings)) continue;
    if (!hasOwn(clone, section) || !isPlainObject(clone[section])) {
      clone[section] = {};
    }
    for (const [chord, rawAction] of Object.entries(bindings)) {
      if (FORBIDDEN_KEY_NAMES.has(chord) || !chord) continue;
      const action = sanitizeKeyAction(rawAction);
      if (action === null) continue;
      if (!hasOwn(clone[section], chord)) {
        clone[section][chord] = action;
        changed = true;
      } else {
        skippedConflicts.push({ section, chord, existing: clone[section][chord], incoming: action });
      }
    }
  }

  return { updatedKeys: clone, skippedConflicts, changed };
}

export async function readShippedRegistry() {
  const installed = await readJsonFile(joinPath(appHome(), "installed.json"), {});
  const shippedMods = new Set();
  const shippedLayouts = new Set();
  for (const key of Object.keys(installed ?? {})) {
    if (key.startsWith("layout:")) {
      shippedLayouts.add(key.slice("layout:".length));
    } else {
      shippedMods.add(key);
    }
  }
  return { shippedMods, shippedLayouts };
}

async function listModEntries(baseDir) {
  if (!(await fs.exists(baseDir).catch(() => false))) return [];
  const entries = await fs.readdir(baseDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = joinPath(baseDir, entry.name);
    const linked = await isSymlinkPath(fullPath);
    if (entry.isDirectory() || linked) {
      results.push({
        name: entry.name,
        path: fullPath,
        isSymlink: linked,
        symlinkTarget: linked ? await readSymlinkTarget(fullPath) : null,
      });
    }
  }
  return results;
}

async function readAllLayouts() {
  const layoutsDir = joinPath(appHome(), "layouts");
  if (!(await fs.exists(layoutsDir).catch(() => false))) return [];
  const entries = await fs.readdir(layoutsDir, { withFileTypes: true });
  const list = [];
  for (const entry of entries) {
    if (entry.isDirectory() || !entry.name.endsWith(".json")) continue;
    const name = entry.name.slice(0, -".json".length);
    const filePath = joinPath(layoutsDir, entry.name);
    const data = await readJsonFile(filePath, null);
    if (data) list.push({ name, filePath, data });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

export async function checkModHealth(modPath) {
  const candidates = ["herdr-app", joinPath(home(), ".local/bin/herdr-app")];
  for (const bin of candidates) {
    try {
      const r = await exec(bin, ["check", modPath], { timeout: 15000 });
      const output = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
      return {
        ok: r.code === 0,
        code: r.code,
        output: output || (r.code === 0 ? "Check passed." : `Exited with code ${r.code}`),
        missingCli: false,
      };
    } catch {
      // Try fallback binary location.
    }
  }
  return {
    ok: true,
    code: 0,
    output: "herdr-app CLI not found on PATH; skipped check.",
    missingCli: true,
  };
}

/**
 * User-facing note about a post-action validation result. Empty when the check ran
 * and passed, warning text when it failed, or an explicit skip notice when no
 * `herdr-app` CLI could be found (common on Windows installs) — without that last
 * case updates would look fully validated while nothing actually ran.
 * @param {{ ok?: boolean, missingCli?: boolean, output?: string } | null} [health]
 */
export function healthNote(health) {
  if (!health) return "";
  if (!health.ok) return `Check warning: ${health.output}`;
  if (health.missingCli) return `Validation skipped — ${health.output}`;
  return "";
}

export function compareModsForList(a, b) {
  // Updates surface first, above layout/enabled grouping. Modman itself is a
  // `place: "none"` overlay, so it is almost never inActiveLayout — gating
  // hasUpdate behind that buried self-updates below every layout mod.
  if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
  if (a.needsSync !== b.needsSync) return a.needsSync ? -1 : 1;
  if (a.shipped !== b.shipped) return a.shipped ? 1 : -1;
  if (a.inActiveLayout !== b.inActiveLayout) return a.inActiveLayout ? -1 : 1;
  if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
  return a.name.localeCompare(b.name);
}

export async function scanAllMods(stateInput = null) {
  const state = stateInput ?? (await loadState());
  const { shippedMods, shippedLayouts } = await readShippedRegistry();
  const [enabledEntries, disabledEntries, layouts, keysData] = await Promise.all([
    listModEntries(joinPath(appHome(), "mods")),
    listModEntries(disabledRoot()),
    readAllLayouts(),
    readJsonFile(joinPath(appHome(), "keys.json"), {}),
  ]);

  const combined = [
    ...enabledEntries.map((e) => ({ ...e, enabled: true })),
    ...disabledEntries.map((e) => ({ ...e, enabled: false })),
  ];

  // Deduplicate if somehow present in both (enabled wins)
  const seenNames = new Set();
  const uniqueEntries = [];
  for (const item of combined) {
    if (seenNames.has(item.name)) continue;
    seenNames.add(item.name);
    uniqueEntries.push(item);
  }

  // Current-layout membership is computed once up front so every mod entry can
  // carry an inActiveLayout flag — the UI's Enabled/Disabled status.
  const activeLayoutName = currentSharedLayoutName();

  const mods = [];
  let stateDirty = false;
  for (const entry of uniqueEntries) {
    const shipped = shippedMods.has(entry.name);
    const isSelf = entry.name === SELF_MOD_NAME;
    const modJson = await readJsonFile(joinPath(entry.path, "mod.json"), null);
    const hasMain = await fs.exists(joinPath(entry.path, "main.js")).catch(() => false);
    const hasLink = await fs.exists(joinPath(entry.path, "link.js")).catch(() => false);

    let fileCount = 0;
    let hashed = null;
    let locallyModified = false;
    let modifiedFiles = [];
    let meta = state.mods?.[entry.name] ?? null;
    const disabledInfo = state.disabled?.[entry.name] ?? null;

    let effectiveSymlink = entry.isSymlink;
    let effectiveSymlinkTarget = entry.symlinkTarget;
    if (!entry.enabled && disabledInfo?.isSymlink) {
      effectiveSymlink = true;
      effectiveSymlinkTarget = disabledInfo.symlinkTarget ?? null;
    }

    if (!shipped) {
      try {
        hashed = await hashDirectory(entry.path);
        fileCount = hashed.fileCount;
        if (meta?.hashes?.files && !effectiveSymlink) {
          modifiedFiles = diffHashes(meta.hashes.files, hashed.files);
          locallyModified = modifiedFiles.length > 0;
        }
      } catch {
        fileCount = 0;
      }

      if (!meta?.source && entry.enabled) {
        const markerJson = await readJsonFile(joinPath(entry.path, ".modman.json"), null);
        const adopted = parseModmanMarker(markerJson);
        if (adopted) {
          meta = {
            ...(meta ?? {}),
            source: adopted.source,
            installedSha: adopted.installedSha,
            remoteSha: adopted.installedSha,
            remoteCommits: [],
            lastCheckedAt: null,
            hashes: hashed,
            hasBackup: false,
            backupSha: null,
            backupAt: null,
            lastError: null,
            adoptedFrom: ".modman.json",
          };
          state.mods[entry.name] = meta;
          stateDirty = true;
        }
      }
    }

    const layoutRefs = [];
    const allBlockIds = [];
    for (const lay of layouts) {
      const refs = findModReferencesInLayout(lay.data, entry.name);
      if (refs.blockIds.length > 0 || refs.rootFields.length > 0 || refs.inLinkHandlers || refs.hasUnsafePlacement) {
        layoutRefs.push({
          layout: lay.name,
          shipped: shippedLayouts.has(lay.name),
          ...refs,
        });
        allBlockIds.push(...refs.blockIds);
      }
    }
    const inActiveLayout = Boolean(activeLayoutName) && layoutRefs.some((r) => r.layout === activeLayoutName);

    if (!entry.enabled && disabledInfo?.layoutRemovals) {
      for (const lr of disabledInfo.layoutRemovals) {
        for (const r of lr.removals ?? []) {
          if (r.node?.id) allBlockIds.push(r.node.id);
        }
      }
    }

    const keyRefs = [];
    for (const [section, bindings] of Object.entries(keysData ?? {})) {
      if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) continue;
      for (const [chord, action] of Object.entries(bindings)) {
        if (actionReferencesMod(action, entry.name, allBlockIds)) {
          keyRefs.push({ section, chord, action });
        }
      }
    }

    let detectedGit = null;
    if (!shipped && !meta?.source) {
      detectedGit = await detectGitSource(entry.path);
    }

    // Backup history for the detail view's Backups card; also drives hasBackup.
    const backupList = !shipped ? await listModBackups(entry.name, meta?.backupAt ?? null) : [];
    const hasBackup = backupList.length > 0;
    const needsSync = Boolean(meta?.source && !meta?.installedSha && meta?.remoteSha);
    const hasUpdate = Boolean(
      meta?.source &&
      meta?.installedSha &&
      meta?.remoteSha &&
      meta.installedSha.toLowerCase() !== meta.remoteSha.toLowerCase(),
    );

    mods.push({
      name: entry.name,
      enabled: entry.enabled,
      inActiveLayout,
      shipped,
      isSelf,
      isSymlink: effectiveSymlink,
      symlinkTarget: effectiveSymlinkTarget,
      path: entry.path,
      modJson,
      fileCount,
      hasMain,
      hasLink,
      locallyModified,
      modifiedFiles,
      hasBackup,
      backups: backupList,
      needsSync,
      hasUpdate,
      references: {
        layouts: layoutRefs,
        keys: keyRefs,
      },
      meta,
      disabledInfo,
      detectedGit,
    });
  }

  mods.sort(compareModsForList);

  if (stateDirty) {
    await saveState(state);
  }

  // Enriched layout info for the Layouts tab: which mods each layout uses,
  // which of those would be orphaned if this layout is deleted, and how many
  // keybindings reference this layout's blocks/mods. Also tracks git sources
  // (state.layouts) and adopts install-time sidecar markers.
  const layoutsOut = [];
  if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
  let layoutStateDirty = false;

  // Snapshot lists for the detail view's Backups card, grouped per layout and
  // sorted newest first. One directory read for all layouts; failures here must
  // never break the scan, so a missing/unreadable backup dir just yields [].
  const backupsByLayout = new Map();
  for (const b of await listLayoutBackups(layouts.map((l) => l.name))) {
    if (!backupsByLayout.has(b.layoutName)) backupsByLayout.set(b.layoutName, []);
    backupsByLayout.get(b.layoutName).push(b);
  }

  for (const lay of layouts) {
    const refs = collectLayoutRefs(lay.data);
    const modNames = [...new Set(refs.map((r) => r.mod))];
    const blockIds = [...new Set(refs.filter((r) => r.id).map((r) => r.id))];
    const orphanMods = modNames.filter(
      (mn) => !layouts.some((other) => other.name !== lay.name && collectLayoutRefs(other.data).some((r) => r.mod === mn)),
    );
    const tokens = new Set([...modNames, ...blockIds]);
    let keyCount = 0;
    for (const bindings of Object.values(keysData ?? {})) {
      if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) continue;
      for (const action of Object.values(bindings)) {
        if (actionTouchesTokens(action, tokens)) keyCount += 1;
      }
    }

    let lmeta = state.layouts[lay.name] ?? null;
    if (!shippedLayouts.has(lay.name) && (!lmeta || !lmeta.source)) {
      const markerJson = await readJsonFile(joinPath(layoutSourcesRoot(), `${lay.name}.json`), null);
      const adopted = parseModmanMarker(markerJson);
      if (adopted) {
        lmeta = {
          source: adopted.source,
          installedSha: adopted.installedSha,
          remoteSha: adopted.installedSha,
          remoteCommits: [],
          lastCheckedAt: null,
          lastError: null,
          adoptedFrom: "layout-sources",
        };
        state.layouts[lay.name] = lmeta;
        layoutStateDirty = true;
      }
    }

    layoutsOut.push({
      name: lay.name,
      filePath: lay.filePath,
      shipped: shippedLayouts.has(lay.name),
      isActive: lay.name === activeLayoutName,
      mods: modNames,
      blockIds,
      orphanMods,
      keyCount,
      meta: lmeta && lmeta.source ? lmeta : null,
      // Case-normalized like the mod-level hasUpdate above — sha casing varies by source.
      hasUpdate: Boolean(lmeta?.source && lmeta.installedSha && lmeta.remoteSha && lmeta.remoteSha.toLowerCase() !== lmeta.installedSha.toLowerCase()),
      needsSync: Boolean(lmeta?.source && !lmeta.installedSha),
      backups: backupsByLayout.get(lay.name) ?? [],
    });
  }
  if (layoutStateDirty) await saveState(state);

  return { mods, state, layouts: layoutsOut, activeLayoutName };
}

export function shouldAutoCheck(state, modList, cooldownMs = 3600000, layoutList = null) {
  if (state?.settings?.autoCheck === false) return false;
  const hasTrackedMods = Array.isArray(modList) && modList.some((m) => !m.shipped && m.meta?.source);
  const hasTrackedLayouts = Array.isArray(layoutList) && layoutList.some((l) => !l.shipped && l.meta?.source);
  if (!hasTrackedMods && !hasTrackedLayouts) return false;
  const last = state?.settings?.lastAutoCheckAt;
  if (typeof last !== "number" || !Number.isFinite(last)) return true;
  return Date.now() - last >= cooldownMs;
}

export async function setAutoCheck(enabled, state) {
  state.settings = {
    ...defaultSettings(),
    ...(state.settings ?? {}),
    autoCheck: Boolean(enabled),
  };
  await saveState(state);
  return state.settings;
}

async function resolveEffectiveSha(source, branch, subpath, fallbackSha) {
  if (subpath && source?.owner && source?.repo) {
    const subSha = await fetchSubpathLatestSha({ ...source, branch, subpath });
    if (subSha) return subSha;
  }
  return fallbackSha;
}

export async function linkModSource(name, rawInput, state) {
  const source = await resolveSourceInput(rawInput);
  const modDir = joinPath(appHome(), "mods", name);
  const exists = await fs.exists(modDir).catch(() => false);
  const targetDir = exists ? modDir : joinPath(disabledRoot(), name);
  if (!(await fs.exists(targetDir).catch(() => false))) {
    throw new Error(`Mod "${name}" directory not found.`);
  }

  const [remote, gitInfo, hashed] = await Promise.all([
    checkRemoteUpdate(source, null),
    detectGitSource(targetDir),
    hashDirectory(targetDir),
  ]);

  const installedSha = gitInfo?.sha ?? null;
  const hasUpdate = Boolean(installedSha && remote.remoteSha && installedSha.toLowerCase() !== remote.remoteSha.toLowerCase());
  const commits = hasUpdate ? (await checkRemoteUpdate(source, installedSha)).commits : [];

  state.mods[name] = {
    ...(state.mods[name] ?? {}),
    source,
    installedSha,
    remoteSha: remote.remoteSha,
    remoteCommits: commits,
    lastCheckedAt: Date.now(),
    hashes: hashed,
  };
  await saveState(state);
  return { meta: state.mods[name], needsSync: !installedSha };
}

export async function adoptDetectedGit(name, detectedGit, state) {
  if (!detectedGit?.source) {
    throw new Error(`No Git repository metadata detected for "${name}".`);
  }
  const modDir = joinPath(appHome(), "mods", name);
  const targetDir = (await fs.exists(modDir).catch(() => false)) ? modDir : joinPath(disabledRoot(), name);
  const hashed = await hashDirectory(targetDir);
  const installedSha = detectedGit.sha ?? null;

  let remoteSha = installedSha;
  let commits = [];
  try {
    const remote = await checkRemoteUpdate(detectedGit.source, installedSha);
    remoteSha = remote.remoteSha;
    commits = remote.commits;
  } catch {
    // Allow adopting even if offline; remote check can run later.
  }

  state.mods[name] = {
    ...(state.mods[name] ?? {}),
    source: detectedGit.source,
    installedSha,
    remoteSha,
    remoteCommits: commits,
    lastCheckedAt: Date.now(),
    hashes: hashed,
  };
  await saveState(state);
  return state.mods[name];
}

export async function unlinkModSource(name, state) {
  if (state.mods?.[name]) {
    delete state.mods[name];
    await saveState(state);
  }
}

export async function checkUpdatesForMods(modList, state, onProgress = null) {
  const targets = modList.filter((m) => !m.shipped && m.meta?.source);
  const results = { checked: 0, updatesFound: 0, errors: [] };
  const concurrency = 4;
  let index = 0;

  async function worker() {
    while (index < targets.length) {
      const current = targets[index++];
      if (onProgress) onProgress(current.name, index, targets.length);
      try {
        const res = await checkRemoteUpdate(current.meta.source, current.meta.installedSha);
        state.mods[current.name] = {
          ...state.mods[current.name],
          remoteSha: res.remoteSha,
          remoteCommits: res.commits,
          lastCheckedAt: Date.now(),
          lastError: null,
        };
        results.checked += 1;
        if (res.hasUpdate) results.updatesFound += 1;
      } catch (err) {
        const msg = String(err?.message ?? err);
        state.mods[current.name] = {
          ...state.mods[current.name],
          lastCheckedAt: Date.now(),
          lastError: msg,
        };
        results.errors.push({ name: current.name, error: msg });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  await saveState(state);
  return results;
}

export async function installModFromSource(
  rawInput,
  state,
  { chosenSubpath = null, customName = null, mergeKeys = false } = {},
) {
  const source = await resolveSourceInput(rawInput);
  const inspection = await cloneAndInspectRepo(source, customName);

  try {
    if (inspection.candidates.length === 0) {
      throw new Error("No Herdr mod (main.js, mod.json, or link.js) was found in that repository.");
    }

    let chosen = null;
    if (chosenSubpath !== null && chosenSubpath !== undefined) {
      chosen = inspection.candidates.find((c) => c.subpath === chosenSubpath);
      if (!chosen) {
        throw new Error(`Candidate subpath "${chosenSubpath}" was not found.`);
      }
    } else if (inspection.candidates.length > 1) {
      return {
        needsChoice: true,
        source,
        candidates: inspection.candidates.map((c) => ({ name: c.name, subpath: c.subpath })),
        hasKeysJson: inspection.hasKeysJson,
      };
    } else {
      chosen = inspection.candidates[0];
    }

    const modName = (customName ? customName.trim() : chosen.name).replace(/[^a-zA-Z0-9_-]/g, "-");
    if (!modName || modName === "." || modName === "..") {
      throw new Error(`Invalid mod name "${modName}".`);
    }

    const { shippedMods } = await readShippedRegistry();
    if (shippedMods.has(modName)) {
      throw new Error(`"${modName}" conflicts with a shipped Herdr mod.`);
    }

    const destDir = joinPath(appHome(), "mods", modName);
    const disDir = joinPath(disabledRoot(), modName);
    if ((await fs.exists(destDir).catch(() => false)) || (await isSymlinkPath(destDir))) {
      throw new Error(`Mod "${modName}" is already installed.`);
    }
    if (await fs.exists(disDir).catch(() => false)) {
      throw new Error(`Mod "${modName}" exists in disabled mods. Re-enable or delete it first.`);
    }

    await copyDirRecursive(chosen.absPath, destDir, { skipIgnored: true });
    const health = await checkModHealth(destDir);
    if (!health.ok) {
      await removeDirRecursive(destDir);
      throw new Error(`Mod failed herdr-app check:\n${health.output}`);
    }

    let keyConflicts = [];
    if (mergeKeys && inspection.keysJsonPath) {
      const repoKeys = await readJsonFile(inspection.keysJsonPath, null);
      if (repoKeys && typeof repoKeys === "object") {
        // CAS commit — keys.json is user-editable; a concurrent edit must not be clobbered.
        const currentKeysPath = joinPath(appHome(), "keys.json");
        const merged = await updateJsonFileCas(currentKeysPath, {}, (cur) => {
          const m2 = restoreModKeys(cur, repoKeys);
          return { data: m2.updatedKeys, changed: m2.changed, conflicts: m2.skippedConflicts };
        });
        keyConflicts = merged.conflicts ?? [];
      }
    }

    const branch = inspection.branch || source.branch;
    const subpath = chosen.subpath || null;
    const effectiveSha = await resolveEffectiveSha(source, branch, subpath, inspection.commitSha);
    const hashed = await hashDirectory(destDir);
    state.mods[modName] = {
      source: {
        ...source,
        branch,
        subpath,
      },
      installedSha: effectiveSha,
      remoteSha: effectiveSha,
      remoteCommits: [],
      lastCheckedAt: Date.now(),
      hashes: hashed,
      hasBackup: false,
      backupSha: null,
      backupAt: null,
      hasRecipe: inspection.hasRecipe,
      lastError: null,
    };
    await saveState(state);

    const installNote = healthNote(health);
    notify({
      title: `Installed ${modName}`,
      body: installNote ? `${source.owner}/${source.repo} · ${installNote}` : `${source.owner}/${source.repo}`,
      level: "success",
    });

    return {
      needsChoice: false,
      name: modName,
      health,
      keyConflicts,
      hasRecipe: inspection.hasRecipe,
      viaApi: inspection.viaApi,
    };
  } finally {
    await removeDirRecursive(inspection.cloneDir).catch(() => {});
  }
}

export async function updateMod(name, state, { force = false } = {}) {
  const { shippedMods } = await readShippedRegistry();
  if (shippedMods.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr mod and cannot be modified.`);
  }

  const meta = state.mods?.[name];
  if (!meta?.source) {
    throw new Error(`No source repository linked for "${name}".`);
  }

  const modDir = joinPath(appHome(), "mods", name);
  if (!(await fs.exists(modDir).catch(() => false)) && !(await isSymlinkPath(modDir))) {
    throw new Error(`"${name}" is disabled or missing. Enable it before updating.`);
  }

  if (await isSymlinkPath(modDir)) {
    return {
      ok: false,
      isSymlink: true,
      error: `"${name}" is a symlink. Pull updates directly in its target repository.`,
    };
  }

  const currentHash = await hashDirectory(modDir);
  if (meta.hashes?.files && !force) {
    const modifiedFiles = diffHashes(meta.hashes.files, currentHash.files);
    if (modifiedFiles.length > 0) {
      return {
        ok: false,
        needsForce: true,
        modifiedFiles,
      };
    }
  }

  const inspection = await cloneAndInspectRepo(meta.source, name);
  try {
    if (inspection.candidates.length === 0) {
      throw new Error("No mod files found in upstream repository.");
    }
    const chosen =
      (meta.source.subpath
        ? inspection.candidates.find((c) => c.subpath === meta.source.subpath)
        : null) ??
      inspection.candidates.find((c) => c.name === name) ??
      (inspection.candidates.length === 1 ? inspection.candidates[0] : null);

    if (!chosen) {
      throw new Error(`Could not match "${name}" in upstream repository.`);
    }

    const preHealth = await checkModHealth(chosen.absPath);
    if (!preHealth.ok) {
      return {
        ok: false,
        rolledBack: false,
        error: `Update failed herdr-app check:\n${preHealth.output}`,
      };
    }

    const branch = inspection.branch || meta.source.branch;
    const subpath = chosen.subpath || meta.source.subpath || null;
    const effectiveSha = await resolveEffectiveSha(meta.source, branch, subpath, inspection.commitSha);
    const previousSha = meta.installedSha ?? null;
    const nextHash = await hashDirectory(chosen.absPath);
    const nextMeta = {
      ...meta,
      source: {
        ...meta.source,
        branch,
        subpath,
      },
      installedSha: effectiveSha,
      remoteSha: effectiveSha,
      remoteCommits: [],
      lastCheckedAt: Date.now(),
      hashes: nextHash,
      hasBackup: true,
      backupSha: previousSha,
      backupAt: Date.now(),
      hasRecipe: inspection.hasRecipe,
      lastError: null,
    };

    // Save the version being replaced as a timestamped snapshot (the detail
    // view's Backups card shows this history). Also migrates any flat legacy
    // backup and prunes old snapshots.
    const snapshot = await createModBackup(name, { sha: previousSha, legacyTs: meta.backupAt ?? null });
    if (!snapshot) {
      throw new Error(`Could not back up "${name}" before updating.`);
    }

    if (name === SELF_MOD_NAME) {
      // Stage files outside mods/modman, save state & clean cloneDir BEFORE swapping,
      // because writing into mods/modman triggers Herdr hot-reload and cancels this task.
      const stageDir = joinPath(tmpRoot(), `stage-${Date.now()}`);
      await copyDirRecursive(chosen.absPath, stageDir, { skipIgnored: true });
      await removeDirRecursive(inspection.cloneDir).catch(() => {});

      state.mods[name] = nextMeta;
      await saveState(state);

      const selfNote = healthNote(preHealth);
      notify({
        title: `Updated ${name}`,
        body: [inspection.commitSha ? `Commit ${inspection.commitSha.slice(0, 7)}` : null, selfNote].filter(Boolean).join(" · ") || undefined,
        level: "success",
      });

      try {
        await atomicSwapDir(stageDir, modDir);
      } catch (err) {
        state.mods[name] = meta;
        await saveState(state).catch((e) =>
          notify({ title: "Modman", body: `Failed to persist rollback state for ${name}: ${e?.message ?? e}`, level: "error" })
        );
        await removeDirRecursive(stageDir).catch(() => {});
        throw err;
      }

      return {
        ok: true,
        sha: effectiveSha,
        health: preHealth,
      };
    }

    // Stage the new files OUTSIDE mods/ first, then swap atomically — a failed
    // copy must never leave the live mod half-deleted (the self-mod path above does this).
    const stageDir = joinPath(tmpRoot(), `stage-${Date.now()}`);
    try {
      await copyDirRecursive(chosen.absPath, stageDir, { skipIgnored: true });
      await atomicSwapDir(stageDir, modDir);
    } catch (err) {
      await removeDirRecursive(stageDir).catch(() => {});
      throw err;
    }

    const health = await checkModHealth(modDir);
    if (!health.ok) {
      // Roll back to the snapshot taken just above — silently, because the
      // tracking meta was not saved yet and still describes the pre-update
      // version that these restored files match. Stage the snapshot outside
      // mods/ and swap it in atomically, like every other dir replacement: a
      // remove-then-copy window would leave the mod missing or half-restored
      // if the copy failed.
      let rolledBack = false;
      try {
        const newest = (await listModBackups(name)).find((b) => b.kind === "snapshot");
        if (newest) {
          const rollbackStage = joinPath(tmpRoot(), `rollback-${Date.now()}`);
          try {
            await copyBackupDirToStage(joinPath(backupsRoot(), name, newest.dirName), rollbackStage);
            await atomicSwapDir(rollbackStage, modDir);
            rolledBack = true;
          } catch (stageErr) {
            await removeDirRecursive(rollbackStage).catch(() => { });
            throw stageErr;
          }
        }
      } catch {
        // Keep the broken state and report it — a second failure here must
        // not mask the original health-check error.
      }
      return {
        ok: false,
        rolledBack,
        error: `Update failed herdr-app check${rolledBack ? " and was rolled back" : ""}:\n${health.output}`,
      };
    }

    state.mods[name] = nextMeta;
    await saveState(state);

    const updateNote = healthNote(health);
    notify({
      title: `Updated ${name}`,
      body: [effectiveSha ? `Commit ${effectiveSha.slice(0, 7)}` : null, updateNote].filter(Boolean).join(" · ") || undefined,
      level: "success",
    });

    return {
      ok: true,
      sha: effectiveSha,
      health,
    };
  } finally {
    await removeDirRecursive(inspection.cloneDir).catch(() => {});
  }
}

export async function updateAllMods(modList, state, onProgress = null) {
  // Self is deliberately NOT part of this pass: swapping mods/modman hot-reloads
  // the mod and the running build's task dies at its next cx use, so the caller
  // runs it LAST with its summary handed to the new build (pendingUpdateSummary
  // in state). Needs-sync mods (source linked, baseline not established yet)
  // join too — same semantics as the layout pass, and updateMod only requires a
  // linked source, establishing the baseline as part of the sync.
  const targets = modList
    .filter((m) => m.enabled && !m.shipped && !m.isSelf && !m.isSymlink && (m.hasUpdate || m.needsSync));
  const updated = [];
  const skippedModified = [];
  const failed = [];

  for (let i = 0; i < targets.length; i++) {
    const mod = targets[i];
    if (onProgress) onProgress(mod.name, i + 1, targets.length);
    try {
      const res = await updateMod(mod.name, state, { force: false });
      if (res.ok) {
        updated.push(mod.name);
      } else if (res.needsForce) {
        skippedModified.push({ name: mod.name, files: res.modifiedFiles });
      } else {
        failed.push({ name: mod.name, error: res.error });
      }
    } catch (err) {
      failed.push({ name: mod.name, error: String(err?.message ?? err) });
    }
  }

  if (targets.length > 0) {
    const parts = [`${updated.length} updated`];
    if (skippedModified.length > 0) parts.push(`${skippedModified.length} skipped (modified)`);
    if (failed.length > 0) parts.push(`${failed.length} failed`);
    notify({
      title: "Modman Update All",
      body: parts.join(", "),
      level: failed.length > 0 ? "warning" : "success",
    });
  }

  return { updated, skippedModified, failed };
}

// ── Mod backup snapshots: backups/<modName>/<ts>-<label>/ ──
// Every update stores the version it replaces as a timestamped snapshot dir
// (label = short SHA of that version, or "local" when unknown), mirroring the
// layout snapshot scheme. Retention keeps only the newest MOD_BACKUP_KEEP per
// mod; the detail view's Backups card lists them with restore/delete actions.
// Before this scheme existed, a single flat copy of the previous version sat
// directly under backups/<modName>/ — those are still listed as "legacy"
// entries and migrated into snapshot dirs on the next backup, so both shapes
// stay readable in the meantime.

export const MOD_BACKUP_KEEP = 3;

const MOD_SNAPSHOT_LABEL_RE = /^(?:[0-9a-f]{7}|legacy|local)$/;

/** @param {string} name Mod name. */
function modBackupRoot(name) {
  return joinPath(backupsRoot(), name);
}

/**
 * Parses a snapshot directory name into its parts.
 * @param {string} dirName Example: "1730000000000-abc1234".
 * @returns {{ dirName: string, ts: number, label: string } | null}
 */
export function parseModBackupDir(dirName) {
  const name = String(dirName ?? "");
  const match = name.match(/^(\d+)-(.+)$/);
  if (!match) return null;
  const ts = Number(match[1]);
  const label = match[2];
  if (!Number.isFinite(ts) || !MOD_SNAPSHOT_LABEL_RE.test(label)) return null;
  return { dirName: name, ts, label };
}

// Newest "-legacy" migration dir under a mod's backup root, or null.
/** @param {string} root Backup root directory. */
async function findLegacySnapshotDir(root) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const legacyDirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parsed = parseModBackupDir(entry.name);
    if (parsed && parsed.label === "legacy") legacyDirs.push(parsed);
  }
  if (legacyDirs.length === 0) return null;
  legacyDirs.sort((a, b) => b.ts - a.ts);
  return legacyDirs[0].dirName;
}

// Moves flat (pre-scheme) backup content into one "<ts>-legacy" snapshot dir so
// every backup shares the same shape. Per-entry `mv` (the same primitive
// writeFileAtomic uses) keeps each move atomic; where no POSIX mv exists — e.g.
// Windows shells — entries simply stay flat, and restore copies them into a
// staging dir instead, so nothing is lost either way.
/**
 * @param {string} name Mod name.
 * @param {?number} [legacyTs] Timestamp hint for the migrated dir name.
 */
async function migrateFlatModBackup(name, legacyTs = null) {
  const root = modBackupRoot(name);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null; // No backup dir at all.
  }
  const flatEntries = entries.filter(
    (entry) => !(entry.isDirectory() && parseModBackupDir(entry.name)),
  );
  if (flatEntries.length === 0) return null;

  let ts = Number.isFinite(legacyTs) && legacyTs > 0 ? Math.floor(legacyTs) : Date.now();
  let dirName = `${ts}-legacy`;
  while (await fs.exists(joinPath(root, dirName)).catch(() => false)) {
    ts += 1;
    dirName = `${ts}-legacy`;
  }
  const destDir = joinPath(root, dirName);
  await fs.mkdir(destDir, { recursive: true });

  let moved = 0;
  for (const entry of flatEntries) {
    try {
      const r = await exec("mv", [joinPath(root, entry.name), joinPath(destDir, entry.name)], { timeout: 10_000 });
      if (r.code !== 0) throw new Error(r.stderr || `mv exited with code ${r.code}`);
      moved += 1;
    } catch {
      // Leave this entry flat — it stays listable/deletable, and restore falls
      // back to copying it into a staging dir.
    }
  }
  if (moved === 0) {
    // Nothing could be moved — drop the empty dir so it never shows up as a
    // phantom "-legacy" snapshot; restore materializes the flat content instead.
    await fs.rmdir(destDir).catch(() => {});
    return null;
  }
  return { dirName, ts, moved };
}

/**
 * All backup entries for one mod, newest first: timestamped snapshot dirs plus
 * (until migrated) a single synthetic "legacy" entry covering flat content.
 * @param {string} name Mod name.
 * @param {?number} [fallbackTs] Timestamp hint for the legacy entry (meta.backupAt).
 * @returns {Promise<Array<{ kind: "snapshot" | "legacy", dirName: string | null, ts: number, sha: string | null, label: string }>>}
 */
export async function listModBackups(name, fallbackTs = null) {
  const root = modBackupRoot(name);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return []; // No backup dir yet.
  }
  /** @type {Array<{ kind: "snapshot" | "legacy", dirName: string | null, ts: number, sha: string | null, label: string }>} */
  const out = [];
  let hasFlatContent = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      hasFlatContent = true;
      continue;
    }
    const parsed = parseModBackupDir(entry.name);
    if (!parsed) {
      hasFlatContent = true; // Unexpected dir — treat as legacy content.
      continue;
    }
    let sha = null;
    const marker = await readJsonFile(joinPath(root, entry.name, ".modman-snapshot.json"), null);
    if (marker && typeof marker.sha === "string" && /^[0-9a-f]{40}$/i.test(marker.sha.trim())) {
      sha = marker.sha.trim().toLowerCase();
    }
    out.push({ kind: "snapshot", dirName: entry.name, ts: parsed.ts, sha, label: parsed.label });
  }
  if (hasFlatContent) {
    out.push({
      kind: "legacy",
      dirName: null,
      ts: Number.isFinite(fallbackTs) && fallbackTs > 0 ? Math.floor(fallbackTs) : 0,
      sha: null,
      label: "legacy",
    });
  }
  out.sort((a, b) => b.ts - a.ts || String(a.dirName ?? "").localeCompare(String(b.dirName ?? "")));
  return out;
}

// Removes all but the newest `keep` snapshot dirs of one mod. Flat legacy
// content is never pruned — only explicitly deleted by the user.
export async function pruneModBackups(name, keep = MOD_BACKUP_KEEP) {
  const root = modBackupRoot(name);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  const snapshots = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parsed = parseModBackupDir(entry.name);
    if (parsed) snapshots.push(parsed);
  }
  snapshots.sort((a, b) => b.ts - a.ts || a.dirName.localeCompare(b.dirName));
  let removed = 0;
  for (const stale of snapshots.slice(keep)) {
    await removeDirRecursive(joinPath(root, stale.dirName)).catch(() => {});
    removed += 1;
  }
  return removed;
}

/**
 * Saves the currently installed mod as a new backup snapshot. Called before
 * every update (with the SHA of the version being replaced) — also migrates
 * flat legacy backups and prunes old snapshots. Returns the created entry, or
 * null when there is nothing to back up.
 * @param {string} name Mod name.
 * @param {{ sha?: string | null, legacyTs?: number | null }} [options] Full SHA of the version being backed up + timestamp hint for legacy migration.
 */
export async function createModBackup(name, { sha = null, legacyTs = null } = {}) {
  const srcDir = joinPath(appHome(), "mods", name);
  if (!(await fs.exists(srcDir).catch(() => false))) return null;

  const root = modBackupRoot(name);
  await fs.mkdir(root, { recursive: true });
  try {
    await migrateFlatModBackup(name, legacyTs);
  } catch {
    // Migration is best-effort; flat content stays readable as-is.
  }

  let ts = Date.now();
  const fullSha = typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha.trim()) ? sha.trim().toLowerCase() : null;
  const label = fullSha ? fullSha.slice(0, 7) : "local";
  let dirName = `${ts}-${label}`;
  while (await fs.exists(joinPath(root, dirName)).catch(() => false)) {
    ts += 1;
    dirName = `${ts}-${label}`;
  }

  const destDir = joinPath(root, dirName);
  await copyDirRecursive(srcDir, destDir, { skipIgnored: false });
  // The tracking sidecar is excluded from hashes (IGNORED_NAMES) but must survive in
  // the backup: with a corrupt or quarantined state.json, a restore that brings
  // .modman.json back is what lets Modman re-adopt the mod automatically.
  try {
    const sidecar = await fs.readFile(joinPath(srcDir, ".modman.json"));
    await fs.writeFile(joinPath(destDir, ".modman.json"), sidecar);
  } catch { }
  // Sidecar so restores recover the full SHA (the dir name keeps only 7 chars).
  await writeJsonFile(joinPath(destDir, ".modman-snapshot.json"), { ts, sha: fullSha, label }).catch(() => {});
  await pruneModBackups(name).catch(() => {});
  return { kind: "snapshot", dirName, ts, sha: fullSha, label };
}

// Copy a backup directory into a staging dir for install/restore/rollback.
// The tracking sidecar .modman.json must come along (restores re-adopt the
// mod), but the .modman-snapshot.json metadata is internal to backups and
// must not end up in the live mod directory.
async function copyBackupDirToStage(srcDir, stageDir) {
  await copyDirRecursive(srcDir, stageDir, { skipIgnored: false });
  await fs.unlink(joinPath(stageDir, ".modman-snapshot.json")).catch(() => {});
}

// Resolves the directory whose content must replace the live mod for an entry.
// Returns { dir, temp }: `temp` marks a staging copy the caller must remove.
/**
 * @param {string} name Mod name.
 * @param {{ kind: string, dirName?: string | null, sha?: string | null }} entry Backup entry from listModBackups.
 */
async function resolveBackupSourceDir(name, entry) {
  const root = modBackupRoot(name);
  if (entry.kind === "snapshot") {
    const parsed = parseModBackupDir(entry.dirName);
    if (!parsed || parsed.dirName !== String(entry.dirName ?? "")) {
      throw new Error(`"${entry.dirName}" is not a backup of "${name}".`);
    }
    const dir = joinPath(root, parsed.dirName);
    if (!(await fs.exists(dir).catch(() => false))) {
      throw new Error(`Backup no longer exists: ${parsed.dirName}`);
    }
    return { dir, temp: false };
  }
  // Legacy flat backup: prefer an already-migrated "-legacy" dir; migrate now
  // otherwise, so the restore works from a single directory.
  let legacyDir = await findLegacySnapshotDir(root);
  if (!legacyDir) {
    try {
      await migrateFlatModBackup(name, entry.ts || null);
    } catch { /* handled below */ }
    legacyDir = await findLegacySnapshotDir(root);
  }
  if (legacyDir) return { dir: joinPath(root, legacyDir), temp: false };

  // Migration produced no dir (no POSIX `mv` available): copy the flat entries
  // into a staging dir so restore still works from one place. readFile+writeFile
  // rather than fs.copyFile — the runtime's fs surface has no copy API.
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    throw new Error(`No backup found for "${name}".`);
  }
  const flatEntries = entries.filter((e) => !(e.isDirectory() && parseModBackupDir(e.name)));
  if (flatEntries.length === 0) {
    throw new Error(`No backup found for "${name}".`);
  }
  const stageDir = joinPath(tmpRoot(), `legacy-src-${Date.now()}`);
  await fs.mkdir(stageDir, { recursive: true });
  for (const e of flatEntries) {
    const src = joinPath(root, e.name);
    if (e.isDirectory()) {
      await copyDirRecursive(src, joinPath(stageDir, e.name), { skipIgnored: false });
    } else {
      await fs.writeFile(joinPath(stageDir, e.name), await fs.readFile(src));
    }
  }
  return { dir: stageDir, temp: true };
}

/**
 * @param {{ kind?: string, sha?: string | null } | null} [entry] Backup entry being restored.
 * @param {Record<string, any>} [meta] Current tracking meta for the mod.
 */
function restoredShaFor(entry, meta) {
  if (entry?.kind === "snapshot" && entry.sha) return entry.sha;
  // Legacy entries predate per-snapshot SHA tracking — fall back to the last
  // recorded values.
  return meta?.backupSha ?? meta?.installedSha ?? null;
}

/**
 * Restores a backup entry over the installed mod files and updates the
 * tracking state. For Modman itself, the swap goes through staging + atomic
 * move so hot-reload cannot interrupt mid-write.
 * @param {string} name Mod name.
 * @param {{ kind: string, dirName?: string | null, sha?: string | null }} entry Backup entry from listModBackups.
 * @param {{ mods?: Record<string, any> }} state Modman state (mutated).
 */
export async function restoreModBackup(name, entry, state) {
  const { shippedMods } = await readShippedRegistry();
  if (shippedMods.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr mod.`);
  }
  const modDir = joinPath(appHome(), "mods", name);
  if (await isSymlinkPath(modDir)) {
    throw new Error(`Cannot restore a backup into symlinked mod "${name}".`);
  }
  if (!entry || (entry.kind !== "snapshot" && entry.kind !== "legacy")) {
    throw new Error("Unknown backup entry.");
  }
  const { dir: srcDir, temp } = await resolveBackupSourceDir(name, entry);
  const meta = state?.mods?.[name] ?? {};

  try {
    if (name === SELF_MOD_NAME) {
      // Stage outside mods/modman: writing there triggers hot-reload and cancels this task.
      const health = await checkModHealth(srcDir);
      const hashed = await hashDirectory(srcDir);
      const stageDir = joinPath(tmpRoot(), `stage-rb-${Date.now()}`);
      await copyBackupDirToStage(srcDir, stageDir);

      state.mods[name] = {
        ...meta,
        installedSha: restoredShaFor(entry, meta),
        hashes: hashed,
        lastError: health.ok ? null : health.output,
      };
      await saveState(state);
      const selfRestoreNote = healthNote(health);
      notify({
        title: `Restored ${name}`,
        body: [entry.sha ? `From backup ${entry.sha.slice(0, 7)}` : "From previous-version backup", selfRestoreNote].filter(Boolean).join(" · "),
        level: health.ok ? "info" : "warning",
      });

      try {
        await atomicSwapDir(stageDir, modDir);
      } catch (err) {
        state.mods[name] = meta;
        await saveState(state).catch((e) =>
          notify({ title: "Modman", body: `Failed to persist rollback state for ${name}: ${e?.message ?? e}`, level: "error" })
        );
        await removeDirRecursive(stageDir).catch(() => {});
        throw err;
      }
      return { ok: health.ok, health };
    }

    // Stage outside mods/ and swap atomically — same guarantee as the self-mod path above.
    const stageDir = joinPath(tmpRoot(), `stage-rb-${Date.now()}`);
    try {
      await copyBackupDirToStage(srcDir, stageDir);
      await atomicSwapDir(stageDir, modDir);
    } catch (err) {
      await removeDirRecursive(stageDir).catch(() => {});
      throw err;
    }
    const health = await checkModHealth(modDir);
    const hashed = await hashDirectory(modDir);
    state.mods[name] = {
      ...meta,
      installedSha: restoredShaFor(entry, meta),
      hashes: hashed,
      lastError: health.ok ? null : health.output,
    };
    await saveState(state);
    const restoreNote = healthNote(health);
    notify({
      title: `Restored ${name}`,
      body: [entry.sha ? `From backup ${entry.sha.slice(0, 7)}` : "From previous-version backup", restoreNote].filter(Boolean).join(" · "),
      level: health.ok ? "info" : "warning",
    });
    return { ok: health.ok, health };
  } finally {
    // Staging copies made for unmigratable flat backups are scratch space.
    if (temp) await removeDirRecursive(srcDir).catch(() => {});
  }
}

/**
 * Deletes one backup entry (a snapshot dir, or the flat legacy content).
 * @param {string} name Mod name.
 * @param {{ kind: string, dirName?: string | null }} entry Backup entry from listModBackups.
 */
export async function deleteModBackup(name, entry) {
  if (!entry || (entry.kind !== "snapshot" && entry.kind !== "legacy")) {
    throw new Error("Unknown backup entry.");
  }
  const root = modBackupRoot(name);
  if (entry.kind === "snapshot") {
    const parsed = parseModBackupDir(entry.dirName);
    if (!parsed || parsed.dirName !== String(entry.dirName ?? "")) {
      throw new Error(`"${entry.dirName}" is not a backup of "${name}".`);
    }
    await removeDirRecursive(joinPath(root, parsed.dirName));
    return true;
  }
  // Legacy: delete the migrated dir if present, otherwise the flat entries.
  const legacyDir = await findLegacySnapshotDir(root);
  if (legacyDir) {
    await removeDirRecursive(joinPath(root, legacyDir));
    return true;
  }
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    throw new Error(`No backup found for "${name}".`);
  }
  const flatEntries = entries.filter((e) => !(e.isDirectory() && parseModBackupDir(e.name)));
  if (flatEntries.length === 0) {
    throw new Error(`No backup found for "${name}".`);
  }
  for (const e of flatEntries) {
    const target = joinPath(root, e.name);
    if (e.isDirectory()) await removeDirRecursive(target).catch(() => {});
    else await fs.unlink(target).catch(() => {});
  }
  return true;
}

/**
 * Rolls a mod back to its newest backup entry (context-menu Rollback action).
 * @param {string} name Mod name.
 * @param {{ mods?: Record<string, any> }} state Modman state (mutated).
 */
export async function rollbackMod(name, state) {
  const backups = await listModBackups(name, state?.mods?.[name]?.backupAt ?? null);
  if (backups.length === 0) {
    throw new Error(`No backup found for "${name}"`);
  }
  return restoreModBackup(name, backups[0], state);
}

export async function disableMod(name, state) {
  if (name === SELF_MOD_NAME) {
    throw new Error("Modman cannot disable itself.");
  }
  const { shippedMods, shippedLayouts } = await readShippedRegistry();
  if (shippedMods.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr mod and cannot be disabled.`);
  }

  const modDir = joinPath(appHome(), "mods", name);
  const linked = await isSymlinkPath(modDir);
  const exists = await fs.exists(modDir).catch(() => false);
  if (!exists && !linked) {
    throw new Error(`Mod "${name}" is not currently enabled.`);
  }

  const layouts = await readAllLayouts();
  const layoutEdits = [];
  const allBlockIds = [];

  for (const lay of layouts) {
    if (shippedLayouts.has(lay.name)) continue;
    const detached = detachModFromLayout(lay.data, name);
    if (detached.unsafeReason) {
      throw new Error(`Cannot disable "${name}" (used in layout "${lay.name}"): ${detached.unsafeReason}`);
    }
    if (detached.changed) {
      layoutEdits.push({
        layout: lay.name,
        filePath: lay.filePath,
        updatedLayout: detached.updatedLayout,
        originalLayout: lay.data, // kept for the compensation path below
        removals: detached.removals,
      });
      for (const r of detached.removals) {
        if (r.node?.id) allBlockIds.push(r.node.id);
      }
    }
  }

  // Ordered so every step is recoverable and the irreversible directory surgery runs
  // last: keys stash → layout writes → state record → surgery. A failure anywhere is
  // compensated (best effort) and throws with the mod still enabled, instead of
  // leaving a moved mod, detached layouts and keys with no state record to restore
  // from (enableMod would have nothing to work with).
  const keysPath = joinPath(appHome(), "keys.json");
  let keysRawBefore = null;
  const keyResult = await updateJsonFileCas(keysPath, {}, (cur, raw) => {
    keysRawBefore = raw;
    const ex = extractModKeys(cur, name, allBlockIds);
    return { data: ex.updatedKeys, changed: ex.changed, stashedKeys: ex.stashedKeys };
  });

  const writeLayoutEdits = async () => {
    for (const edit of layoutEdits) await writeJsonFile(edit.filePath, edit.updatedLayout);
  };
  // Undo everything this function may have changed so the mod stays enabled:
  // layouts reattached, keys unstashed, no state record left behind.
  const compensate = async () => {
    for (const edit of layoutEdits) await writeJsonFile(edit.filePath, edit.originalLayout).catch(() => { });
    if (keyResult.changed !== false) {
      try {
        if (keysRawBefore === null) await fs.unlink(keysPath);
        else await fs.writeFile(keysPath, keysRawBefore);
      } catch { }
    }
    delete state.disabled[name];
    await saveState(state).catch(() => { });
  };

  try {
    await writeLayoutEdits();
  } catch (err) {
    await compensate();
    throw new Error(`Could not detach "${name}" from the layouts (${String(err?.message ?? err)}). Nothing was disabled.`);
  }

  // Record the disablement before the surgery: if the move then fails, enableMod can
  // still restore layouts/keys from this record, and the surgery's own compensation
  // (below) puts the mod back.
  const disDir = joinPath(disabledRoot(), name);
  let symlinkTarget = null;
  state.disabled[name] = {
    disabledAt: Date.now(),
    layoutRemovals: layoutEdits.map((e) => ({ layout: e.layout, removals: e.removals })),
    stashedKeys: keyResult.stashedKeys,
    isSymlink: linked,
    symlinkTarget,
  };
  await saveState(state);

  try {
    if (linked) {
      symlinkTarget = await readSymlinkTarget(modDir);
      state.disabled[name].symlinkTarget = symlinkTarget;
      await saveState(state);
      await removeDirRecursive(modDir); // removes the symlink; content stays at the target
      await fs.mkdir(disDir, { recursive: true });
    } else {
      await fs.mkdir(disabledRoot(), { recursive: true });
      await removeDirRecursive(disDir);
      await copyDirRecursive(modDir, disDir, { skipIgnored: false });
      await removeDirRecursive(modDir);
    }
  } catch (err) {
    // Surgery failed (a Windows lock, most likely). Try to put the live mod back from
    // the disabled copy — the copy completed before the removal in the normal path —
    // then undo the layouts, keys and state record.
    try {
      if (!linked && (await fs.exists(disDir).catch(() => false))) {
        await copyDirRecursive(disDir, modDir, { skipIgnored: false });
        await removeDirRecursive(disDir).catch(() => { });
      } else if (linked && symlinkTarget) {
        await exec("ln", ["-s", symlinkTarget, modDir]).catch(() => { });
      }
    } catch { }
    await compensate();
    throw new Error(`Could not move "${name}" out of mods/ (${String(err?.message ?? err)}). It was left enabled.`);
  }

  notify({
    title: `Disabled ${name}`,
    body: layoutEdits.length > 0 ? `Stashed refs from ${layoutEdits.length} layout(s)` : undefined,
    level: "info",
  });
}

export async function enableMod(name, state) {
  const disabledInfo = state.disabled?.[name] ?? {};
  const disDir = joinPath(disabledRoot(), name);
  const destDir = joinPath(appHome(), "mods", name);

  if ((await fs.exists(destDir).catch(() => false)) || (await isSymlinkPath(destDir))) {
    throw new Error(`Mod "${name}" is already enabled.`);
  }

  if (disabledInfo.isSymlink && disabledInfo.symlinkTarget) {
    const r = await exec("ln", ["-s", disabledInfo.symlinkTarget, destDir]);
    if (r.code !== 0) {
      throw new Error(`Failed to restore symlink: ${(r.stderr || r.stdout).trim()}`);
    }
    await removeDirRecursive(disDir).catch(() => {});
  } else {
    if (!(await fs.exists(disDir).catch(() => false))) {
      throw new Error(`Disabled copy for "${name}" not found.`);
    }
    await copyDirRecursive(disDir, destDir, { skipIgnored: false });
    await removeDirRecursive(disDir);
  }

  const { shippedLayouts } = await readShippedRegistry();
  const layouts = await readAllLayouts();
  const layoutMap = new Map(layouts.map((l) => [l.name, l]));

  for (const item of disabledInfo.layoutRemovals ?? []) {
    if (shippedLayouts.has(item.layout)) continue;
    const lay = layoutMap.get(item.layout);
    if (!lay) continue;
    const restored = restoreModToLayout(lay.data, item.removals);
    if (restored.changed) {
      await writeJsonFile(lay.filePath, restored.updatedLayout);
    }
  }

  let keyConflicts = [];
  if (disabledInfo.stashedKeys && Object.keys(disabledInfo.stashedKeys).length > 0) {
    // CAS commit against a fresh read — restoring the mod copy above may have taken a moment.
    const keysPath = joinPath(appHome(), "keys.json");
    const restoredKeys = await updateJsonFileCas(keysPath, {}, (cur) => {
      const rk = restoreModKeys(cur, disabledInfo.stashedKeys);
      return { data: rk.updatedKeys, changed: rk.changed, conflicts: rk.skippedConflicts };
    });
    keyConflicts = restoredKeys.conflicts ?? [];
  }

  const health = await checkModHealth(destDir);
  if (state.disabled?.[name]) {
    delete state.disabled[name];
    await saveState(state);
  }

  const enableParts = [];
  if (keyConflicts.length > 0) enableParts.push(`${keyConflicts.length} key shortcut(s) skipped due to conflict`);
  const enableNote = healthNote(health);
  if (enableNote) enableParts.push(enableNote);
  notify({
    title: `Enabled ${name}`,
    body: enableParts.length > 0 ? enableParts.join(" · ") : undefined,
    level: health.ok ? "success" : "warning",
  });

  return { health, keyConflicts };
}

// --- Current-layout membership (Enable/Disable toggle semantics) ------------
// "Enabled" now means "referenced by the current layout". These helpers add or
// remove a mod's references in the active layout only; files stay installed.

function collectAllBlockIds(node, out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.id === "string" && node.id) out.add(node.id);
  if (Array.isArray(node.floating)) {
    for (const fl of node.floating) if (fl && typeof fl.id === "string" && fl.id) out.add(fl.id);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectAllBlockIds(child, out);
  }
  return out;
}

function sanitizeBlockBase(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
}

function generateUniqueBlockId(layoutObj, modName) {
  const ids = collectAllBlockIds(layoutObj);
  let candidate = `${sanitizeBlockBase(modName)}-block`;
  let n = 1;
  while (ids.has(candidate)) {
    n += 1;
    candidate = `${sanitizeBlockBase(modName)}-block-${n}`;
  }
  return candidate;
}

// Prefer the bare mod name (or a palette-declared id) so layout.toggle /
// keybindings that target "#<mod>" keep working after placement.
function uniqueBlockIdFrom(layoutObj, preferred) {
  const ids = collectAllBlockIds(layoutObj);
  const base = sanitizeBlockBase(preferred);
  if (!ids.has(base)) return base;
  let n = 1;
  while (ids.has(`${base}-${n + 1}`)) n += 1;
  return `${base}-${n + 1}`;
}

// Find how other layouts already host this mod: every block whose content.mod
// matches, together with its parent container id. Root-level blocks are skipped
// on purpose — appending to the layout root is exactly what we want to avoid.
function findModBlockTemplates(layouts, modName, excludeLayoutName, shippedLayouts) {
  const out = [];
  const personal = layouts.filter((l) => l.name !== excludeLayoutName && !shippedLayouts?.has(l.name));
  const shipped = layouts.filter((l) => l.name !== excludeLayoutName && shippedLayouts?.has(l.name));
  for (const lay of [...personal, ...shipped]) {
    const visit = (node) => {
      if (!node || typeof node !== "object" || !Array.isArray(node.children)) return;
      const parentId = typeof node.id === "string" && node.id ? node.id : null;
      for (const child of node.children) {
        if (!child || typeof child !== "object") continue;
        if (parentId && parentId !== "root" && child.type === "block" && child.content?.mod === modName) {
          out.push({ layout: lay.name, parentId, node: child });
        }
        visit(child);
      }
    };
    visit(lay.data);
  }
  return out;
}

// Block id declared by the mod's own palette (layout.toggle/show/hide args.id),
// so a freshly placed block matches what its command-palette entry expects.
async function readPaletteBlockId(modDir) {
  const meta = await readJsonFile(joinPath(modDir, "mod.json"), null);
  const palette = Array.isArray(meta?.palette) ? meta.palette : [];
  for (const entry of palette) {
    if (!entry || typeof entry !== "object") continue;
    const cmd = entry.command;
    if ((cmd === "layout.toggle" || cmd === "layout.show" || cmd === "layout.hide") && typeof entry.args?.id === "string" && entry.args.id.trim()) {
      return entry.args.id.trim();
    }
  }
  return null;
}

// Some layouts style sidebar blocks per-block (e.g. diary: each of spaces /
// agents carries background + border + radius, with the container itself
// bare). A freshly inserted block from another layout then renders box-less.
// Copy that card chrome from a sibling block when the new block has none of
// its own; layouts whose box lives on the container (cozy / starry) have
// chrome-less siblings, so nothing is copied there.
function inheritSiblingChrome(parent, node) {
  if (!Array.isArray(parent?.children) || !node || typeof node !== "object") return node;
  if (node.background !== undefined || node.border !== undefined || node.radius !== undefined) return node;
  const donor = parent.children.find(
    (c) => c && typeof c === "object" && c.type === "block"
      && typeof c.background === "string" && (c.border || c.radius !== undefined),
  );
  if (!donor) return node;
  for (const key of ["background", "border", "radius"]) {
    if (donor[key] !== undefined) node[key] = cloneJson(donor[key]);
  }
  return node;
}

/**
 * @param {object} layoutObj Layout JSON to clone and modify.
 * @param {string} modName Mod whose block should be attached.
 * @param {{ templates?: Array<{ node?: object, parentId?: string }>, paletteId?: string | null }} [options] Placement hints from findModBlockTemplates / readPaletteBlockId.
 */
export function attachModToLayout(layoutObj, modName, options = {}) {
  if (!layoutObj || typeof layoutObj !== "object") {
    return { changed: false, updatedLayout: layoutObj, reason: "invalid-layout" };
  }
  const refs = collectLayoutRefs(layoutObj);
  if (refs.some((r) => r.mod === modName)) {
    return { changed: false, updatedLayout: layoutObj, reason: "already-present" };
  }

  const clone = cloneJson(layoutObj);

  // The block id this layout's own controls expect (panel tabs, palette entries
  // and keybindings select the block by id). Templates copied from another layout
  // often carry a duplicated id ("files-2"); reusing that here leaves those controls
  // pointing at a block that no longer exists, so prefer the remembered id when free.
  const preferred = typeof options.preferredId === "string" && options.preferredId.trim()
    ? options.preferredId.trim()
    : null;

  // 1) Reuse the placement another layout already uses for this mod (e.g. a
  //    sidebar list or the panel stack), keeping block id and sizing intact so
  //    palette toggles and tab-bar buttons keep working after the add.
  const usableTemplates = (options.templates ?? []).filter(
    (tpl) => tpl?.node && typeof tpl.parentId === "string" && tpl.parentId,
  );
  const orderedTemplates = preferred
    ? [...usableTemplates].sort((a, b) => Number(b.node?.id === preferred) - Number(a.node?.id === preferred))
    : usableTemplates;
  // Sidebar containers differ between layouts: cozy/diary nest sidebar blocks
  // under "sidebar-lists", while starry nests them under "sidebar-panel" (inside
  // a padded glass panel). Treat them as interchangeable when a template's own
  // parent is absent, so a mod hosted in one layout can be added to the other.
  const SIDEBAR_CONTAINER_IDS = ["sidebar-lists", "sidebar-panel"];
  for (const tpl of orderedTemplates) {
    const candidateIds = SIDEBAR_CONTAINER_IDS.includes(tpl.parentId)
      ? [tpl.parentId, ...SIDEBAR_CONTAINER_IDS.filter((id) => id !== tpl.parentId)]
      : [tpl.parentId];
    for (const candidateId of candidateIds) {
      const parent = findNodeById(clone, candidateId);
      if (!parent || !Array.isArray(parent.children)) continue;
      const node = cloneJson(tpl.node);
      node.type = "block";
      node.content = { ...(node.content ?? {}), mod: modName };
      const taken = collectAllBlockIds(clone);
      if (preferred && !taken.has(preferred)) {
        node.id = preferred;
      } else {
        const fallback = typeof node.id === "string" && node.id ? node.id : modName;
        if (typeof node.id !== "string" || !node.id || taken.has(node.id)) {
          node.id = uniqueBlockIdFrom(clone, preferred ?? fallback);
        }
      }
      parent.children.push(inheritSiblingChrome(parent, node));
      return { changed: true, updatedLayout: clone, blockId: node.id, parentId: candidateId, placement: "template" };
    }
  }

  // The mod is hosted by other layouts but none of those containers exist in the
  // active layout (e.g. switching to a layout without a sidebar) — refuse with a
  // clear reason instead of dumping the block at the layout root where it cannot
  // be toggled or rendered properly.
  if (usableTemplates.length > 0) {
    const expected = [...new Set(usableTemplates.map((tpl) => tpl.parentId))];
    return { changed: false, updatedLayout: clone, reason: "container-missing", expectedParents: expected };
  }

  // 2) No template anywhere: drop into a known container of the active layout.
  const hint = typeof options.paletteId === "string" && options.paletteId ? options.paletteId : null;
  for (const containerId of ["sidebar-lists", "sidebar-panel", "panel-body"]) {
    const parent = findNodeById(clone, containerId);
    if (!parent || !Array.isArray(parent.children)) continue;
    const taken = collectAllBlockIds(clone);
    const blockId = preferred && !taken.has(preferred)
      ? preferred
      : hint && !taken.has(hint) ? hint : uniqueBlockIdFrom(clone, modName);
    const node = { type: "block", content: { mod: modName }, id: blockId };
    parent.children.push(inheritSiblingChrome(parent, node));
    return { changed: true, updatedLayout: clone, blockId, parentId: containerId, placement: "container" };
  }

  // 3) Last resort: append at the layout root (legacy behavior).
  if (!Array.isArray(clone.children)) {
    return { changed: false, updatedLayout: clone, reason: "no-children" };
  }
  const blockId = generateUniqueBlockId(clone, modName);
  clone.children.push({ type: "block", content: { mod: modName }, id: blockId });
  return { changed: true, updatedLayout: clone, blockId, parentId: null, placement: "root" };
}

async function readActiveEditableLayout(shippedLayouts) {
  const name = currentSharedLayoutName();
  if (!name) throw new Error("No active layout could be determined. Open Herdr and try again.");
  if (shippedLayouts.has(name)) {
    throw new Error(`The current layout "${name}" is a shipped layout — switch to a personal layout first.`);
  }
  const layouts = await readAllLayouts();
  const lay = layouts.find((l) => l.name === name);
  if (!lay) throw new Error(`Active layout "${name}" was not found in the layouts directory.`);
  return { name, filePath: lay.filePath, data: lay.data };
}

export async function addModToCurrentLayout(name, state = null) {
  const { shippedMods, shippedLayouts } = await readShippedRegistry();
  if (shippedMods.has(name)) throw new Error(`"${name}" is a shipped Herdr mod.`);

  const modDir = joinPath(appHome(), "mods", name);
  const exists = await fs.exists(modDir).catch(() => false);
  const linked = await isSymlinkPath(modDir);
  if (!exists && !linked) {
    throw new Error(`Mod "${name}" is not installed. Enable it first to restore its files.`);
  }

  const lay = await readActiveEditableLayout(shippedLayouts);
  // Placement hints: how other layouts already host this mod, plus the block id
  // declared in the mod's own palette — so toggles and keybindings keep working.
  const allLayouts = await readAllLayouts();
  const templates = findModBlockTemplates(allLayouts, name, lay.name, shippedLayouts);
  const paletteId = await readPaletteBlockId(modDir);
  // The id this layout had before the block was removed (recorded by
  // removeModFromCurrentLayout). Preferred over foreign template ids so the
  // layout's panel buttons / palette / keybindings keep finding the block.
  const remembered = state?.removals?.[lay.name]?.[name];
  const res = attachModToLayout(lay.data, name, { templates, paletteId, preferredId: remembered?.id ?? null });
  if (res.reason === "already-present") return { changed: false, layout: lay.name };
  if (res.reason === "container-missing") {
    throw new Error(
      `"${name}" is hosted in ${res.expectedParents.join(" / ")} — layout "${lay.name}" has no such container, so it cannot be enabled here. Switch to a layout that has one first.`,
    );
  }
  if (!res.changed) {
    throw new Error(`Cannot add "${name}" to layout "${lay.name}": the layout has no placeable container.`);
  }
  await writeJsonFile(lay.filePath, res.updatedLayout);
  if (res.changed && remembered && state?.removals?.[lay.name]) {
    delete state.removals[lay.name][name];
    await saveState(state);
  }
  // The live window keeps rendering the layout it loaded; re-switching to
  // the same layout is what re-reads the file and shows the new block.
  switchActiveLayout(lay.name);
  notify({
    title: `Added ${name} to ${lay.name}`,
    body: res.parentId ? `Placed as #${res.blockId} inside ${res.parentId}.` : "New block appended at the root — rearrange it in Herdr if needed.",
    level: "success",
  });
  return { changed: true, layout: lay.name, blockId: res.blockId, parentId: res.parentId };
}

export async function removeModFromCurrentLayout(name, state = null) {
  const { shippedMods, shippedLayouts } = await readShippedRegistry();
  if (shippedMods.has(name)) throw new Error(`"${name}" is a shipped Herdr mod and cannot be removed.`);

  const lay = await readActiveEditableLayout(shippedLayouts);
  const detached = detachModFromLayout(lay.data, name);
  if (detached.unsafeReason) {
    throw new Error(`Cannot remove "${name}" from layout "${lay.name}": ${detached.unsafeReason}`);
  }
  if (!detached.changed) return { changed: false, layout: lay.name };
  await writeJsonFile(lay.filePath, detached.updatedLayout);
  // Remember the block id so re-enabling restores exactly the id this layout's
  // controls expect, instead of whatever id a foreign template carries.
  const block = detached.removals.find((r) => r.kind === "block" && r.node?.content?.mod === name);
  if (block && state) {
    if (!state.removals || typeof state.removals !== "object") state.removals = {};
    if (!state.removals[lay.name] || typeof state.removals[lay.name] !== "object") state.removals[lay.name] = {};
    state.removals[lay.name][name] = { id: block.node?.id ?? null, parentId: block.parentId ?? null };
    await saveState(state);
  }
  // The live window keeps rendering the layout it loaded; re-switching to
  // the same layout is what re-reads the file and hides the removed block.
  switchActiveLayout(lay.name);
  notify({
    title: `Removed ${name} from ${lay.name}`,
    body: "The mod files stay installed — enable it again any time.",
    level: "info",
  });
  return { changed: true, layout: lay.name };
}

export async function deleteMod(name, state, { cleanRefs = true, removeData = true } = {}) {
  const { shippedMods, shippedLayouts } = await readShippedRegistry();
  if (shippedMods.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr mod and cannot be deleted.`);
  }

  const isSelf = name === SELF_MOD_NAME;
  const unsafeLayouts = [];
  if (cleanRefs) {
    const layouts = await readAllLayouts();
    const allBlockIds = [];
    for (const lay of layouts) {
      if (shippedLayouts.has(lay.name)) continue;
      const detached = detachModFromLayout(lay.data, name);
      if (detached.unsafeReason) {
        unsafeLayouts.push(`${lay.name}: ${detached.unsafeReason}`);
        continue;
      }
      if (detached.changed) {
        await writeJsonFile(lay.filePath, detached.updatedLayout);
        for (const r of detached.removals) {
          if (r.node?.id) allBlockIds.push(r.node.id);
        }
      }
    }

    const keysPath = joinPath(appHome(), "keys.json");
    // CAS like every other keys.json path: a concurrent edit must not be silently
    // clobbered by this delete's extraction.
    await updateJsonFileCas(keysPath, {}, (cur) => {
      const ex = extractModKeys(cur, name, allBlockIds);
      return { data: ex.updatedKeys, changed: ex.changed };
    });
  }

  await removeDirRecursive(joinPath(appHome(), "mods", name)).catch(() => {});
  await removeDirRecursive(joinPath(disabledRoot(), name)).catch(() => {});
  await removeDirRecursive(joinPath(backupsRoot(), name)).catch(() => {});

  if (state.mods?.[name]) delete state.mods[name];
  if (state.disabled?.[name]) delete state.disabled[name];

  let preservedDisabledCount = 0;
  if (isSelf) {
    if (cleanRefs) {
      await setAgentSync(false).catch(() => {});
    }
    const disabledEntries = await listModEntries(disabledRoot());
    preservedDisabledCount = disabledEntries.length;
    if (removeData && preservedDisabledCount === 0) {
      await removeDirRecursive(dataRoot()).catch(() => {});
    } else {
      await saveState(state);
    }

    const bodyParts = [];
    if (preservedDisabledCount > 0) {
      bodyParts.push(`Preserved ${preservedDisabledCount} disabled mod(s) in data/modman/disabled`);
    }
    if (unsafeLayouts.length > 0) {
      bodyParts.push(`Check layout(s): ${unsafeLayouts.join("; ")}`);
    }
    notify({
      title: "Uninstalled Modman",
      body: bodyParts.length > 0 ? bodyParts.join(" · ") : undefined,
      level: unsafeLayouts.length > 0 ? "warning" : "info",
    });

    return { unsafeLayouts, isSelf: true, preservedDisabledCount };
  }

  await saveState(state);

  notify({
    title: `Deleted ${name}`,
    body: unsafeLayouts.length > 0 ? `Check layout(s): ${unsafeLayouts.join("; ")}` : undefined,
    level: unsafeLayouts.length > 0 ? "warning" : "info",
  });

  return { unsafeLayouts, isSelf: false, preservedDisabledCount: 0 };
}

// Delete a user layout file. Mods bundled with the layout are handled via
// orphan detection: a mod referenced ONLY by this layout (in no other layout)
// can optionally be removed together with it. Keybindings pointing at this
// layout's blocks are cleaned up; bindings of mods that survive in other
// layouts are preserved. Shipped layouts are protected.
export async function deleteLayout(name, state, { deleteOrphanMods = true, cleanKeys = true } = {}) {
  const { shippedLayouts, shippedMods } = await readShippedRegistry();
  if (shippedLayouts.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr layout and cannot be deleted.`);
  }

  // The layout currently shown in the app must not be deleted from under it.
  const activeName = currentSharedLayoutName();
  if (activeName && activeName === name) {
    throw new Error(`"${name}" is the layout currently shown. Switch to another layout before deleting it.`);
  }

  const layouts = await readAllLayouts();
  const target = layouts.find((l) => l.name === name);
  if (!target) throw new Error(`Layout "${name}" not found.`);

  // Map every mod reference in this layout, and which block ids belong to it.
  const refs = collectLayoutRefs(target.data);
  const modNamesInLayout = [...new Set(refs.map((r) => r.mod))];
  /** @type {Record<string, string[]>} */
  const blockIdsByMod = {};
  for (const r of refs) {
    if (!r.id) continue;
    (blockIdsByMod[r.mod] ??= []).push(r.id);
  }

  // Mods referenced only by this layout become orphans once it is gone.
  /** @type {string[]} */
  const orphans = [];
  /** @type {string[]} */
  const retained = [];
  for (const modName of modNamesInLayout) {
    if (shippedMods.has(modName)) continue; // never touch shipped mods
    const usedElsewhere = layouts.some(
      (l) => l.name !== name && collectLayoutRefs(l.data).some((r) => r.mod === modName),
    );
    if (usedElsewhere) retained.push(modName);
    else orphans.push(modName);
  }

  // Clean keybindings first: orphan mods lose all their bindings; retained
  // mods keep bindings that point at blocks in OTHER layouts (block-scoped
  // extraction with an empty mod name only).
  const keysPath = joinPath(appHome(), "keys.json");
  if (cleanKeys) {
    // Block ids are scoped to a layout: another layout may reuse the same id
    // for a different block. Extracting by id alone would delete that
    // layout's bindings, so only ids this layout alone uses are safe to
    // match by (mod-name matches stay safe for orphans).
    const otherBlockIds = new Set();
    for (const l of layouts) {
      if (l.name === name) continue;
      for (const r of collectLayoutRefs(l.data)) if (r.id) otherBlockIds.add(r.id);
    }
    const uniqueIds = (modName) => (blockIdsByMod[modName] ?? []).filter((id) => !otherBlockIds.has(id));
    // One CAS read-modify-write over the whole extraction loop: a concurrent
    // keys.json edit is re-read and merged instead of being clobbered.
    await updateJsonFileCas(keysPath, {}, (cur) => {
      let data = cur;
      let changed = false;
      for (const modName of retained) {
        const ids = uniqueIds(modName);
        if (!ids.length) continue;
        const res = extractModKeys(data, "", ids);
        if (res.changed) {
          data = res.updatedKeys;
          changed = true;
        }
      }
      for (const modName of orphans) {
        const res = extractModKeys(data, modName, uniqueIds(modName));
        if (res.changed) {
          data = res.updatedKeys;
          changed = true;
        }
      }
      return { data, changed };
    });
  }

  // Remove the layout file itself.
  try {
    await fs.unlink(target.filePath);
  } catch (err) {
    throw new Error(`Could not delete ${target.filePath}: ${err?.message ?? err}`);
  }

  // Snapshots of this layout are useless without it — remove them too.
  try {
    const dir = layoutBackupDir();
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() || !parseLayoutBackupFile(entry.name, [name])) continue;
      await fs.unlink(joinPath(dir, entry.name)).catch(() => {});
    }
  } catch {
    // No backup directory — nothing to clean.
  }

  // Optionally remove orphaned mods (dirs + state), mirroring deleteMod's cleanup.
  const deletedMods = [];
  if (deleteOrphanMods) {
    for (const modName of orphans) {
      await removeDirRecursive(joinPath(appHome(), "mods", modName)).catch(() => {});
      await removeDirRecursive(joinPath(disabledRoot(), modName)).catch(() => {});
      await removeDirRecursive(joinPath(backupsRoot(), modName)).catch(() => {});
      if (state.mods?.[modName]) delete state.mods[modName];
      if (state.disabled?.[modName]) delete state.disabled[modName];
      deletedMods.push(modName);
    }
  }
  // Drop git tracking metadata for the deleted layout (state entry + sidecar marker).
  if (state.layouts?.[name]) delete state.layouts[name];
  await fs.unlink(joinPath(layoutSourcesRoot(), `${name}.json`)).catch(() => {});

  await saveState(state);

  const bodyParts = [];
  if (deletedMods.length > 0) bodyParts.push(`Also removed mod(s): ${deletedMods.join(", ")}`);
  else if (!deleteOrphanMods && orphans.length > 0) bodyParts.push(`${orphans.length} bundled mod(s) left in place`);
  notify({
    title: `Deleted layout ${name}`,
    body: bodyParts.length > 0 ? bodyParts.join(" · ") : undefined,
    level: "info",
  });

  return { deletedMods, keptMods: deleteOrphanMods ? [] : orphans };
}

// ── Layout git source tracking (mirrors the mod link/adopt/update flow) ──

export async function linkLayoutSource(name, rawInput, state) {
  const { shippedLayouts } = await readShippedRegistry();
  if (shippedLayouts.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr layout and cannot be linked.`);
  }
  let source = await resolveSourceInput(rawInput);
  // Layouts are single JSON files; without an explicit subpath assume the
  // conventional layouts/<name>.json location inside the repository.
  if (!source.subpath) {
    source = { ...source, subpath: `layouts/${name}.json` };
  }
  const filePath = joinPath(appHome(), "layouts", `${name}.json`);
  if (!(await fs.exists(filePath).catch(() => false))) {
    throw new Error(`Layout "${name}" file not found.`);
  }

  let remoteSha = null;
  let alreadyUpToDate = false;
  try {
    const remote = await checkRemoteUpdate(source, null);
    remoteSha = remote.remoteSha ?? null;
    // Mirror linkModSource: when the local file already matches upstream,
    // linking completes without requiring a sync download.
    if (remoteSha) {
      try {
        const [localText, remoteText] = await Promise.all([
          readTextFile(filePath),
          fetchRepoFileContent(source),
        ]);
        alreadyUpToDate = localText === remoteText;
      } catch {
        // Best-effort comparison; fall back to requiring a sync.
      }
    }
  } catch {
    // Allow linking offline; the remote check can run later.
  }

  if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
  state.layouts[name] = {
    ...(state.layouts[name] ?? {}),
    source,
    installedSha: alreadyUpToDate ? remoteSha : null,
    remoteSha,
    remoteCommits: [],
    lastCheckedAt: Date.now(),
    lastError: null,
  };
  await saveState(state);
  return { meta: state.layouts[name], needsSync: !alreadyUpToDate };
}

// ── Layout backup snapshots: backups/layouts/<name>[-corrupt]-<ts>.json ──
// Sync and restore snapshot the live file before overwriting it. Retention
// keeps only the newest LAYOUT_BACKUP_KEEP per layout; the UI can list,
// restore, and delete individual snapshots.

export const LAYOUT_BACKUP_KEEP = 3;

function layoutBackupDir() {
  return joinPath(backupsRoot(), "layouts");
}

async function ensureLayoutBackupDir() {
  const dir = layoutBackupDir();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// fs/promises read with no size cap that distinguishes "absent" from "unreadable":
// a snapshot source must never silently degrade to null on a real I/O failure or an
// oversized file — that would skip the backup and let the overwrite proceed unbacked.
/**
 * @param {string} filePath Path to read the snapshot source from.
 * @returns {Promise<string | null>} File text, or null when genuinely absent (ENOENT);
 *   throws on any other read failure so callers abort before making changes.
 */
async function readSnapshotText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (err) {
    const code = typeof err === "object" && err !== null ? /** @type {{ code?: unknown }} */ (err).code : undefined;
    if (code === "ENOENT") return null;
    throw new Error(
      `Could not read ${filePath} for backup (${err instanceof Error ? err.message : String(err)}) — aborting without changes.`
    );
  }
}

// Resolves a backup file name to its owning layout via longest-prefix match
// against known layout names, so hyphenated siblings ("tabs" vs "tabs-graph")
// are never misattributed. The remainder after the prefix must be
// "<ts>.json" or "corrupt-<ts>.json"; returns null when nothing matches.
/**
 * @param {string} fileName Backup file name, e.g. "demo-1730000000000.json".
 * @param {string[]} [layoutNames] Known layout names to resolve ownership against.
 * @returns {{ fileName: string, layoutName: string, ts: number, corrupt: boolean } | null}
 */
export function parseLayoutBackupFile(fileName, layoutNames = []) {
  const name = String(fileName ?? "");
  let owner = null;
  for (const candidate of layoutNames) {
    if (!candidate) continue;
    const prefix = `${candidate}-`;
    if (!name.startsWith(prefix)) continue;
    if (owner && owner.length >= candidate.length) continue;
    const rest = name.slice(prefix.length);
    if (!/^(?:corrupt-)?\d+\.json$/.test(rest)) continue;
    owner = candidate;
  }
  if (!owner) return null;
  const rest = name.slice(owner.length + 1);
  return {
    fileName: name,
    layoutName: owner,
    ts: Number(rest.replace(/^corrupt-/, "").replace(/\.json$/, "")),
    corrupt: rest.startsWith("corrupt-"),
  };
}

/** @param {{ ts: number, fileName: string }} a @param {{ ts: number, fileName: string }} b */
function compareBackupsNewestFirst(a, b) {
  return b.ts - a.ts || (a.fileName < b.fileName ? 1 : -1);
}

// All parseable snapshots for the given layouts, newest first. Files that do
// not resolve to a known layout (orphans) are skipped.
/**
 * @param {string[]} [layoutNames] Known layout names; unmatched files are skipped.
 * @returns {Promise<Array<{ fileName: string, layoutName: string, ts: number, corrupt: boolean }>>}
 */
export async function listLayoutBackups(layoutNames = []) {
  let entries;
  try {
    entries = await fs.readdir(layoutBackupDir(), { withFileTypes: true });
  } catch {
    return []; // No backup directory yet.
  }
  const out = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const parsed = parseLayoutBackupFile(entry.name, layoutNames);
    if (parsed) out.push(parsed);
  }
  out.sort(compareBackupsNewestFirst);
  return out;
}

// Deletes all but the newest `keep` snapshots of one layout. Ownership is
// resolved against every known layout so sibling backups are never touched.
/**
 * @param {string} layoutName Layout whose snapshots to prune.
 * @param {number} [keep] Snapshots to keep (default LAYOUT_BACKUP_KEEP).
 * @returns {Promise<number>} How many files were removed.
 */
export async function pruneLayoutBackups(layoutName, keep = LAYOUT_BACKUP_KEEP) {
  const dir = layoutBackupDir();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const names = new Set([layoutName]);
  for (const lay of await readAllLayouts()) names.add(lay.name);
  const mine = [];
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    const parsed = parseLayoutBackupFile(entry.name, [...names]);
    if (parsed && parsed.layoutName === layoutName) mine.push(parsed);
  }
  mine.sort(compareBackupsNewestFirst);
  let removed = 0;
  for (const stale of mine.slice(keep)) {
    try {
      await fs.unlink(joinPath(dir, stale.fileName));
      removed += 1;
    } catch {
      // Already gone — nothing to do.
    }
  }
  return removed;
}

/**
 * @param {string} fileName Snapshot file name (must not contain path separators).
 * @returns {Promise<boolean>}
 */
export async function deleteLayoutBackup(fileName) {
  const name = String(fileName ?? "");
  if (!name || name.includes("/") || name.includes("\\") || !name.endsWith(".json")) {
    throw new Error(`Invalid backup file name: ${name}`);
  }
  try {
    await fs.unlink(joinPath(layoutBackupDir(), name));
  } catch (err) {
    throw new Error(
      `Could not delete backup "${name}" (${err instanceof Error ? err.message : String(err)}).`
    );
  }
  return true;
}

// Restores a snapshot over the live layout file. The current file is snapshotted
// first (so the restore itself can be undone), then retention is applied.
/**
 * @param {string} layoutName Layout to restore into.
 * @param {string} fileName Snapshot file name, e.g. "demo-1730000000000.json".
 * @param {{ layouts?: Record<string, any> }} state Modman state (mutated: tracking meta for the layout).
 * @returns {Promise<{ name: string, restoredFrom: string }>}
 */
export async function restoreLayoutBackup(layoutName, fileName, state) {
  const { shippedLayouts } = await readShippedRegistry();
  if (shippedLayouts.has(layoutName)) {
    throw new Error(`"${layoutName}" is a bundled Herdr layout.`);
  }
  const layouts = await readAllLayouts();
  const layout = layouts.find((l) => l.name === layoutName);
  if (!layout) throw new Error(`Layout not found: ${layoutName}`);

  const entry = parseLayoutBackupFile(fileName, [layoutName]);
  if (!entry) throw new Error(`"${fileName}" is not a backup of "${layoutName}".`);
  if (entry.corrupt) {
    throw new Error("Corrupted backups cannot be restored — delete it or open the folder to inspect.");
  }
  let text;
  try {
    text = await readTextFile(joinPath(layoutBackupDir(), fileName));
  } catch {
    text = null;
  }
  if (text == null) throw new Error(`Backup not found: ${fileName}`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Backup is not valid JSON — cannot restore.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Backup does not look like a layout — cannot restore.");
  }

  // Snapshot the current live file first so this restore can be undone.
  const oldText = await readSnapshotText(layout.filePath);
  if (oldText != null) {
    let oldParsed = null;
    try {
      oldParsed = JSON.parse(oldText);
    } catch {
      oldParsed = null;
    }
    const snapshotPath = joinPath(
      layoutBackupDir(),
      `${layoutName}${oldParsed !== null ? "" : "-corrupt"}-${Date.now()}.json`
    );
    try {
      await ensureLayoutBackupDir();
      if (oldParsed !== null) await writeJsonFile(snapshotPath, oldParsed);
      else await fs.writeFile(snapshotPath, oldText);
    } catch (err) {
      throw new Error(
        `Could not back up the current layout before restoring — aborting without changes (${err instanceof Error ? err.message : String(err)}).`
      );
    }
  }

  await writeFileAtomic(layout.filePath, text.endsWith("\n") ? text : `${text}\n`);

  // Tracking state: the restored version may not match any known commit, so
  // clear installedSha (→ needsSync) and record where it came from.
  if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
  const meta = { ...(state.layouts[layoutName] ?? {}) };
  delete meta.installedSha;
  meta.lastRestoredAt = Date.now();
  meta.restoredFrom = fileName;
  meta.lastError = null;
  state.layouts[layoutName] = meta;
  await saveState(state);

  await pruneLayoutBackups(layoutName).catch(() => {});

  notify({
    title: `Restored layout ${layoutName}`,
    body: `From backup ${fileName}`,
    level: "info",
  });
  return { name: layoutName, restoredFrom: fileName };
}

// Last-resort layout download: shallow-clone and read the file out of the
// checkout — the only path that reaches private repos via the user's git
// credentials. Verifies the file is actually present afterwards: a clone that
// exits 0 without producing the checkout (timed-out or stubbed shells) must
// report what the clone directory really contains, not a bare "could not
// download" that hides the real failure. Also captures the checkout's HEAD sha
// so a sync can establish its tracking baseline even when the GitHub API is
// unreachable. Returns { content, sha }.
// Shallow-clone a layout source and hand the caller the checkout. The caller
// owns cleanup (removeDirRecursive on cloneDir) — sync uses the checkout to
// install newly-bundled mods, not just to read one file out of it.
async function cloneRepoViaGit(source) {
  if (!(await isGitAvailable().catch(() => false))) {
    throw new Error("git is not on PATH");
  }
  const cloneDir = joinPath(tmpRoot(), `layout-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const args = ["clone", "--depth", "1"];
  if (source.branch) args.push("--branch", source.branch);
  args.push(source.repoUrl, cloneDir);
  const r = await exec("git", args, { timeout: 60000 });
  if (r.code !== 0) {
    await removeDirRecursive(cloneDir).catch(() => {});
    throw new Error((r.stderr || r.stdout || `git clone exited ${r.code}`).trim());
  }
  const headRes = await exec("git", ["rev-parse", "HEAD"], { cwd: cloneDir, timeout: 10000 }).catch(() => null);
  const sha = headRes?.code === 0 ? String(headRes.stdout ?? "").trim().toLowerCase() : null;
  return { cloneDir, sha: sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null };
}

async function cloneLayoutFileViaGit(source, layoutName) {
  const { cloneDir, sha } = await cloneRepoViaGit(source);
  try {
    const safeSubpath = assertSafeSubpath(source.subpath, source.subpath);
    if (!safeSubpath) throw new Error("Layout source has no subpath.");
    const clonedFile = joinPath(cloneDir, safeSubpath);
    if (!normalizePath(clonedFile).startsWith(`${normalizePath(cloneDir)}/`)) {
      throw new Error(`Invalid subpath "${source.subpath}": path escapes the clone directory.`);
    }
    if (!(await fs.exists(clonedFile).catch(() => false))) {
      const rootEntries = await fs.readdir(cloneDir).catch(() => null);
      throw new Error(
        rootEntries
          ? `git clone exited 0 but ${source.subpath} is not in the checkout (clone root contains: ${rootEntries.slice(0, 12).join(", ") || "nothing"})`
          : `git clone exited 0 but ${source.subpath} is not in the checkout and the clone directory is unreadable`
      );
    }
    const text = await readTextFile(clonedFile);
    if (typeof text !== "string") {
      throw new Error(`${source.subpath} is in the clone but could not be read`);
    }
    if (!text.trim()) {
      throw new Error(`${source.subpath} is in the clone but empty`);
    }
    return { content: text, sha };
  } finally {
    await removeDirRecursive(cloneDir).catch(() => {});
  }
}

// Best-effort bundled-mod install for a layout sync. Syncs used to fetch only
// the layout JSON (+ assets), so a layout update that added a new bundled mod
// (e.g. jesomi-statusbar) left the new block pointing at a mod that was never
// installed on this machine — "did not load". installBundledMods only copies
// mods that are not already installed, so existing installs are untouched.
// A failed clone/install never fails the sync itself: the caller recomputes
// the missing list and reports what is still missing.
async function installBundledModsOnSync(source, installedSha, state) {
  const empty = { installed: [], skipped: [], failed: [] };
  let cloneDir = null;
  try {
    try {
      const clone = await cloneRepoViaGit(source);
      cloneDir = clone.cloneDir;
      return await installBundledMods(cloneDir, source, clone.sha ?? installedSha, state);
    } catch (gitErr) {
      // git is unavailable or the clone failed (common on Windows installs):
      // fall back to the GitHub API checkout, like inspectLayoutRepo does.
      // Without this the bundled mod stays missing and the layout block
      // keeps reporting "did not load" on every resync.
      if (!source.owner || !source.repo) throw gitErr;
      cloneDir = joinPath(tmpRoot(), `layout-${Date.now()}-api-${Math.random().toString(36).slice(2, 8)}`);
      const apiRes = await downloadRepoViaGitHubApi(source, cloneDir, { layoutRepo: true });
      return await installBundledMods(cloneDir, source, apiRes.commitSha ?? installedSha, state);
    }
  } catch {
    return empty;
  } finally {
    if (cloneDir) await removeDirRecursive(cloneDir).catch(() => {});
  }
}

export async function syncLayoutSource(name, state) {
  const { shippedLayouts } = await readShippedRegistry();
  if (shippedLayouts.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr layout and cannot be synced.`);
  }
  const meta = state.layouts?.[name];
  if (!meta?.source) {
    throw new Error(`No source repository linked for "${name}".`);
  }
  // Same default as linkLayoutSource: layouts live at layouts/<name>.json.
  const source = meta.source.subpath ? meta.source : { ...meta.source, subpath: `layouts/${name}.json` };

  const filePath = joinPath(appHome(), "layouts", `${name}.json`);
  if (!(await fs.exists(filePath).catch(() => false))) {
    throw new Error(`Layout file not found: ${filePath}`);
  }

  // Download the layout JSON from upstream through three independent paths:
  // the REST contents API, the raw CDN (no API quota, no git needed), and a
  // shallow clone (private repos with git creds). Every stage failure is
  // recorded — a chain that swallows its errors makes "Could not download"
  // impossible to diagnose, so the thrown message carries all of them and the
  // full detail also lands in state.layouts[name].lastError, which the layout
  // detail view renders under "Last error".
  const failures = [];
  let content = null;
  let cloneSha = null;
  try {
    content = await fetchRepoFileContent(source);
  } catch (err) {
    failures.push(`API: ${err?.message ?? err}`);
    try {
      content = await fetchRepoFileRaw(source);
    } catch (err2) {
      failures.push(`raw: ${err2?.message ?? err2}`);
      try {
        const viaClone = await cloneLayoutFileViaGit(source, name);
        content = viaClone.content;
        cloneSha = viaClone.sha;
      } catch (err3) {
        failures.push(`git: ${err3?.message ?? err3}`);
      }
    }
  }

  if (typeof content !== "string" || !content.trim()) {
    const detail = failures.length > 0
      ? failures.join(" · ")
      : "every download path returned empty content";
    if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
    state.layouts[name] = {
      ...(state.layouts[name] ?? {}),
      lastCheckedAt: Date.now(),
      lastError: `Sync download failed — ${detail}`,
    };
    await saveState(state).catch(() => {});
    throw new Error(
      `Could not download ${source.subpath} from ${source.owner}/${source.repo} — ${detail}`
    );
  }

  // Validate before touching the live file.
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("Downloaded layout file is not valid JSON — aborting without changes.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Downloaded content does not look like a layout — aborting without changes.");
  }

  // Back up the current file, then replace it. Retention keeps only the newest
  // LAYOUT_BACKUP_KEEP snapshots per layout.
  const oldText = await readSnapshotText(filePath);
  if (oldText != null) {
    let oldParsed = null;
    try {
      oldParsed = JSON.parse(oldText);
    } catch {
      oldParsed = null;
    }
    const backupPath = joinPath(
      layoutBackupDir(),
      `${name}${oldParsed !== null ? "" : "-corrupt"}-${Date.now()}.json`
    );
    try {
      await ensureLayoutBackupDir();
      if (oldParsed !== null) await writeJsonFile(backupPath, oldParsed);
      else await fs.writeFile(backupPath, oldText);
    } catch (err) {
      throw new Error(`Could not back up the current layout before syncing — aborting without changes (${err instanceof Error ? err.message : String(err)}).`);
    }
    await pruneLayoutBackups(name).catch(() => {});
  }
  await writeFileAtomic(filePath, content.endsWith("\n") ? content : `${content}\n`);

  // Baseline for future update checks: the clone's HEAD sha when the download
  // came through git, otherwise the API's path-scoped latest (null when the
  // API is unreachable — the next check will fill it in).
  const freshSha = cloneSha ?? (await fetchSubpathLatestSha(source).catch(() => null));
  if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
  state.layouts[name] = {
    ...meta,
    installedSha: freshSha ?? meta.remoteSha ?? null,
    remoteSha: freshSha ?? meta.remoteSha ?? null,
    remoteCommits: [],
    lastCheckedAt: Date.now(),
    lastSyncedAt: Date.now(),
    lastError: null,
  };
  await saveState(state);

  // Keep referenced assets (themes, backgrounds, previews) in step with
  // upstream. Best-effort: a failed fetch leaves the local file untouched and
  // is reported in the notification.
  let assetNote = "";
  try {
    const assets = await fetchLayoutAssetsFromUpstream(parsed, source);
    let missingMods = await missingModRefsForLayout(parsed).catch(() => []);
    // A layout update may reference a bundled mod that is not installed yet
    // (new since this machine installed the layout). Install missing bundled
    // mods from upstream instead of only reporting them; already-installed
    // mods are skipped by installBundledMods.
    if (missingMods.length > 0) {
      const bundled = await installBundledModsOnSync(source, state.layouts[name].installedSha, state);
      if (bundled.installed.length > 0) missingMods = await missingModRefsForLayout(parsed).catch(() => missingMods);
      const bits = [];
      if (bundled.installed.length > 0) bits.push(`${bundled.installed.length} bundled mod(s) installed`);
      if (bundled.failed.length > 0) bits.push(`bundled mod(s) failed: ${bundled.failed.join(", ")}`);
      if (bits.length > 0) assetNote = [assetNote, bits.join(" · ")].filter(Boolean).join(" · ");
    }
    const bits = [];
    if (assets.updated.length > 0) bits.push(`${assets.updated.length} asset(s) updated`);
    if (assets.failed.length > 0) bits.push(`${assets.failed.length} asset(s) failed`);
    if (missingMods.length > 0) bits.push(`missing mods: ${missingMods.join(", ")}`);
    if (bits.length > 0) assetNote = [assetNote, bits.join(" · ")].filter(Boolean).join(" · ");
  } catch {
    // asset sync must never fail the layout sync itself
  }

  const shaNote = state.layouts[name].installedSha
    ? `Commit ${state.layouts[name].installedSha.slice(0, 7)}`
    : "";
  notify({
    title: `Synced layout ${name}`,
    body: [shaNote, assetNote].filter(Boolean).join(" · ") || undefined,
    level: "success",
  });
  return { sha: state.layouts[name].installedSha };
}

export async function unlinkLayoutSource(name, state) {
  if (state.layouts?.[name]) {
    delete state.layouts[name];
    await saveState(state);
  }
  // Remove the install-time marker so it is not re-adopted on the next scan.
  await fs.unlink(joinPath(layoutSourcesRoot(), `${name}.json`)).catch(() => {});
}

export async function checkUpdatesForLayouts(layoutList, state, onProgress = null) {
  const targets = (layoutList ?? []).filter((l) => !l.shipped && l.meta?.source);
  const results = { checked: 0, updatesFound: 0, errors: [] };
  if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
  // Same worker-pool pattern as checkUpdatesForMods: checks are read-only
  // network probes, so up to 4 run at once. Updates stay sequential.
  const concurrency = 4;
  let index = 0;

  async function worker() {
    while (index < targets.length) {
      const current = targets[index++];
      if (onProgress) onProgress(current.name, index, targets.length);
      try {
        const res = await checkRemoteUpdate(current.meta.source, current.meta.installedSha ?? null);
        state.layouts[current.name] = {
          ...state.layouts[current.name],
          remoteSha: res.remoteSha,
          remoteCommits: res.commits ?? [],
          lastCheckedAt: Date.now(),
          lastError: null,
        };
        results.checked += 1;
        if (res.hasUpdate) results.updatesFound += 1;
      } catch (err) {
        const msg = String(err?.message ?? err);
        state.layouts[current.name] = {
          ...state.layouts[current.name],
          lastCheckedAt: Date.now(),
          lastError: msg,
        };
        results.errors.push({ name: current.name, error: msg });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  if (results.checked > 0 || results.errors.length > 0) await saveState(state);
  return results;
}

// Update All for layouts: sync every tracked layout that has an available
// update or is missing its tracking baseline — the layout-side counterpart of
// updateAllMods. Failures are collected per layout instead of aborting the run.
/**
 * @param {Array<{ name: string, shipped: boolean, meta?: { source?: unknown } | null, hasUpdate?: boolean, needsSync?: boolean }>} layoutList
 * @param {{ layouts?: Record<string, any> }} state
 * @param {?function(string, number, number): void} [onProgress] Called with (name, index, total) per target.
 * @returns {Promise<{ total: number, synced: number, failed: Array<{ name: string, error: string }> }>}
 */
export async function syncAllLayoutsWithUpdates(layoutList, state, onProgress = null) {
  const targets = (layoutList ?? []).filter(
    (l) => !l.shipped && l.meta?.source && (l.hasUpdate || l.needsSync),
  );
  let synced = 0;
  const failed = [];
  for (let i = 0; i < targets.length; i += 1) {
    const lay = targets[i];
    if (onProgress) onProgress(lay.name, i + 1, targets.length);
    try {
      await syncLayoutSource(lay.name, state);
      synced += 1;
    } catch (err) {
      failed.push({ name: lay.name, error: String(err?.message ?? err) });
    }
  }
  return { total: targets.length, synced, failed };
}

/**
 * Install mods bundled in a layout repo's mods/ directory. Mirrors the
 * official AGENTS.md install procedure ("copy each mod folder to mods/"):
 * shipped mods and already-installed mods are skipped, a failed health check
 * removes the copy, and each install is tracked in state.mods. Returns
 * { installed, skipped, failed }.
 */
export async function installBundledMods(cloneDir, source, installedSha, state) {
  const result = { installed: [], skipped: [], failed: [] };
  const modsDir = joinPath(cloneDir, "mods");
  if (!(await fs.exists(modsDir).catch(() => false))) return result;
  const { shippedMods } = await readShippedRegistry();
  const entries = (await fs.readdir(modsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const srcPath = joinPath(modsDir, entry.name);
    const hasMarker = await Promise.all(["main.js", "mod.json", "link.js"].map((f) => fs.exists(joinPath(srcPath, f)).catch(() => false)));
    if (!hasMarker.some(Boolean)) continue;
    const modName = entry.name.replace(/[^a-zA-Z0-9_-]/g, "-");
    if (!modName || modName === "." || modName === ".." || shippedMods.has(modName)) {
      result.skipped.push(modName || entry.name);
      continue;
    }
    const destDir = joinPath(appHome(), "mods", modName);
    if ((await fs.exists(destDir).catch(() => false)) || (await isSymlinkPath(destDir)) || (await fs.exists(joinPath(disabledRoot(), modName)).catch(() => false))) {
      result.skipped.push(modName);
      continue;
    }
    await copyDirRecursive(srcPath, destDir, { skipIgnored: true });
    const health = await checkModHealth(destDir);
    if (!health.ok) {
      await removeDirRecursive(destDir);
      result.failed.push(modName);
      continue;
    }
    if (!state.mods || typeof state.mods !== "object") state.mods = {};
    state.mods[modName] = {
      // The recorded subpath must be the real directory path in the repo,
      // not the sanitized mod name (they differ when the folder name has
      // characters the sanitize step replaces).
      source: { ...source, branch: source.branch ?? null, subpath: `mods/${entry.name}` },
      installedSha,
      remoteSha: installedSha,
      remoteCommits: [],
      lastCheckedAt: Date.now(),
      hashes: await hashDirectory(destDir),
      hasBackup: false,
      backupSha: null,
      backupAt: null,
      hasRecipe: false,
      lastError: null,
    };
    result.installed.push(modName);
  }
  if (result.installed.length > 0) await saveState(state);
  return result;
}

export async function installLayoutFromSource(rawInput, state, { chosenSubpath = null } = {}) {
  const source = await resolveSourceInput(rawInput);
  const inspection = await inspectLayoutRepo(source);

  try {
    if (inspection.candidates.length === 0) {
      throw new Error(
        "No layout JSON files were found in that repository. Layouts are expected under a layouts/ directory, or pass an explicit path to a .json file.",
      );
    }

    let chosen = null;
    if (chosenSubpath !== null && chosenSubpath !== undefined) {
      chosen = inspection.candidates.find((c) => c.subpath === chosenSubpath);
      if (!chosen) throw new Error(`Candidate subpath "${chosenSubpath}" was not found.`);
    } else if (inspection.candidates.length > 1) {
      return {
        needsChoice: true,
        source,
        candidates: inspection.candidates.map((c) => ({ name: c.name, subpath: c.subpath })),
      };
    } else {
      chosen = inspection.candidates[0];
    }

    const name = chosen.name.replace(/[^a-zA-Z0-9_-]/g, "-");
    if (!name || name === "." || name === "..") {
      throw new Error(`Invalid layout name "${chosen.name}".`);
    }

    const { shippedLayouts } = await readShippedRegistry();
    if (shippedLayouts.has(name)) {
      throw new Error(`"${name}" is a shipped Herdr layout and cannot be overwritten.`);
    }

    const destPath = joinPath(appHome(), "layouts", `${name}.json`);
    if (await fs.exists(destPath).catch(() => false)) {
      throw new Error(
        `Layout "${name}" already exists. Use Sync Latest in the Layouts tab to update it from upstream.`,
      );
    }

    // fs.readFile, not readTextFile: that caps at 1 MiB and returns null, which an
    // oversized layout file would turn into a misleading "not valid JSON" error.
    const content = await fs.readFile(chosen.absPath, "utf8");
    let parsed = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error(`The layout file in the repository is not valid JSON — nothing was installed.`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Repository file does not look like a layout (expected a JSON object).");
    }

    await fs.mkdir(joinPath(appHome(), "layouts"), { recursive: true });
    await writeFileAtomic(destPath, content.endsWith("\n") ? content : `${content}\n`);

    // Record the git source right away — same shape scanAllMods adopts from sidecars.
    const branch = inspection.branch || source.branch;
    const subpath = chosen.subpath;
    const effectiveSha = await resolveEffectiveSha(source, branch, subpath, inspection.commitSha);

    if (!state.layouts || typeof state.layouts !== "object") state.layouts = {};
    state.layouts[name] = {
      source: { ...source, branch, subpath },
      installedSha: effectiveSha,
      remoteSha: effectiveSha,
      remoteCommits: [],
      lastCheckedAt: Date.now(),
      lastError: null,
    };
    await saveState(state);

    // Sidecar marker so agents and other tools can see where the layout came from.
    await writeJsonFile(joinPath(layoutSourcesRoot(), `${name}.json`), {
      repo: `${source.owner}/${source.repo}`,
      branch: branch ?? null,
      subpath,
      sha: effectiveSha,
    }).catch(() => {});

    // Install mods bundled with the layout (mods/<name>/) — the official
    // AGENTS.md install procedure copies each mod folder along with the layout.
    // Previously only the layout JSON + assets landed and missing mods were
    // just reported, leaving a half-installed window.
    const bundled = await installBundledMods(inspection.cloneDir, { ...source, branch, subpath }, effectiveSha, state);
    const assets = await copyLayoutAssetsFromClone(parsed, inspection.cloneDir);
    const missingMods = await missingModRefsForLayout(parsed).catch(() => []);
    const bits = [`${source.owner}/${source.repo} · ${subpath}`];
    if (bundled.installed.length > 0) bits.push(`${bundled.installed.length} bundled mod(s) installed`);
    if (bundled.skipped.length > 0) bits.push(`${bundled.skipped.length} already installed`);
    if (bundled.failed.length > 0) bits.push(`failed: ${bundled.failed.join(", ")}`);
    if (assets.copied.length > 0) bits.push(`${assets.copied.length} asset(s) installed`);
    if (assets.missing.length > 0) bits.push(`${assets.missing.length} asset ref(s) not in repo`);
    if (missingMods.length > 0) bits.push(`missing mods: ${missingMods.join(", ")}`);

    notify({
      title: `Installed layout ${name}`,
      body: bits.join(" · "),
      level: "success",
    });

    return {
      needsChoice: false,
      name,
      viaApi: inspection.viaApi,
      bundled,
      assets,
      missingMods,
    };
  } finally {
    await removeDirRecursive(inspection.cloneDir).catch(() => {});
  }
}
