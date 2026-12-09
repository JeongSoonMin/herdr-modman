import * as fs from "fs/promises";
import { appHome, exec, home, notify, readTextFile } from "herdr";
import {
  atomicSwapDir,
  backupsRoot,
  backupModDir,
  cleanupTmpDir,
  copyDirRecursive,
  dataRoot,
  defaultSettings,
  diffHashes,
  disabledRoot,
  hasBackupDir,
  hashDirectory,
  isSymlinkPath,
  joinPath,
  loadState,
  openFolderInOS,
  readJsonFile,
  readSymlinkTarget,
  removeDirRecursive,
  restoreBackupDir,
  saveState,
  tmpRoot,
  writeJsonFile,
} from "./store.js";
export { cleanupTmpDir, openFolderInOS };
import {
  checkRemoteUpdate,
  cloneAndInspectRepo,
  detectGitSource,
  fetchSubpathLatestSha,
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
    const subpath = typeof obj.subpath === "string" && obj.subpath.trim()
      ? obj.subpath.trim().replace(/^\/+|\/+$/g, "")
      : parsed.subpath;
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

export async function getAgentSyncStatus() {
  const path = joinPath(appHome(), "AGENTS.local.md");
  const text = await readTextFile(path).catch(() => null);
  return hasAgentSyncBlock(text);
}

export async function setAgentSync(enabled) {
  const path = joinPath(appHome(), "AGENTS.local.md");
  const current = await readTextFile(path).catch(() => null);
  if (enabled) {
    const next = upsertAgentSyncBlock(current);
    await fs.writeFile(path, next);
    return true;
  }
  const next = removeAgentSyncBlock(current);
  if (next === null) {
    if (await fs.exists(path).catch(() => false)) {
      await fs.unlink(path);
    }
  } else {
    await fs.writeFile(path, next);
  }
  return false;
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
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

export function restoreModKeys(keysObj, stashedKeys) {
  const clone = keysObj && typeof keysObj === "object" ? cloneJson(keysObj) : {};
  const skippedConflicts = [];
  let changed = false;

  for (const [section, bindings] of Object.entries(stashedKeys ?? {})) {
    if (!bindings || typeof bindings !== "object") continue;
    if (!clone[section] || typeof clone[section] !== "object") {
      clone[section] = {};
    }
    for (const [chord, action] of Object.entries(bindings)) {
      if (clone[section][chord] === undefined) {
        clone[section][chord] = cloneJson(action);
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

    const hasBackup = !shipped ? await hasBackupDir(entry.name) : false;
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

  mods.sort((a, b) => {
    if (a.shipped !== b.shipped) return a.shipped ? 1 : -1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
    if (a.needsSync !== b.needsSync) return a.needsSync ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  if (stateDirty) {
    await saveState(state);
  }

  // Enriched layout info for the Layouts tab: which mods each layout uses,
  // which of those would be orphaned if this layout is deleted, and how many
  // keybindings reference this layout's blocks/mods.
  const layoutsOut = [];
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
    layoutsOut.push({
      name: lay.name,
      filePath: lay.filePath,
      shipped: shippedLayouts.has(lay.name),
      mods: modNames,
      blockIds,
      orphanMods,
      keyCount,
    });
  }

  return { mods, state, layouts: layoutsOut };
}

export function shouldAutoCheck(state, modList, cooldownMs = 3600000) {
  if (state?.settings?.autoCheck === false) return false;
  const hasTracked = Array.isArray(modList) && modList.some((m) => !m.shipped && m.meta?.source);
  if (!hasTracked) return false;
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
  const hasUpdate = Boolean(installedSha && remote.remoteSha && installedSha !== remote.remoteSha);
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
        const currentKeysPath = joinPath(appHome(), "keys.json");
        const currentKeys = await readJsonFile(currentKeysPath, {});
        const merged = restoreModKeys(currentKeys, repoKeys);
        keyConflicts = merged.skippedConflicts;
        if (merged.changed) {
          await writeJsonFile(currentKeysPath, merged.updatedKeys);
        }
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

    notify({
      title: `Installed ${modName}`,
      body: `${source.owner}/${source.repo}`,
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

    await backupModDir(name);

    if (name === SELF_MOD_NAME) {
      // Stage files outside mods/modman, save state & clean cloneDir BEFORE swapping,
      // because writing into mods/modman triggers Herdr hot-reload and cancels this task.
      const stageDir = joinPath(tmpRoot(), `stage-${Date.now()}`);
      await copyDirRecursive(chosen.absPath, stageDir, { skipIgnored: true });
      await removeDirRecursive(inspection.cloneDir).catch(() => {});

      state.mods[name] = nextMeta;
      await saveState(state);

      notify({
        title: `Updated ${name}`,
        body: inspection.commitSha ? `Commit ${inspection.commitSha.slice(0, 7)}` : undefined,
        level: "success",
      });

      try {
        await atomicSwapDir(stageDir, modDir);
      } catch (err) {
        state.mods[name] = meta;
        await saveState(state).catch(() => {});
        await removeDirRecursive(stageDir).catch(() => {});
        throw err;
      }

      return {
        ok: true,
        sha: effectiveSha,
        health: preHealth,
      };
    }

    await removeDirRecursive(modDir);
    await copyDirRecursive(chosen.absPath, modDir, { skipIgnored: true });

    const health = await checkModHealth(modDir);
    if (!health.ok) {
      await restoreBackupDir(name);
      return {
        ok: false,
        rolledBack: true,
        error: `Update failed herdr-app check and was rolled back:\n${health.output}`,
      };
    }

    state.mods[name] = nextMeta;
    await saveState(state);

    notify({
      title: `Updated ${name}`,
      body: effectiveSha ? `Commit ${effectiveSha.slice(0, 7)}` : undefined,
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
  const targets = modList
    .filter((m) => m.enabled && !m.shipped && !m.isSymlink && m.hasUpdate)
    .sort((a, b) => Number(a.isSelf) - Number(b.isSelf));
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

export async function rollbackMod(name, state) {
  const { shippedMods } = await readShippedRegistry();
  if (shippedMods.has(name)) {
    throw new Error(`"${name}" is a shipped Herdr mod.`);
  }
  const modDir = joinPath(appHome(), "mods", name);
  if (await isSymlinkPath(modDir)) {
    throw new Error(`Cannot roll back symlinked mod "${name}".`);
  }

  const meta = state.mods?.[name] ?? {};
  if (name === SELF_MOD_NAME) {
    const backupDir = joinPath(backupsRoot(), name);
    if (!(await fs.exists(backupDir))) {
      throw new Error(`No backup found for "${name}"`);
    }
    const health = await checkModHealth(backupDir);
    const hashed = await hashDirectory(backupDir);
    const stageDir = joinPath(tmpRoot(), `stage-rb-${Date.now()}`);
    await copyDirRecursive(backupDir, stageDir, { skipIgnored: true });

    state.mods[name] = {
      ...meta,
      installedSha: meta.backupSha ?? meta.installedSha ?? null,
      hashes: hashed,
      lastError: health.ok ? null : health.output,
    };
    await saveState(state);
    notify({
      title: `Rolled back ${name}`,
      body: meta.backupSha ? `Restored ${meta.backupSha.slice(0, 7)}` : "Restored previous backup",
      level: health.ok ? "info" : "warning",
    });

    try {
      await atomicSwapDir(stageDir, modDir);
    } catch (err) {
      state.mods[name] = meta;
      await saveState(state).catch(() => {});
      await removeDirRecursive(stageDir).catch(() => {});
      throw err;
    }
    return { ok: health.ok, health };
  }

  await restoreBackupDir(name);
  const health = await checkModHealth(modDir);
  const hashed = await hashDirectory(modDir);
  state.mods[name] = {
    ...meta,
    installedSha: meta.backupSha ?? meta.installedSha ?? null,
    hashes: hashed,
    lastError: health.ok ? null : health.output,
  };
  await saveState(state);
  notify({
    title: `Rolled back ${name}`,
    body: meta.backupSha ? `Restored ${meta.backupSha.slice(0, 7)}` : "Restored previous backup",
    level: health.ok ? "info" : "warning",
  });
  return { ok: health.ok, health };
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
        removals: detached.removals,
      });
      for (const r of detached.removals) {
        if (r.node?.id) allBlockIds.push(r.node.id);
      }
    }
  }

  const keysPath = joinPath(appHome(), "keys.json");
  const keysData = await readJsonFile(keysPath, {});
  const extractedKeys = extractModKeys(keysData, name, allBlockIds);

  const disDir = joinPath(disabledRoot(), name);
  let symlinkTarget = null;
  if (linked) {
    symlinkTarget = await readSymlinkTarget(modDir);
    await removeDirRecursive(modDir);
    await fs.mkdir(disDir, { recursive: true });
  } else {
    await fs.mkdir(disabledRoot(), { recursive: true });
    await removeDirRecursive(disDir);
    await copyDirRecursive(modDir, disDir, { skipIgnored: true });
    await removeDirRecursive(modDir);
  }

  for (const edit of layoutEdits) {
    await writeJsonFile(edit.filePath, edit.updatedLayout);
  }
  if (extractedKeys.changed) {
    await writeJsonFile(keysPath, extractedKeys.updatedKeys);
  }

  state.disabled[name] = {
    disabledAt: Date.now(),
    layoutRemovals: layoutEdits.map((e) => ({ layout: e.layout, removals: e.removals })),
    stashedKeys: extractedKeys.stashedKeys,
    isSymlink: linked,
    symlinkTarget,
  };
  await saveState(state);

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
    await copyDirRecursive(disDir, destDir, { skipIgnored: true });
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
    const keysPath = joinPath(appHome(), "keys.json");
    const keysData = await readJsonFile(keysPath, {});
    const restoredKeys = restoreModKeys(keysData, disabledInfo.stashedKeys);
    keyConflicts = restoredKeys.skippedConflicts;
    if (restoredKeys.changed) {
      await writeJsonFile(keysPath, restoredKeys.updatedKeys);
    }
  }

  const health = await checkModHealth(destDir);
  if (state.disabled?.[name]) {
    delete state.disabled[name];
    await saveState(state);
  }

  notify({
    title: `Enabled ${name}`,
    body: keyConflicts.length > 0 ? `${keyConflicts.length} key shortcut(s) skipped due to conflict` : undefined,
    level: health.ok ? "success" : "warning",
  });

  return { health, keyConflicts };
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
    const keysData = await readJsonFile(keysPath, {});
    const extracted = extractModKeys(keysData, name, allBlockIds);
    if (extracted.changed) {
      await writeJsonFile(keysPath, extracted.updatedKeys);
    }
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

  const layouts = await readAllLayouts();
  const target = layouts.find((l) => l.name === name);
  if (!target) throw new Error(`Layout "${name}" not found.`);

  // Map every mod reference in this layout, and which block ids belong to it.
  const refs = collectLayoutRefs(target.data);
  const modNamesInLayout = [...new Set(refs.map((r) => r.mod))];
  const blockIdsByMod = {};
  for (const r of refs) {
    if (!r.id) continue;
    (blockIdsByMod[r.mod] ??= []).push(r.id);
  }

  // Mods referenced only by this layout become orphans once it is gone.
  const orphans = [];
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
  let keysData = await readJsonFile(keysPath, {});
  if (cleanKeys) {
    let changed = false;
    for (const modName of retained) {
      const ids = blockIdsByMod[modName] ?? [];
      if (!ids.length) continue;
      const res = extractModKeys(keysData, "", ids);
      if (res.changed) {
        keysData = res.updatedKeys;
        changed = true;
      }
    }
    for (const modName of orphans) {
      const res = extractModKeys(keysData, modName, blockIdsByMod[modName] ?? []);
      if (res.changed) {
        keysData = res.updatedKeys;
        changed = true;
      }
    }
    if (changed) await writeJsonFile(keysPath, keysData);
  }

  // Remove the layout file itself.
  try {
    await fs.unlink(target.filePath);
  } catch (err) {
    throw new Error(`Could not delete ${target.filePath}: ${err?.message ?? err}`);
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
