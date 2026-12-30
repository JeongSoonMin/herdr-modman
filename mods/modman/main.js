import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, Popover } from "gpui-base";
import { checking, closeOverlay, notify, props, theme, window } from "herdr";
import { defaultState, parentDir, saveState } from "./store.js";
import {
  applyRemoveBinding,
  applyUpsertBinding,
  findBinding,
  findChordConflicts,
  keysPath,
  parseActionInput,
  parseChordInput,
  parseSectionInput,
  planLegacySelfChordMigration,
  planSelfOpenBinding,
  readKeysError,
  readKeysFile,
  restoreKeysRaw,
  writeKeysFileCas,
} from "./keys.js";
import { discoverCommunityMods } from "./sources.js";
import {
  LAYOUT_BACKUP_KEEP,
  MOD_BACKUP_KEEP,
  addModToCurrentLayout,
  adoptDetectedGit,
  checkModHealth,
  checkUpdatesForLayouts,
  checkUpdatesForMods,
  cleanupTmpDir,
  deleteLayout,
  deleteLayoutBackup,
  deleteMod,
  deleteModBackup,
  enableMod,
  getAgentSyncStatus,
  healthNote,
  installLayoutFromSource,
  installModFromSource,
  linkLayoutSource,
  linkModSource,
  openFolderInOS,
  removeModFromCurrentLayout,
  restoreLayoutBackup,
  restoreModBackup,
  rollbackMod,
  scanAllMods,
  setAgentSync,
  setAutoCheck,
  shouldAutoCheck,
  switchActiveLayout,
  syncAllLayoutsWithUpdates,
  syncLayoutSource,
  unlinkLayoutSource,
  unlinkModSource,
  updateAllMods,
  updateMod,
} from "./herdr-ops.js";

function shortSha(sha) {
  return sha ? String(sha).slice(0, 7) : "–";
}

// Version display for list rows and tracking cards. Neither mod.json nor layout
// files carry a semantic version field — the tracked git commit SHA is the de
// facto version. A mod may still declare a top-level `version` in its mod.json;
// when present it is shown alongside the SHA. Returns null when there is nothing
// meaningful to show (shipped, untracked, or linked-but-unsynced).
function semverLabel(modJson) {
  const v = typeof modJson?.version === "string" ? modJson.version.trim() : "";
  if (!v) return null;
  return /^v/i.test(v) ? v : `v${v}`;
}

function versionText(entry) {
  const meta = entry?.meta;
  if (!meta?.source || !meta?.installedSha || entry.needsSync) return null;
  const shaPart =
    entry.hasUpdate && meta.remoteSha
      ? `${shortSha(meta.installedSha)} → ${shortSha(meta.remoteSha)}`
      : shortSha(meta.installedSha);
  const semver = semverLabel(entry.modJson);
  return semver ? `${semver} · ${shaPart}` : shaPart;
}

function withVersion(base, ver) {
  return ver ? `${base} · ${ver}` : base;
}

// Layout rows can carry long mod lists that truncate() would cut before an
// appended version — put the version first so it stays visible.
function versionFirst(ver, base) {
  return ver ? `${ver} · ${base}` : base;
}

function formatAgo(ms) {
  if (!ms) return "never";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function formatKeyAction(action) {
  if (typeof action === "string") return action;
  if (action && typeof action === "object") {
    const args = action.args ? ` ${JSON.stringify(action.args)}` : "";
    return `${action.command ?? ""}${args}`;
  }
  return String(action ?? "");
}

// Mirrors keys.js's private MODIFIER_TOKENS — used to ignore modifier-only
// presses while the key field captures real chords from the keyboard.
const CHORD_MODIFIER_TOKENS = new Set(["cmd", "ctrl", "control", "alt", "option", "shift"]);

// The chord early Windows builds auto-registered before switching to the Win-key
// spelling (Herdr spells the platform modifier "cmd" everywhere, so cmd-shift-x
// fires on Win+Shift+X there). Only used to migrate that one old registration.
const LEGACY_WINDOWS_SELF_CHORD = "ctrl-shift-x";

// keys.json can be corrupt or mid-edit by hand; the mod detail shows the error
// instead of crashing, and never overwrites a file it could not parse.
async function loadKeysSafely() {
  try {
    const res = await readKeysFile();
    return { data: res.data, error: null };
  } catch (err) {
    return { data: {}, error: String(err?.message ?? err) };
  }
}

export default class Modman extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();

    this.state = defaultState();
    this.mods = [];
    this.selectedName = null;
    this.filterTab = "installed";
    this.installKind = "mod"; // install tab target: "mod" | "layout"
    this.installUrl = "";
    this.installMergeKeys = true;
    this.installCandidates = null;
    this.discoverResults = null;
    this.discoverQuery = "";
    this.discoverTotal = 0;
    this.discoverPage = 1;
    this.discoverLoadingMore = false;
    this.linkUrl = "";
    this.layoutLinkUrl = "";
    this.focusedInput = null;
    this.agentSyncEnabled = false;

    this.busy = false;
    this.busyLabel = "";
    this.statusMessage = null;
    this.confirmDelete = null;
    this.layouts = [];
    this.selectedLayoutName = null;
    this.confirmDeleteLayout = null; // { name, deleteOrphans, cleanKeys } | null
    this.pendingForceUpdate = null;
    this.pendingBackupDelete = null; // { layoutName, fileName } | null — inline confirm for deleting a layout backup snapshot
    this.pendingModBackupDelete = null; // { name, key } | null — inline confirm for deleting a mod backup snapshot
    this.actionMenuOpen = false;
    this.layoutMenuOpen = false; // ⋯ action menu in the layout detail header
    this.lastCheckByMod = {};

    // Keybindings (keys.json) — managed from each mod's detail view.
    this.keysData = {};
    this.keysLoadError = null; // keys.json unreadable/corrupt — surfaced in the mod detail
    this.keyFormMod = null; // mod name whose detail shows the add/edit form
    this.keyFormMode = "view"; // "view" | "add" | "edit"
    this.editingKey = null; // original { section, chord } while editing (move detection)
    this.keyFormError = null;
    this.confirmDeleteKey = null; // { section, chord } — inline confirm for removing a binding

    // Install/discover inputs are rebuilt when the Mod/Layout kind switches —
    // their placeholders depend on it and InputState fixes one at creation.
    this.wireInstallInputs();

    this.linkInput = InputState.new({ placeholder: "owner/repo, github.com/..., or herdr.dev/layouts/..." });
    this.linkInput.on("change", (_e, cx) => {
      this.linkUrl = this.linkInput.value();
      cx.notify();
    });
    this.linkInput.on("focus", (_e, cx) => { this.focusedInput = "link"; cx.notify(); });
    this.linkInput.on("blur", (_e, cx) => { if (this.focusedInput === "link") this.focusedInput = null; cx.notify(); });

    this.layoutLinkInput = InputState.new({ placeholder: "owner/repo, github.com/..., or herdr.dev/layouts/..." });
    this.layoutLinkInput.on("change", (_e, cx) => {
      this.layoutLinkUrl = this.layoutLinkInput.value();
      cx.notify();
    });
    this.layoutLinkInput.on("focus", (_e, cx) => { this.focusedInput = "layout-link"; cx.notify(); });
    this.layoutLinkInput.on("blur", (_e, cx) => { if (this.focusedInput === "layout-link") this.focusedInput = null; cx.notify(); });

    this.keySectionRaw = "";
    this.keyChordRaw = "";
    this.keyActionRaw = "";
    this.keySectionInput = InputState.new({ placeholder: "global · terminal · layout:<name> · mod:<name>" });
    this.keySectionInput.on("change", (_e, cx) => { this.keySectionRaw = this.keySectionInput.value(); cx.notify(); });
    this.keySectionInput.on("submit", (_e, cx) => this.onSaveKey(cx));
    this.keySectionInput.on("focus", (_e, cx) => { this.focusedInput = "key-section"; cx.notify(); });
    this.keySectionInput.on("blur", (_e, cx) => { if (this.focusedInput === "key-section") this.focusedInput = null; cx.notify(); });

    this.keyChordInput = InputState.new({ placeholder: "cmd-shift-k" });
    this.keyChordInput.on("change", (_e, cx) => { this.keyChordRaw = this.keyChordInput.value(); cx.notify(); });
    this.keyChordInput.on("submit", (_e, cx) => this.onSaveKey(cx));
    this.keyChordInput.on("focus", (_e, cx) => { this.focusedInput = "key-chord"; cx.notify(); });
    this.keyChordInput.on("blur", (_e, cx) => { if (this.focusedInput === "key-chord") this.focusedInput = null; cx.notify(); });

    this.keyActionInput = InputState.new({ placeholder: 'mod.open:modman · send:text · {"command": …}' });
    this.keyActionInput.on("change", (_e, cx) => { this.keyActionRaw = this.keyActionInput.value(); cx.notify(); });
    this.keyActionInput.on("submit", (_e, cx) => this.onSaveKey(cx));
    this.keyActionInput.on("focus", (_e, cx) => { this.focusedInput = "key-action"; cx.notify(); });
    this.keyActionInput.on("blur", (_e, cx) => { if (this.focusedInput === "key-action") this.focusedInput = null; cx.notify(); });

    if (checking()) return;

    this.runTask(cx, "Scanning mods…", async (cx) => {
      await cleanupTmpDir();
      await this.reload();
      // Handover from an Update All that ended in a Modman self-update: the old
      // build's task died at the hot reload, so it left its summary in state —
      // show it once, then clear it so it never reappears.
      const pending = this.state?.settings?.pendingUpdateSummary;
      if (pending && typeof pending.text === "string" && pending.text) {
        this.statusMessage = {
          level: pending.level === "warning" || pending.level === "error" ? pending.level : "success",
          text: pending.text,
        };
        this.state.settings.pendingUpdateSummary = null;
        try { await saveState(this.state); } catch { /* best effort */ }
      }
      await this.ensureSelfShortcut(cx);
      if (shouldAutoCheck(this.state, this.mods, undefined, this.layouts)) {
        this.busyLabel = "Auto-checking updates…";
        cx.notify();
        const [res, resLay] = await Promise.all([
          checkUpdatesForMods(this.mods, this.state),
          checkUpdatesForLayouts(this.layouts, this.state),
        ]);
        this.state.settings.lastAutoCheckAt = Date.now();
        await saveState(this.state);
        await this.reload();
        if (res.updatesFound + resLay.updatesFound > 0) {
          this.statusMessage = {
            level: "info",
            text: `Auto-check found ${res.updatesFound + resLay.updatesFound} update(s) available.`,
          };
        }
      }
    });
  }

  async close() {
    for (const inp of [this.installInput, this.discoverInput, this.linkInput, this.layoutLinkInput, this.keySectionInput, this.keyChordInput, this.keyActionInput]) {
      try { inp?.release(); } catch { }
    }
  }

  async reload() {
    const [res, agentSync, keys] = await Promise.all([scanAllMods(), getAgentSyncStatus(), loadKeysSafely()]);
    this.mods = res.mods;
    this.state = res.state;
    this.layouts = res.layouts ?? [];
    this.agentSyncEnabled = agentSync;
    this.keysData = keys.data;
    this.keysLoadError = keys.error;
    if (this.filterTab === "layouts") {
      const visibleLayouts = this.filteredLayouts();
      if (!visibleLayouts.some((l) => l.name === this.selectedLayoutName)) {
        this.selectedLayoutName = visibleLayouts[0]?.name ?? null;
      }
    } else {
      const visible = this.filteredMods();
      if (!visible.some((m) => m.name === this.selectedName)) {
        this.selectedName = visible[0]?.name ?? this.mods[0]?.name ?? null;
      }
    }
  }

  selfOpenChord() {
    // Herdr spells the platform modifier "cmd" on every platform (gpui-kit.d.ts):
    // a cmd-shift-x binding fires on Win+Shift+X on Windows, so macOS and Windows
    // share that spelling; only Linux keeps Ctrl+Shift+X.
    return window()?.platform === "linux" ? "ctrl-shift-x" : "cmd-shift-x";
  }

  /**
   * Register Modman's own global shortcut the first time it opens. Users who
   * copy the mod by hand (and skip the old "optional" keys.json merge) would
   * otherwise only find it through the command palette. Never clobbers: a chord
   * already bound to something else is reported and left alone, and the attempt
   * is recorded in state so a binding the user removes on purpose stays removed.
   */
  async ensureSelfShortcut(cx) {
    if (!this.state?.settings?.selfKeybindAt) {
      const chord = this.selfOpenChord();
      try {
        const plan = planSelfOpenBinding(this.keysData, { modName: "modman", chord });
        if (plan.action === "present") {
          this.markSelfShortcutAt();
        } else if (plan.action === "conflict") {
          this.markSelfShortcutAt();
          this.statusMessage = {
            level: "warning",
            text: `${chord} is already bound to ${formatKeyAction(plan.existing)} — open Modman from the Command Palette (search "Manage Mods") or add a binding in a mod's Keybindings card.`,
          };
        } else {
          const outcome = await this.mutateKeysFile(cx, (data) =>
            applyUpsertBinding(data, "global", chord, plan.binding)
          );
          this.keysData = outcome.data;
          this.markSelfShortcutAt();
          this.statusMessage = {
            level: "success",
            text: `Modman shortcut added: ${chord} — press it any time to open this window.`,
          };
        }
      } catch (err) {
        this.markSelfShortcutAt();
        this.statusMessage = {
          level: "warning",
          text: `Could not add the Modman shortcut automatically (${String(err?.message ?? err)}). Open it from the Command Palette (search "Manage Mods").`,
        };
      } finally {
        await saveState(this.state);
      }
      return;
    }
    await this.migrateLegacySelfChord(cx);
  }

  /**
   * One-time migration for installs that already ran the first-open registration:
   * early Windows builds auto-registered ctrl-shift-x, before selfOpenChord moved
   * to the Win-key spelling. Moves just that binding when it is still Modman's own
   * and the new chord is free — anything user-made stays untouched (and a removed
   * binding is never re-added).
   */
  async migrateLegacySelfChord(cx) {
    if (window()?.platform !== "windows") return;
    const legacy = LEGACY_WINDOWS_SELF_CHORD;
    const chord = this.selfOpenChord();
    const plan = planLegacySelfChordMigration(this.keysData, { modName: "modman", legacyChord: legacy, chord });
    if (plan.action !== "migrate") return;
    try {
      const outcome = await this.mutateKeysFile(cx, (data) =>
        applyUpsertBinding(applyRemoveBinding(data, "global", legacy).data, "global", chord, plan.binding)
      );
      this.keysData = outcome.data;
      this.statusMessage = {
        level: "success",
        text: `Modman shortcut updated for Windows: ${chord} (Win+Shift+X) now replaces ${legacy}.`,
      };
    } catch (err) {
      this.statusMessage = {
        level: "warning",
        text: `Could not update the Modman shortcut (${String(err?.message ?? err)}). The old binding still works.`,
      };
    }
  }

  markSelfShortcutAt() {
    if (this.state?.settings) this.state.settings.selfKeybindAt = Date.now();
  }

  runTask(cx, label, fn) {
    if (this.busy) return;
    this.busy = true;
    this.busyLabel = label;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await fn(cx);
      } catch (err) {
        this.statusMessage = {
          level: "error",
          text: String(err?.message ?? err ?? "Operation failed"),
        };
      } finally {
        this.busy = false;
        this.busyLabel = "";
        // An Update All that ended in a Modman self-update replaces this build:
        // the context is dead by the time the task winds down, and the throw
        // must not escape the finally.
        try { cx.notify(); } catch { /* build replaced itself */ }
      }
    });
  }

  filteredMods() {
    return this.mods.filter((m) => !(this.filterTab === "installed" && m.shipped));
  }

  filteredLayouts() {
    return this.layouts;
  }

  counts() {
    let installed = 0;
    let updates = 0;
    let disabled = 0;
    let inLayout = 0;
    for (const m of this.mods) {
      if (m.shipped) continue;
      installed += 1;
      if (!m.enabled) disabled += 1;
      // Update All targets available updates and missing baselines alike —
      // the badge counts the same set (parity with the layout side below).
      if ((m.hasUpdate || m.needsSync) && m.enabled) updates += 1;
      if (m.inActiveLayout) inLayout += 1;
    }
    // Tracked layouts with an available update or a missing baseline are part
    // of "Update All" too, so they count toward the same badge.
    for (const l of this.layouts) {
      if (!l.shipped && l.meta?.source && (l.hasUpdate || l.needsSync)) updates += 1;
    }
    return { installed, updates, disabled, inLayout, layouts: this.layouts.length };
  }

  onCheckAllUpdates(cx) {
    this.runTask(cx, "Checking updates…", async (cx) => {
      // Mods and layouts are probed concurrently; each side keeps its own
      // worker pool. Updates (Update All) remain sequential by design.
      const [res, resLay] = await Promise.all([
        checkUpdatesForMods(this.mods, this.state, (name, i, total) => {
          this.busyLabel = `Checking ${name} (${i}/${total})…`;
          cx.notify();
        }),
        checkUpdatesForLayouts(this.layouts, this.state, (name, i, total) => {
          this.busyLabel = `Checking layout ${name} (${i}/${total})…`;
          cx.notify();
        }),
      ]);
      await this.reload();
      const errors = res.errors.length + resLay.errors.length;
      this.statusMessage = {
        level: errors > 0 ? "warning" : "info",
        text: `Checked ${res.checked} mod(s) and ${resLay.checked} layout(s): ${res.updatesFound + resLay.updatesFound} update(s) available` +
          (errors > 0 ? `, ${errors} error(s) — ${(res.errors[0] ?? resLay.errors[0])?.error}` : "."),
      };
    });
  }

  onUpdateAll(cx) {
    this.runTask(cx, "Updating…", async (cx) => {
      const res = await updateAllMods(this.mods, this.state, (name, i, total) => {
        this.busyLabel = `Updating ${name} (${i}/${total})…`;
        cx.notify();
      });
      // Layouts are part of "update all" too: tracked layouts with an available
      // update or a missing baseline get synced in the same pass.
      const layRes = await syncAllLayoutsWithUpdates(this.layouts, this.state, (name, i, total) => {
        this.busyLabel = `Syncing layout ${name} (${i}/${total})…`;
        cx.notify();
      });
      await this.reload();
      const parts = [`Updated ${res.updated.length}`];
      if (layRes.total > 0) {
        parts.push(`synced ${layRes.synced}/${layRes.total} layout${layRes.total === 1 ? "" : "s"}`);
      }
      if (res.skippedModified.length > 0) {
        parts.push(`skipped ${res.skippedModified.length} modified (${res.skippedModified.map((s) => s.name).join(", ")})`);
      }
      const failCount = res.failed.length + layRes.failed.length;
      if (failCount > 0) {
        parts.push(`${failCount} failed`);
      }
      const summary = {
        level: failCount > 0 || res.skippedModified.length > 0 ? "warning" : "success",
        text: parts.join(" · "),
      };
      // Modman itself updates LAST, as a handover: swapping mods/modman
      // hot-reloads the mod, and this task's cx dies at its next use — which
      // would strand whatever ran after it. So the summary goes to state first
      // (host-level write, survives the reload), the toast fires, and the NEW
      // build's init picks the summary up and clears it.
      const selfMod = this.mods.find((m) => m.isSelf && m.enabled && !m.shipped && (m.hasUpdate || m.needsSync));
      if (selfMod) {
        this.state.settings.pendingUpdateSummary = {
          ...summary,
          text: `${summary.text} · Modman itself is updating — this window reloads with the new version.`,
        };
        await saveState(this.state);
        notify({
          title: "Modman Update All",
          body: "Updating Modman itself — the window reloads with the new version.",
          level: "info",
        });
        let selfRes;
        try {
          selfRes = await updateMod(selfMod.name, this.state, { force: false });
        } catch (err) {
          selfRes = { ok: false, error: String(err?.message ?? err) };
        }
        if (selfRes.ok) {
          return; // the hot reload takes over from here — no more cx use
        }
        // No swap happened: take the handover back and report inline instead.
        this.state.settings.pendingUpdateSummary = null;
        await saveState(this.state);
        this.statusMessage = {
          level: "warning",
          text: selfRes.needsForce
            ? `${summary.text} · Modman's own update was skipped (local edits — use Force Update on its card).`
            : `${summary.text} · Modman's own update failed: ${String(selfRes.error ?? "unknown error")}`,
        };
        return;
      }
      this.statusMessage = summary;
    });
  }

  onCheckSingleUpdate(cx, mod) {
    this.runTask(cx, `Checking ${mod.name}…`, async (cx) => {
      const res = await checkUpdatesForMods([mod], this.state);
      await this.reload();
      if (res.errors.length > 0) {
        this.statusMessage = { level: "error", text: res.errors[0].error };
      } else {
        this.statusMessage = {
          level: res.updatesFound > 0 ? "info" : "success",
          text: res.updatesFound > 0 ? `Update available for "${mod.name}".` : `"${mod.name}" is up to date.`,
        };
      }
    });
  }

  onUpdateSingle(cx, mod, force = false) {
    this.runTask(cx, `Updating ${mod.name}…`, async (cx) => {
      const res = await updateMod(mod.name, this.state, { force });
      if (res.needsForce) {
        this.pendingForceUpdate = { name: mod.name, modifiedFiles: res.modifiedFiles };
        this.statusMessage = {
          level: "warning",
          text: `"${mod.name}" has local edits. Review modified files and confirm Force Update if desired.`,
        };
        return;
      }
      this.pendingForceUpdate = null;
      await this.reload();
      if (!res.ok) {
        this.statusMessage = { level: "error", text: res.error };
      } else {
        const note = healthNote(res.health);
        this.statusMessage = {
          level: "success",
          text: `Updated "${mod.name}" to ${shortSha(res.sha)}.${note ? ` ${note}` : ""}`,
        };
      }
    });
  }

  onRollback(cx, mod) {
    this.runTask(cx, `Rolling back ${mod.name}…`, async (cx) => {
      const res = await rollbackMod(mod.name, this.state);
      this.pendingForceUpdate = null;
      await this.reload();
      const rollbackNote = res.ok ? healthNote(res.health) : "";
      this.statusMessage = {
        level: res.ok ? "info" : "warning",
        text: res.ok
          ? `Rolled back "${mod.name}" to backup.${rollbackNote ? ` ${rollbackNote}` : ""}`
          : `Rolled back "${mod.name}", check warning: ${res.health.output}`,
      };
    });
  }

  onRestoreModBackup(cx, mod, entry) {
    this.runTask(cx, `Restoring ${mod.name}…`, async (cx) => {
      const res = await restoreModBackup(mod.name, entry, this.state);
      this.pendingModBackupDelete = null;
      await this.reload();
      const shaNote = entry?.sha ? ` (${shortSha(entry.sha)})` : "";
      const restoreCheckNote = res.ok ? healthNote(res.health) : "";
      this.statusMessage = {
        level: res.ok ? "success" : "warning",
        text: res.ok
          ? `Restored "${mod.name}" from backup${shaNote}.${restoreCheckNote ? ` ${restoreCheckNote}` : ""}`
          : `Restored "${mod.name}", check warning: ${res.health.output}`,
      };
    });
  }

  onDeleteModBackup(cx, mod, entry) {
    this.runTask(cx, "Deleting backup…", async (cx) => {
      await deleteModBackup(mod.name, entry);
      this.pendingModBackupDelete = null;
      await this.reload();
      this.statusMessage = { level: "info", text: `Deleted a backup of "${mod.name}".` };
    });
  }

  onToggleEnabled(cx, mod) {
    // Membership toggle: ON = referenced by the current layout. Enabling a
    // globally disabled mod restores its files first, then adds it to the
    // current layout automatically.
    const willRemove = Boolean(mod.inActiveLayout);
    this.runTask(cx, `${willRemove ? "Removing" : "Adding"} ${mod.name}…`, async (cx) => {
      let detail = "";
      if (willRemove) {
        await removeModFromCurrentLayout(mod.name, this.state);
      } else if (!mod.enabled) {
        const res = await enableMod(mod.name, this.state);
        const added = await addModToCurrentLayout(mod.name, this.state);
        detail = added.changed ? ` Added to layout "${added.layout}".` : "";
        const enableNote = healthNote(res.health);
        if (enableNote) detail += ` ${enableNote}`;
      } else {
        await addModToCurrentLayout(mod.name, this.state);
      }
      await this.reload();
      this.selectedName = mod.name;
      this.statusMessage = {
        level: "success",
        text: willRemove
          ? `Removed "${mod.name}" from the current layout. Files stay installed.`
          : `Enabled "${mod.name}".${detail}`,
      };
    });
  }

  onDeleteConfirmed(cx) {
    const req = this.confirmDelete;
    if (!req) return;
    this.runTask(cx, req.isSelf ? "Uninstalling Modman…" : `Deleting ${req.name}…`, async (cx) => {
      const res = await deleteMod(req.name, this.state, {
        cleanRefs: req.cleanRefs,
        removeData: req.removeData ?? true,
      });
      this.confirmDelete = null;
      if (res.isSelf) {
        closeOverlay(props()?.overlay);
        return;
      }
      await this.reload();
      this.statusMessage = {
        level: res.unsafeLayouts.length > 0 ? "warning" : "info",
        text: res.unsafeLayouts.length > 0
          ? `Deleted "${req.name}". Manual layout check needed: ${res.unsafeLayouts.join("; ")}`
          : `Deleted "${req.name}".`,
      };
    });
  }

  onCheckHealth(cx, mod) {
    this.runTask(cx, `Checking ${mod.name}…`, async (cx) => {
      const res = await checkModHealth(mod.path);
      this.lastCheckByMod[mod.name] = { ...res, at: Date.now() };
      this.statusMessage = {
        level: res.ok ? "success" : "error",
        text: res.ok ? `${mod.name}: ${res.output}` : `${mod.name} check failed: ${res.output}`,
      };
    });
  }

  onAdoptGit(cx, mod) {
    this.runTask(cx, `Linking ${mod.name}…`, async (cx) => {
      await adoptDetectedGit(mod.name, mod.detectedGit, this.state);
      await this.reload();
      this.statusMessage = { level: "success", text: `Adopted Git source for "${mod.name}".` };
    });
  }

  onLinkSource(cx, mod) {
    const raw = this.linkUrl.trim();
    if (!raw) return;
    this.runTask(cx, `Linking ${mod.name}…`, async (cx) => {
      const res = await linkModSource(mod.name, raw, this.state);
      this.linkUrl = "";
      this.linkInput.set_value("");
      await this.reload();
      this.statusMessage = res.needsSync
        ? {
          level: "info",
          text: `Linked "${mod.name}" — click "Sync Latest" to align with upstream (${shortSha(res.meta?.remoteSha)}).`,
        }
        : { level: "success", text: `Linked "${mod.name}" to ${raw}.` };
    });
  }

  onUnlinkSource(cx, mod) {
    this.runTask(cx, `Unlinking ${mod.name}…`, async (cx) => {
      await unlinkModSource(mod.name, this.state);
      await this.reload();
      this.statusMessage = { level: "info", text: `Unlinked source for "${mod.name}".` };
    });
  }

  onLinkLayoutSource(cx, layout) {
    const raw = this.layoutLinkUrl.trim();
    if (!raw) return;
    this.runTask(cx, `Linking ${layout.name}…`, async (cx) => {
      const res = await linkLayoutSource(layout.name, raw, this.state);
      this.layoutLinkUrl = "";
      this.layoutLinkInput.set_value("");
      await this.reload();
      this.statusMessage = res.needsSync
        ? {
          level: "info",
          text: `Linked layout "${layout.name}" — click "Sync Latest" to align with upstream${res.meta?.remoteSha ? ` (${shortSha(res.meta.remoteSha)})` : ""}.`,
        }
        : { level: "success", text: `Linked layout "${layout.name}" to ${raw} — already up to date.` };
    });
  }

  onUnlinkLayoutSource(cx, layout) {
    this.runTask(cx, `Unlinking ${layout.name}…`, async (cx) => {
      await unlinkLayoutSource(layout.name, this.state);
      await this.reload();
      this.statusMessage = { level: "info", text: `Unlinked source for "${layout.name}".` };
    });
  }

  onSyncLayout(cx, layout) {
    this.runTask(cx, `Syncing ${layout.name}…`, async (cx) => {
      await syncLayoutSource(layout.name, this.state);
      await this.reload();
      this.statusMessage = { level: "success", text: `Synced "${layout.name}" from upstream.` };
    });
  }

  onCheckSingleLayoutUpdate(cx, layout) {
    this.runTask(cx, `Checking ${layout.name}…`, async (cx) => {
      const res = await checkUpdatesForLayouts([layout], this.state);
      await this.reload();
      if (res.errors.length > 0) {
        this.statusMessage = { level: "error", text: res.errors[0].error };
      } else {
        this.statusMessage = {
          level: res.updatesFound > 0 ? "info" : "success",
          text: res.updatesFound > 0 ? `Update available for layout "${layout.name}".` : `Layout "${layout.name}" is up to date.`,
        };
      }
    });
  }

  onRestoreLayoutBackup(cx, layout, backup) {
    this.runTask(cx, `Restoring ${layout.name}…`, async (cx) => {
      await restoreLayoutBackup(layout.name, backup.fileName, this.state);
      this.pendingBackupDelete = null;
      await this.reload();
      this.statusMessage = {
        level: "success",
        text: `Restored "${layout.name}" from ${backup.fileName}. The previous file was backed up.`,
      };
    });
  }

  onDeleteLayoutBackup(cx, layout, backup) {
    this.runTask(cx, "Deleting backup…", async (cx) => {
      await deleteLayoutBackup(backup.fileName);
      this.pendingBackupDelete = null;
      await this.reload();
      this.statusMessage = { level: "info", text: `Deleted backup ${backup.fileName}.` };
    });
  }

  renderBackupRow(t, layout, backup) {
    const pending =
      this.pendingBackupDelete?.layoutName === layout.name &&
      this.pendingBackupDelete?.fileName === backup.fileName;
    const when = new Date(backup.ts);
    const label = Number.isNaN(when.getTime())
      ? String(backup.fileName)
      : `${when.toLocaleDateString()} · ${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const controls = pending
      ? [
        div().text_size(11).text_color(t.muted).child("Delete this backup?"),
        this.btn(t, `mm-lay-bk-cancel-${backup.fileName}`, "Cancel", (_e, cx) => {
          this.pendingBackupDelete = null;
          cx.notify();
        }),
        this.btn(
          t,
          `mm-lay-bk-confirm-${backup.fileName}`,
          "Delete",
          (_e, cx) => this.onDeleteLayoutBackup(cx, layout, backup),
          { danger: true, disabled: this.busy }
        ),
      ]
      : [
        backup.corrupt
          ? null
          : this.btn(
            t,
            `mm-lay-bk-restore-${backup.fileName}`,
            "Restore",
            (_e, cx) => this.onRestoreLayoutBackup(cx, layout, backup),
            {
              disabled: this.busy,
              tooltip: "Replace the live layout file with this snapshot (the current file is backed up first)",
            }
          ),
        this.btn(
          t,
          `mm-lay-bk-delete-${backup.fileName}`,
          "Delete",
          (_e, cx) => {
            this.pendingBackupDelete = { layoutName: layout.name, fileName: backup.fileName };
            cx.notify();
          },
          { disabled: this.busy }
        ),
      ].filter(Boolean);
    return h_flex()
      .id(`mm-lay-backup-${backup.fileName}`)
      .gap(8)
      .items_center()
      .child(div().flex_none().text_size(11).text_color(t.muted).child(label))
      .when(backup.corrupt, (el) => el.child(this.badge(t, "Corrupt", t.ansi3 ?? t.done)))
      .child(div().flex_1().min_w(0))
      .children(controls);
  }

  // One row in the mod detail's Backups card — mirrors renderBackupRow for layouts.
  renderModBackupRow(t, mod, entry) {
    const key = entry.dirName ?? "__legacy__";
    const pending =
      this.pendingModBackupDelete?.name === mod.name &&
      this.pendingModBackupDelete?.key === key;
    const when = new Date(entry.ts);
    const label = !entry.ts || Number.isNaN(when.getTime())
      ? "Previous version"
      : `${when.toLocaleDateString()} · ${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    // Snapshot dirs carry a 7-hex label (the backed-up version's short SHA);
    // legacy/local entries show no SHA chip.
    const shaText = entry.kind === "snapshot" && /^[0-9a-f]{7}$/.test(entry.label) ? entry.label : null;
    const controls = pending
      ? [
        div().text_size(11).text_color(t.muted).child("Delete this backup?"),
        this.btn(t, `mm-mod-bk-cancel-${key}`, "Cancel", (_e, cx) => {
          this.pendingModBackupDelete = null;
          cx.notify();
        }),
        this.btn(
          t,
          `mm-mod-bk-confirm-${key}`,
          "Delete",
          (_e, cx) => this.onDeleteModBackup(cx, mod, entry),
          { danger: true, disabled: this.busy }
        ),
      ]
      : [
        this.btn(
          t,
          `mm-mod-bk-restore-${key}`,
          "Restore",
          (_e, cx) => this.onRestoreModBackup(cx, mod, entry),
          {
            disabled: this.busy,
            tooltip: "Replace the installed mod files with this snapshot (no undo)",
          }
        ),
        this.btn(
          t,
          `mm-mod-bk-delete-${key}`,
          "Delete",
          (_e, cx) => {
            this.pendingModBackupDelete = { name: mod.name, key };
            cx.notify();
          },
          { disabled: this.busy }
        ),
      ];
    return h_flex()
      .id(`mm-mod-backup-${key}`)
      .gap(8)
      .items_center()
      .child(div().flex_none().text_size(11).text_color(t.muted).child(label))
      .when(Boolean(shaText), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(`@ ${shaText}`)))
      .child(div().flex_1().min_w(0))
      .children(controls);
  }

  onInstall(cx, rawOverride = null, chosenSubpath = null) {
    const raw = (rawOverride ?? this.installUrl).trim();
    if (!raw) return;
    this.runTask(cx, "Installing mod…", async (cx) => {
      const res = await installModFromSource(raw, this.state, {
        chosenSubpath,
        mergeKeys: this.installMergeKeys,
      });
      if (res.needsChoice) {
        this.installCandidates = { raw, source: res.source, candidates: res.candidates, kind: "mod" };
        this.statusMessage = {
          level: "info",
          text: `Repository contains ${res.candidates.length} mods. Choose one to install.`,
        };
        return;
      }
      this.installCandidates = null;
      this.installUrl = "";
      this.installInput.set_value("");
      this.filterTab = "installed";
      await this.reload();
      this.selectedName = res.name;
      this.statusMessage = {
        level: "success",
        text: `Installed "${res.name}"` +
          (res.keyConflicts?.length ? ` (${res.keyConflicts.length} key conflict(s) skipped)` : "") +
          (res.hasRecipe ? " (see RECIPE.md for layout/dependency notes)" : "."),
      };
    });
  }

  onInstallLayout(cx, rawOverride = null, chosenSubpath = null) {
    const raw = (rawOverride ?? this.installUrl).trim();
    if (!raw) return;
    this.runTask(cx, "Installing layout…", async (cx) => {
      const res = await installLayoutFromSource(raw, this.state, { chosenSubpath });

      if (res.needsChoice) {
        this.installCandidates = { raw, source: res.source, candidates: res.candidates, kind: "layout" };
        this.statusMessage = {
          level: "info",
          text: `Repository contains ${res.candidates.length} layouts. Choose one to install.`,
        };
        return;
      }

      // Single layout — installed with its git source recorded for update checks.
      this.installCandidates = null;
      this.installUrl = "";
      this.installInput.set_value("");
      this.filterTab = "layouts";
      await this.reload();
      this.selectedLayoutName = res.name;
      this.statusMessage = {
        level: "success",
        text: `Installed layout "${res.name}" — git source recorded for update checks` +
          (res.viaApi ? " (via GitHub API)" : "."),
      };
    });
  }

  onOpenFolder(cx, mod) {
    cx.spawn(async (cx) => {
      try {
        await openFolderInOS(mod.path);
      } catch (err) {
        this.statusMessage = { level: "error", text: String(err?.message ?? err) };
        cx.notify();
      }
    });
  }

  onToggleAutoCheck(cx) {
    const next = this.state?.settings?.autoCheck === false;
    this.runTask(cx, "Saving setting…", async (cx) => {
      await setAutoCheck(next, this.state);
      this.statusMessage = {
        level: "info",
        text: `Startup auto-check ${next ? "enabled (1h cooldown)" : "disabled"}.`,
      };
    });
  }

  onToggleAgentSync(cx) {
    const next = !this.agentSyncEnabled;
    this.runTask(cx, "Updating AGENTS.local.md…", async (cx) => {
      this.agentSyncEnabled = await setAgentSync(next);
      this.statusMessage = {
        level: "info",
        text: this.agentSyncEnabled
          ? "Agent Sync enabled in ~/.config/herdr-app/AGENTS.local.md."
          : "Agent Sync rule removed from ~/.config/herdr-app/AGENTS.local.md.",
      };
    });
  }

  onDiscover(cx) {
    const kind = this.installKind === "layout" ? "layout" : "mod";
    const topic = kind === "layout" ? "herdr-layout" : "herdr-mod";
    this.discoverPage = 1;
    this.discoverLoadingMore = false;
    this.runTask(cx, `Searching GitHub topic:${topic}…`, async (cx) => {
      const page = await discoverCommunityMods(this.discoverQuery, kind, { page: 1, perPage: 20 });
      this.discoverResults = page.repos;
      this.discoverTotal = page.totalCount;
      this.discoverPage = page.page;
      this.statusMessage = {
        level: "info",
        text: page.repos.length === 0
          ? "No repositories matched your filter."
          : `Showing ${page.repos.length} of ${page.totalCount} community ${kind} repository(ies).`,
      };
    });
  }

  onDiscoverMore(cx) {
    if (this.discoverLoadingMore || !this.discoverResults || !this.discoverTotal) return;
    if (this.discoverResults.length >= this.discoverTotal) return;
    const kind = this.installKind === "layout" ? "layout" : "mod";
    this.discoverLoadingMore = true;
    this.runTask(cx, `Loading more community ${kind}…`, async (cx) => {
      try {
        const res = await discoverCommunityMods(this.discoverQuery, kind, {
          page: this.discoverPage + 1,
          perPage: 20,
        });
        const seen = new Set(this.discoverResults.map((r) => r.fullName));
        this.discoverResults = [
          ...this.discoverResults,
          ...res.repos.filter((r) => !seen.has(r.fullName)),
        ];
        this.discoverTotal = res.totalCount;
        this.discoverPage = res.page;
        this.statusMessage = {
          level: "info",
          text: `Showing ${this.discoverResults.length} of ${this.discoverTotal} community ${kind} repository(ies).`,
        };
      }
      finally {
        this.discoverLoadingMore = false;
      }
    });
  }

  btn(t, id, label, onClick, { primary = false, danger = false, disabled = false, tooltip = null } = {}) {
    const bg = danger
      ? (t.ansi1 ?? t.blocked)
      : primary
        ? t.solid
        : (t.raised ?? t.surface);
    const fg = danger
      ? (t.solid_foreground ?? t.foreground)
      : primary
        ? t.solid_foreground
        : t.foreground;
    const borderCol = danger
      ? (t.ansi1 ?? t.blocked)
      : primary
        ? t.solid
        : (t.input ?? t.border);

    return h_flex()
      .id(id)
      .h(26)
      .px(10)
      .items_center()
      .justify_center()
      .rounded(6)
      .border_1()
      .border_color(borderCol)
      .bg(bg)
      .text_color(disabled ? t.dim : fg)
      .text_size(11.5)
      .font_medium()
      .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
      .when(!disabled, (el) =>
        el.cursor_pointer().hover((s) => s.opacity(0.86)).on_click(onClick)
      )
      .when(disabled, (el) => el.opacity(0.5))
      .child(label);
  }

  badge(t, text, color, bg = null) {
    return h_flex()
      .px(6)
      .h(17)
      .items_center()
      .rounded(4)
      .bg(bg ?? (t.hover ?? t.surface))
      .text_size(10)
      .font_medium()
      .text_color(color)
      .child(text);
  }

  renderHeader(t, counts) {
    const overlayId = props()?.overlay;
    return h_flex()
      .h(46)
      .flex_none()
      .px(14)
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(div().text_size(14.5).font_semibold().text_color(t.foreground).child("Modman"))
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(`${counts.inLayout} in layout · ${counts.updates} updates · ${counts.disabled} disabled`)
          )
      )
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            this.btn(t, "mm-check-all", "Check Updates", (_e, cx) => this.onCheckAllUpdates(cx), {
              disabled: this.busy,
              tooltip: "Check tracked repositories for new commits",
            })
          )
          .child(
            this.btn(
              t,
              "mm-update-all",
              counts.updates > 0 ? `Update All (${counts.updates})` : "Update All",
              (_e, cx) => this.onUpdateAll(cx),
              {
                primary: counts.updates > 0,
                disabled: this.busy || counts.updates === 0,
                tooltip: "Update all enabled mods with upstream changes and sync tracked layouts",
              }
            )
          )
          .when(Boolean(overlayId), (el) =>
            el.child(
              h_flex()
                .id("mm-close")
                .w(26)
                .h(26)
                .items_center()
                .justify_center()
                .rounded(6)
                .cursor_pointer()
                .text_size(14)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click(() => closeOverlay(overlayId))
                .child("×")
            )
          )
      );
  }

  // ---- Keybindings (keys.json) -------------------------------------------

  /**
   * Read keys.json fresh, apply a pure mutation, commit it with CAS protection
   * (the write is rejected if the file changed since the read) and verify Herdr
   * accepted it. A concurrent edit makes the cycle retry against fresh content
   * instead of being silently clobbered. Herdr re-reads the file live and writes
   * keys.error when it rejects one; on rejection the previous content is restored
   * exactly. `mutate` may throw a user-facing Error (conflict / missing binding).
   */
  async mutateKeysFile(cx, mutate) {
    const errorBefore = await readKeysError();
    let fresh = null;
    let outcome = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fresh = await readKeysFile(); // throws on a corrupt file — never overwrite blindly
      outcome = mutate(fresh.data);
      try {
        await writeKeysFileCas(outcome.data, fresh.raw);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err; // stale snapshot — retry the cycle against fresh content
      }
    }
    if (lastErr) {
      throw new Error(`keys.json kept changing on disk while saving — the change was not applied (${String(lastErr?.message ?? lastErr)}).`);
    }
    await cx.sleep(600); // let Herdr's live watcher re-read keys.json
    const errorAfter = await readKeysError();
    if (errorAfter !== null && errorAfter !== errorBefore) {
      await restoreKeysRaw(fresh.raw); // put back exactly what was there before
      throw new Error(`Herdr rejected the change and restored the previous keys.json: ${String(errorAfter).trim()}`);
    }
    return outcome;
  }

  onAddKey(cx, modName = null) {
    this.keyFormMode = "add";
    this.keyFormMod = modName;
    this.editingKey = null;
    this.keyFormError = null;
    this.confirmDeleteKey = null;
    // New bindings default to the layout currently showing — a scoped key is
    // usually meant for the workspace you're in — falling back to the mod's
    // own section when no active layout is known.
    const activeLayout = this.layouts.find((l) => l.isActive);
    const defaultSection = activeLayout ? `layout:${activeLayout.name}` : modName ? `mod:${modName}` : "";
    for (const [inp, field] of [[this.keySectionInput, "keySectionRaw"], [this.keyChordInput, "keyChordRaw"], [this.keyActionInput, "keyActionRaw"]]) {
      const value = field === "keySectionRaw" ? defaultSection : "";
      inp.set_value(value);
      this[field] = value;
    }
    this.keySectionInput.focus();
    cx.notify();
  }

  onEditKey(cx, binding, modName = null) {
    const action = findBinding(this.keysData, binding.section, binding.chord);
    if (action === null) return; // stale selection — nothing to edit
    this.keyFormMode = "edit";
    this.keyFormMod = modName;
    this.editingKey = { section: binding.section, chord: binding.chord };
    this.keyFormError = null;
    this.confirmDeleteKey = null;
    const actionText = typeof action === "string" ? action : JSON.stringify(action);
    this.keySectionInput.set_value(binding.section);
    this.keySectionRaw = binding.section;
    this.keyChordInput.set_value(binding.chord);
    this.keyChordRaw = binding.chord;
    this.keyActionInput.set_value(actionText);
    this.keyActionRaw = actionText;
    this.keySectionInput.focus();
    cx.notify();
  }

  onCancelKeyForm(cx) {
    this.keyFormMode = "view";
    this.keyFormMod = null;
    this.editingKey = null;
    this.keyFormError = null;
    cx.notify();
  }

  onSaveKey(cx) {
    if (this.keyFormMode === "view") return;
    const mode = this.keyFormMode;
    const editing = mode === "edit" ? this.editingKey : null;
    this.runTask(cx, mode === "add" ? "Adding keybinding…" : "Saving keybinding…", async (cx) => {
      const known = {
        layouts: new Set(this.layouts.map((l) => l.name)),
        mods: new Set(this.mods.map((m) => m.name)),
        existing: new Set(Object.keys(this.keysData ?? {})),
      };
      const sec = parseSectionInput(this.keySectionRaw, known);
      if (!sec.ok) { this.keyFormError = sec.error; return; }
      const chord = parseChordInput(this.keyChordRaw);
      if (!chord.ok) { this.keyFormError = chord.error; return; }
      const action = parseActionInput(this.keyActionRaw);
      if (!action.ok) { this.keyFormError = action.error; return; }
      this.keyFormError = null;

      const moved = Boolean(editing && (editing.section !== sec.section || editing.chord !== chord.chord));
      let saved;
      try {
        saved = await this.mutateKeysFile(cx, (freshData) => {
          // Conflict gate: the target slot must be free — or be exactly the
          // binding being edited. The same chord in OTHER sections is legal by
          // design (the more specific section wins), so it only earns a note.
          const existing = findBinding(freshData, sec.section, chord.chord);
          const sameSlotAsEdited = editing && editing.section === sec.section && editing.chord === chord.chord;
          if (existing !== null && !sameSlotAsEdited) {
            throw new Error(`"${chord.chord}" is already registered in ${sec.section} — edit that binding or choose another key.`);
          }
          let data = freshData;
          if (moved) data = applyRemoveBinding(data, editing.section, editing.chord).data; // free the old slot first
          const cross = findChordConflicts(data, sec.section, chord.chord);
          const up = applyUpsertBinding(data, sec.section, chord.chord, action.action);
          return { ...up, cross };
        });
      } catch (err) {
        this.keyFormError = String(err?.message ?? err); // stay in the form with the error inline
        return;
      }

      this.keyFormMode = "view";
      this.keyFormMod = null;
      this.editingKey = null;
      await this.reload();
      const verb = moved ? "Moved" : editing ? "Updated" : saved.created ? "Added" : "Updated";
      const crossNote = saved.cross.length > 0
        ? ` Note: also registered in ${saved.cross.map((c) => c.section).join(", ")} — the more specific section wins.`
        : "";
      this.statusMessage = { level: "success", text: `${verb} "${chord.chord}" → ${formatKeyAction(action.action)} in ${sec.section}.${crossNote}` };
    });
  }

  onDeleteKeyConfirmed(cx) {
    const req = this.confirmDeleteKey;
    if (!req) return;
    this.runTask(cx, `Removing ${req.chord}…`, async (cx) => {
      try {
        await this.mutateKeysFile(cx, (freshData) => {
          // Removal gate: the binding must still exist at save time.
          if (findBinding(freshData, req.section, req.chord) === null) {
            throw new Error(`"${req.chord}" is no longer registered in ${req.section} — it was already removed.`);
          }
          return applyRemoveBinding(freshData, req.section, req.chord);
        });
      } catch (err) {
        this.confirmDeleteKey = null;
        await this.reload();
        this.statusMessage = { level: "error", text: String(err?.message ?? err) };
        return;
      }
      this.confirmDeleteKey = null;
      await this.reload();
      this.statusMessage = { level: "info", text: `Removed "${req.chord}" from ${req.section}.` };
    });
  }

  onOpenKeysFolder(cx) {
    cx.spawn(async (cx) => {
      try {
        await openFolderInOS(parentDir(keysPath()));
      } catch (err) {
        this.statusMessage = { level: "error", text: String(err?.message ?? err) };
        cx.notify();
      }
    });
  }

  /**
   * Bindings that belong to this mod: its own "mod:<name>" section plus any
   * binding elsewhere whose action invokes it (scan-time references).
   */
  bindingsForMod(mod) {
    const out = [];
    const seen = new Set();
    const push = (section, chord, action) => {
      const k = `${section}\u0000${chord}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ section, chord, action });
    };
    const ownSection = `mod:${mod.name}`;
    const own = this.keysData?.[ownSection];
    if (own && typeof own === "object") {
      for (const [chord, action] of Object.entries(own)) push(ownSection, chord, action);
    }
    for (const k of mod.references?.keys ?? []) push(k.section, k.chord, k.action);
    return out;
  }

  renderModKeysCard(t, mod) {
    const bindings = this.bindingsForMod(mod);
    const body = [];

    if (this.keysLoadError) {
      body.push(
        div()
          .text_size(11)
          .text_color(t.ansi3 ?? t.done)
          .child(`keys.json could not be read — bindings cannot be edited: ${this.keysLoadError}`)
      );
    }

    bindings.forEach((b, i) => {
      const pending = this.confirmDeleteKey?.section === b.section && this.confirmDeleteKey?.chord === b.chord;
      if (pending) {
        body.push(
          h_flex()
            .gap(6)
            .items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(`Remove "${b.chord}" from ${b.section}?`))
            .child(this.btn(t, `mm-modkey-cancel-${i}`, "Cancel", (_e, cx) => { this.confirmDeleteKey = null; cx.notify(); }))
            .child(this.btn(t, `mm-modkey-confirm-${i}`, "Delete", (_e, cx) => this.onDeleteKeyConfirmed(cx), { danger: true, disabled: this.busy }))
        );
        return;
      }
      body.push(
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_none().text_size(11.5).font_semibold().text_color(t.foreground).child(b.chord))
          .child(this.badge(t, b.section, t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(formatKeyAction(b.action)))
          .child(this.btn(t, `mm-modkey-edit-${i}`, "Edit", (_e, cx) => this.onEditKey(cx, b, mod.name), { disabled: this.busy }))
          .child(this.btn(t, `mm-modkey-del-${i}`, "Delete", (_e, cx) => { this.confirmDeleteKey = { section: b.section, chord: b.chord }; cx.notify(); }, { danger: true, disabled: this.busy }))
      );
    });

    if (bindings.length === 0 && !this.keysLoadError) {
      body.push(div().text_size(11).text_color(t.dim).child("No keybindings invoke this mod yet."));
    }

    return this.renderSectionCard(
      t,
      "Keybindings",
      [
        ...body,
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Sections apply live — terminal over layout:<name> over global."))
          .child(
            this.textLink(t, "mm-modkey-open-path", `${keysPath()} ↗`, (_e, cx) => this.onOpenKeysFolder(cx), {
              dim: true,
              truncate: true,
              tooltip: "Open the Herdr config folder in file manager",
            })
          ),
      ],
      this.btn(t, "mm-modkey-add", "+ Add Binding", (_e, cx) => this.onAddKey(cx, mod.name), { disabled: this.busy })
    );
  }

  renderKeyForm(t) {
    const editing = this.keyFormMode === "edit" && this.editingKey;
    const chordCheck = parseChordInput(this.keyChordRaw);
    const normalizedHint =
      chordCheck.ok && this.keyChordRaw.trim().toLowerCase() !== chordCheck.chord ? `→ ${chordCheck.chord}` : null;

    const field = (state, focusedId) =>
      Input.new(state)
        .w(380)
        .h(26)
        .px(8)
        .rounded(6)
        .border_1()
        .border_color(this.focusedInput === focusedId ? t.accent : t.input)
        .bg(t.background)
        .text_size(11.5)
        .text_color(t.foreground);

    return v_flex()
      .id("mm-key-form")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .p(14)
      .gap(12)
      .overflow_y_scrollbar()
      .child(
        h_flex().items_center().justify_between()
          .child(div().text_size(13.5).font_semibold().child(`${editing ? `Edit ${this.editingKey.chord}` : "Add Keybinding"}${this.keyFormMod ? ` · ${this.keyFormMod}` : ""}`))
          .child(this.textLink(t, "mm-key-form-cancel", "Cancel", (_e, cx) => this.onCancelKeyForm(cx)))
      )
      .child(div().text_size(11).font_medium().text_color(t.muted).child("Section"))
      .child(field(this.keySectionInput, "key-section"))
      .child(div().text_size(10.5).text_color(t.dim).child("global · terminal · layout:<name> (while that layout shows) · mod:<name>"))
      .child(div().text_size(11).font_medium().text_color(t.muted).child("Key"))
      .child(field(this.keyChordInput, "key-chord"))
      .when(Boolean(normalizedHint), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(normalizedHint)))
      .when(chordCheck.ok && Boolean(chordCheck.warning), (el) =>
        el.child(div().text_size(10.5).text_color(t.ansi3 ?? t.done).child(`⚠ ${chordCheck.warning}`))
      )
      .child(div().text_size(11).font_medium().text_color(t.muted).child("Action"))
      .child(field(this.keyActionInput, "key-action"))
      .child(div().text_size(10.5).text_color(t.dim).child('String ("mod.open:modman", "send:text") or JSON object ({"command": …, "args": …})'))
      .when(Boolean(this.keyFormError), (el) =>
        el.child(div().text_size(11).text_color(t.ansi1 ?? t.blocked).child(this.keyFormError))
      )
      .child(
        h_flex().gap(8).items_center()
          .child(this.btn(t, "mm-key-save", editing ? "Save Changes" : "Add Binding", (_e, cx) => this.onSaveKey(cx), { primary: true, disabled: this.busy }))
          .child(this.btn(t, "mm-key-form-cancel-btn", "Cancel", (_e, cx) => this.onCancelKeyForm(cx), { disabled: this.busy }))
      );
  }

  renderFilterBar(t, counts) {
    const tabs = [
      { id: "installed", label: `Mods (${counts.installed})` },
      { id: "layouts", label: `Layouts (${counts.layouts})` },
      { id: "install", label: "+ Install" },
    ];
    return h_flex()
      .h(40)
      .flex_none()
      .px(14)
      .gap(10)
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .children(
            tabs.map((tab) => {
              const active = this.filterTab === tab.id;
              return h_flex()
                .id(`mm-tab-${tab.id}`)
                .h(24)
                .px(9)
                .items_center()
                .rounded(6)
                .text_size(11.5)
                .font_medium()
                .cursor_pointer()
                .bg(active ? t.selected : t.popover)
                .text_color(active ? t.foreground : t.dim)
                .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.filterTab = tab.id;
                  this.actionMenuOpen = false;
                  this.layoutMenuOpen = false;
                  this.confirmDeleteLayout = null;
                  this.keyFormMode = "view";
                  this.keyFormMod = null;
                  this.editingKey = null;
                  this.keyFormError = null;
                  this.confirmDeleteKey = null;
                  if (tab.id === "install") {
                    this.installCandidates = null;
                    this.installInput.focus();
                  } else if (tab.id === "layouts") {
                    const visibleLayouts = this.filteredLayouts();
                    if (!visibleLayouts.some((l) => l.name === this.selectedLayoutName)) {
                      this.selectedLayoutName = visibleLayouts[0]?.name ?? null;
                    }
                  } else {
                    const visible = this.filteredMods();
                    if (!visible.some((m) => m.name === this.selectedName)) {
                      this.selectedName = visible[0]?.name ?? null;
                    }
                  }
                  cx.notify();
                })
                .child(tab.label);
            })
          )
      );
  }

  renderList(t, list) {
    if (list.length === 0) {
      return v_flex()
        .id("mm-list-empty")
        .w(280)
        .flex_none()
        .border_r(1)
        .border_color(t.border)
        .p(16)
        .items_center()
        .justify_center()
        .child(div().text_size(12).text_color(t.dim).child("No mods found."));
    }

    return v_flex()
      .id("mm-list")
      .w(280)
      .flex_none()
      .min_h(0)
      .border_r(1)
      .border_color(t.border)
      .p(8)
      .gap(3)
      .overflow_y_scrollbar()
      .children(
        list.map((mod) => {
          const selected = mod.name === this.selectedName;
          const srcText = mod.shipped
            ? "Built-in Herdr mod"
            : mod.meta?.source
              ? `${mod.meta.source.owner ?? ""}/${mod.meta.source.repo ?? mod.meta.source.repoUrl}`
              : mod.detectedGit
                ? "Git repo detected (unlinked)"
                : `${mod.fileCount} file(s) · local`;

          return v_flex()
            .id(`mm-row-${mod.name}`)
            .px(10)
            .py(7)
            .rounded(7)
            .gap(3)
            .cursor_pointer()
            .bg(selected ? t.selected : t.popover)
            .hover((s) => s.bg(selected ? t.selected : t.hover))
            .on_click((_e, cx) => {
              this.selectedName = mod.name;
              this.confirmDelete = null;
              this.pendingForceUpdate = null;
              this.actionMenuOpen = false;
              this.linkUrl = "";
              this.linkInput.set_value("");
              cx.notify();
            })
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(6)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12.5)
                    .font_semibold()
                    .text_color(mod.shipped || mod.isSelf || mod.inActiveLayout ? t.foreground : t.dim)
                    .child(mod.name)
                )
                .child(
                  h_flex()
                    .gap(4)
                    .flex_none()
                    .when(mod.hasUpdate, (el) => el.child(this.badge(t, "Update", t.accent)))
                    .when(mod.needsSync, (el) => el.child(this.badge(t, "Sync", t.ansi3 ?? t.done)))
                    .when(mod.locallyModified, (el) => el.child(this.badge(t, "Modified", t.ansi3 ?? t.done)))
                    .when(!mod.shipped && (mod.isSelf || mod.inActiveLayout), (el) => el.child(this.badge(t, "Enabled", t.done)))
                    .when(!mod.shipped && !mod.isSelf && !mod.inActiveLayout, (el) => el.child(this.badge(t, "Disabled", t.dim)))
                    .when(mod.shipped, (el) => el.child(this.badge(t, "Shipped", t.muted)))
                    .when(mod.isSymlink, (el) => el.child(this.badge(t, "Symlink", t.ansi4 ?? t.accent)))
                )
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .truncate()
                .child(withVersion(srcText, versionText(mod)))
            );
        })
      );
  }

  renderLayoutList(t, list) {
    if (list.length === 0) {
      return v_flex()
        .id("mm-layout-list-empty")
        .w(280)
        .flex_none()
        .border_r(1)
        .border_color(t.border)
        .p(16)
        .items_center()
        .justify_center()
        .child(div().text_size(12).text_color(t.dim).child("No layouts found."));
    }

    return v_flex()
      .id("mm-layout-list")
      .w(280)
      .flex_none()
      .min_h(0)
      .border_r(1)
      .border_color(t.border)
      .p(8)
      .gap(3)
      .overflow_y_scrollbar()
      .children(
        list.map((lay) => {
          const selected = lay.name === this.selectedLayoutName;
          const mods = lay.mods ?? [];
          return v_flex()
            .id(`mm-lay-row-${lay.name}`)
            .px(10)
            .py(7)
            .rounded(7)
            .gap(3)
            .cursor_pointer()
            .bg(selected ? t.selected : t.popover)
            .hover((s) => s.bg(selected ? t.selected : t.hover))
            .on_click((_e, cx) => {
              this.selectedLayoutName = lay.name;
              this.confirmDeleteLayout = null;
              this.layoutMenuOpen = false;
              this.layoutLinkUrl = "";
              this.layoutLinkInput.set_value("");
              cx.notify();
            })
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(6)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(12.5)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(lay.name)
                )
                .child(
                  h_flex()
                    .gap(4)
                    .flex_none()
                    .when(lay.isActive, (el) => el.child(this.badge(t, "Active", t.accent)))
                    .when(mods.length > 0, (el) => el.child(this.badge(t, `${mods.length} mod${mods.length === 1 ? "" : "s"}`, t.accent)))
                    .when(lay.hasUpdate, (el) => el.child(this.badge(t, "Update", t.accent)))
                    .when(lay.needsSync, (el) => el.child(this.badge(t, "Sync", t.ansi3 ?? t.done)))
                    .when(lay.shipped, (el) => el.child(this.badge(t, "Shipped", t.muted)))
                )
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.dim)
                .truncate()
                .child(versionFirst(versionText(lay), mods.length > 0 ? mods.join(", ") : lay.filePath))
            );
        })
      );
  }

  onSwitchLayout(cx, layout) {
    if (!layout || layout.isActive) return;
    this.runTask(cx, `Switching to ${layout.name}…`, async (cx) => {
      switchActiveLayout(layout.name);
      // Give the app a moment to apply the switch so shared("layout") — and
      // therefore the rescan below — reports the new layout as active.
      await cx.sleep(150);
      await this.reload();
      this.statusMessage = { level: "success", text: `Switched the window to layout "${layout.name}".` };
    });
  }

  onOpenLayoutFolder(cx, layout) {
    cx.spawn(async (cx) => {
      try {
        await openFolderInOS(parentDir(layout.filePath));
      } catch (err) {
        this.statusMessage = { level: "error", text: String(err?.message ?? err) };
        cx.notify();
      }
    });
  }

  onDeleteLayoutConfirmed(cx) {
    const req = this.confirmDeleteLayout;
    if (!req) return;
    this.runTask(cx, `Deleting layout ${req.name}…`, async (cx) => {
      const res = await deleteLayout(req.name, this.state, {
        deleteOrphanMods: req.deleteOrphans,
        cleanKeys: req.cleanKeys,
      });
      this.confirmDeleteLayout = null;
      this.selectedLayoutName = null;
      await this.reload();
      const parts = [`Deleted layout "${req.name}".`];
      if (res.deletedMods.length > 0) parts.push(`Removed mod(s): ${res.deletedMods.join(", ")}`);
      else if (res.keptMods.length > 0) parts.push(`Kept bundled mod(s): ${res.keptMods.join(", ")}`);
      this.statusMessage = { level: "info", text: parts.join(" · ") };
    });
  }

  renderLayoutDetail(t, layout) {
    if (!layout) {
      return v_flex()
        .id("mm-layout-detail-empty")
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .child(div().text_size(12.5).text_color(t.dim).child("Select a layout to inspect and manage."));
    }

    const mods = layout.mods ?? [];
    const orphans = layout.orphanMods ?? [];
    const deletePending = this.confirmDeleteLayout?.name === layout.name ? this.confirmDeleteLayout : null;

    const lmeta = layout.meta;
    const lsource = lmeta?.source ?? null;

    // Header controls mirror mod management: a primary update/sync action plus
    // a ⋯ menu holding check/sync/unlink and the (guarded) delete action.
    // Switching the window to a layout is offered for every listed layout —
    // shipped ones included (e.g. back to Herdr's main). It hides when this is
    // the layout already shown; the title row carries the Active badge then.
    const headerControls = [];
    if (!layout.isActive) {
      headerControls.push(
        this.btn(t, "mm-lay-act-switch", "Switch", (_e, cx) => this.onSwitchLayout(cx, layout), {
          primary: !(lsource && (layout.hasUpdate || layout.needsSync)),
          disabled: this.busy,
          tooltip: `Show the "${layout.name}" layout in this window`,
        })
      );
    }
    if (layout.shipped) {
      headerControls.push(
        this.btn(t, "mm-lay-act-folder", "Open Folder", (_e, cx) => this.onOpenLayoutFolder(cx, layout), {
          tooltip: layout.filePath,
        })
      );
    } else {
      if (lsource && (layout.hasUpdate || layout.needsSync)) {
        headerControls.push(
          this.btn(t, "mm-lay-act-sync", layout.hasUpdate ? "Update" : "Sync Latest", (_e, cx) => this.onSyncLayout(cx, layout), {
            primary: true,
            disabled: this.busy,
            tooltip: layout.needsSync && !layout.hasUpdate
              ? "Download latest upstream commit to establish local tracking baseline"
              : null,
          })
        );
      }

      const group1 = [];
      if (lsource) {
        group1.push(
          this.menuItem(t, "mm-lay-menu-check-up", "Check for Updates", (_e, cx) => this.onCheckSingleLayoutUpdate(cx, layout), { disabled: this.busy, menuStateKey: "layoutMenuOpen" }),
          this.menuItem(t, "mm-lay-menu-sync", layout.needsSync ? "Sync Latest" : "Re-sync from Upstream", (_e, cx) => this.onSyncLayout(cx, layout), { disabled: this.busy, menuStateKey: "layoutMenuOpen" })
        );
      }

      const group2 = [
        this.menuItem(t, "mm-lay-menu-folder", "Open Folder", (_e, cx) => this.onOpenLayoutFolder(cx, layout), { menuStateKey: "layoutMenuOpen" }),
      ];
      if (lsource?.webUrl) {
        group2.push(
          this.menuItem(t, "mm-lay-menu-repo", "Open on GitHub", (_e, cx) => cx.open_url(lsource.webUrl), { rightText: "↗", menuStateKey: "layoutMenuOpen" })
        );
      }
      if (lsource) {
        group2.push(
          this.menuItem(t, "mm-lay-menu-unlink", "Unlink Source", (_e, cx) => this.onUnlinkLayoutSource(cx, layout), { disabled: this.busy, menuStateKey: "layoutMenuOpen" })
        );
      }

      const menuItems = [
        this.menuItem(
          t,
          "mm-lay-menu-switch",
          layout.isActive ? "Already Active" : "Switch to This Layout",
          (_e, cx) => this.onSwitchLayout(cx, layout),
          { disabled: this.busy || layout.isActive, menuStateKey: "layoutMenuOpen" }
        ),
        this.menuDivider(t),
        ...(group1.length > 0 ? [...group1, this.menuDivider(t)] : []),
        ...group2,
        this.menuDivider(t),
        this.menuItem(
          t,
          "mm-lay-menu-delete",
          layout.isActive ? "Delete Layout (active — switch first)" : "Delete Layout",
          (_e, cx) => {
            if (layout.isActive) return; // ops-level guard also rejects this
            this.confirmDeleteLayout = {
              name: layout.name,
              deleteOrphans: orphans.length > 0,
              cleanKeys: true,
            };
            cx.notify();
          },
          { danger: true, disabled: this.busy || layout.isActive, menuStateKey: "layoutMenuOpen" }
        ),
      ];

      headerControls.push(
        Popover.new("mm-layout-actions-popover")
          .anchor("top_right")
          .open(this.layoutMenuOpen)
          .on_open_change((open, cx) => {
            this.layoutMenuOpen = open;
            cx.notify();
          })
          .trigger(
            h_flex()
              .id("mm-lay-act-more")
              .w(28)
              .h(26)
              .items_center()
              .justify_center()
              .rounded(6)
              .border_1()
              .border_color(this.layoutMenuOpen ? t.accent : (t.input ?? t.border))
              .bg(this.layoutMenuOpen ? t.hover : (t.raised ?? t.surface))
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip("More actions")
              .child("⋯")
          )
          .content(
            v_flex()
              .w(240)
              .mt(4)
              .p(4)
              .gap(2)
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .bg(t.popover)
              .shadow_md()
              .children(menuItems)
          )
      );
    }

    const cards = [];

    if (deletePending) {
      cards.push(
        v_flex()
          .p(12)
          .gap(8)
          .rounded(8)
          .border_1()
          .border_color(t.ansi1 ?? t.blocked)
          .bg(t.surface ?? t.raised)
          .child(
            div()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.ansi1 ?? t.blocked)
              .child(`Delete "${layout.name}"?`)
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(t.muted)
              .child("This removes the layout file permanently.")
          )
          .when(orphans.length > 0, (el) =>
            el.child(
              this.checkbox(
                t,
                "mm-lay-del-orphans",
                deletePending.deleteOrphans,
                `Also remove ${orphans.length} mod(s) used only by this layout: ${orphans.join(", ")}`,
                (_e, cx) => {
                  this.confirmDeleteLayout = { ...deletePending, deleteOrphans: !deletePending.deleteOrphans };
                  cx.notify();
                }
              )
            )
          )
          .child(
            this.checkbox(
              t,
              "mm-lay-del-keys",
              deletePending.cleanKeys,
              layout.keyCount > 0
                ? `Also remove ${layout.keyCount} keybinding(s) referencing this layout`
                : "Also clean up keybindings referencing this layout's blocks",
              (_e, cx) => {
                this.confirmDeleteLayout = { ...deletePending, cleanKeys: !deletePending.cleanKeys };
                cx.notify();
              }
            )
          )
          .child(
            h_flex()
              .gap(8)
              .justify_end()
              .child(
                this.btn(t, "mm-lay-del-cancel", "Cancel", (_e, cx) => {
                  this.confirmDeleteLayout = null;
                  cx.notify();
                })
              )
              .child(
                this.btn(t, "mm-lay-del-confirm", "Confirm Delete", (_e, cx) => this.onDeleteLayoutConfirmed(cx), {
                  danger: true,
                  disabled: this.busy,
                })
              )
          )
      );
    }

    if (layout.shipped) {
      cards.push(
        this.renderSectionCard(t, "Origin", [
          div()
            .text_size(11.5)
            .text_color(t.muted)
            .child("Shipped by Herdr — listed for reference; shipped layouts cannot be deleted."),
        ])
      );
    } else {
      const lmeta = layout.meta;
      const lsource = lmeta?.source ?? null;
      if (lsource) {
        const repoLabel =
          lsource.owner && lsource.repo ? `${lsource.owner}/${lsource.repo}` : lsource.webUrl || lsource.repoUrl;
        const shaDisplay = layout.needsSync
          ? "linked · unsynced"
          : layout.hasUpdate
            ? `${shortSha(lmeta.installedSha)} → ${shortSha(lmeta.remoteSha)}`
            : shortSha(lmeta.installedSha);
        cards.push(
          this.renderSectionCard(
            t,
            "Source & Tracking",
            [
              lsource.webUrl
                ? h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().text_size(11.5).text_color(t.muted).flex_none().child("Repo:"))
                  .child(
                    div()
                      .id(`mm-lay-open-repo-${layout.name}`)
                      .cursor_pointer()
                      .hover((el) => el.text_color(t.accent))
                      .on_click((_e, cx) => cx.open_url(lsource.webUrl))
                      .text_size(11.5)
                      .text_color(t.foreground)
                      .child(repoLabel)
                  )
                : div().text_size(11.5).text_color(t.muted).child(`Repo: ${lsource.repoUrl}`),
              div()
                .text_size(11.5)
                .text_color(t.muted)
                .child(
                  `Branch: ${lsource.branch ?? "default"}` +
                  (lsource.subpath ? ` · Subpath: ${lsource.subpath}` : "") +
                  ` · Commit: ${shaDisplay}`
                ),
              lmeta.lastCheckedAt || lmeta.lastSyncedAt
                ? div()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(
                    `Last checked: ${lmeta.lastCheckedAt ? new Date(lmeta.lastCheckedAt).toLocaleString() : "never"}${lmeta.lastSyncedAt ? ` · Last synced: ${new Date(lmeta.lastSyncedAt).toLocaleString()}` : ""
                    }`
                  )
                : null,
              lmeta.lastError
                ? div().text_size(10.5).text_color(t.danger ?? t.error ?? t.muted).child(`Last error: ${lmeta.lastError}`)
                : null,
            ].filter(Boolean),
            h_flex()
              .gap(6)
              .items_center()
              .children([
                this.btn(
                  t,
                  "mm-lay-sync",
                  layout.hasUpdate || layout.needsSync ? "Sync Latest" : "Re-sync",
                  (_e, cx) => this.onSyncLayout(cx, layout),
                  {
                    primary: layout.hasUpdate || layout.needsSync,
                    disabled: this.busy,
                    tooltip: "Download the latest upstream version of this layout file (the current file is backed up first)",
                  }
                ),
                this.btn(t, "mm-lay-check", "Check Updates", (_e, cx) => this.onCheckSingleLayoutUpdate(cx, layout), {
                  disabled: this.busy,
                }),
                this.btn(t, "mm-lay-unlink", "Unlink", (_e, cx) => this.onUnlinkLayoutSource(cx, layout), {
                  disabled: this.busy,
                }),
              ])
          )
        );
      } else {
        cards.push(
          this.renderSectionCard(t, "Source & Tracking", [
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(
                "No upstream repository linked yet. Link one below to enable update checks."
              ),
            h_flex()
              .gap(6)
              .items_center()
              .child(
                Input.new(this.layoutLinkInput)
                  .flex_1()
                  .h(26)
                  .px(8)
                  .rounded(6)
                  .border_1()
                  .border_color(this.focusedInput === "layout-link" ? t.accent : t.input)
                  .bg(t.background)
                  .text_size(11.5)
                  .text_color(t.foreground)
              )
              .child(
                this.btn(t, "mm-lay-link-btn", "Link Source", (_e, cx) => this.onLinkLayoutSource(cx, layout), {
                  disabled: this.busy || !this.layoutLinkUrl.trim(),
                })
              ),
          ])
        );
      }
    }

    // Layout backup snapshots (taken by sync/restore) — list, restore, delete.
    const backups = Array.isArray(layout.backups) ? layout.backups : [];
    if (!layout.shipped && backups.length > 0) {
      cards.push(
        this.renderSectionCard(
          t,
          "Backups",
          [
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(`Snapshots taken before each sync or restore · keeping the ${LAYOUT_BACKUP_KEEP} most recent`),
            ...backups.map((b) => this.renderBackupRow(t, layout, b)),
          ].filter(Boolean)
        )
      );
    }

    cards.push(
      this.renderSectionCard(t, "Details & References", [
        h_flex()
          .gap(6)
          .items_center()
          // Long mod lists wrap onto further lines instead of overflowing the card.
          .flex_wrap()
          .child(div().flex_none().text_size(11).text_color(t.dim).child("Mods:"))
          .children(
            mods.map((mn) => {
              const installed = this.mods.find((m) => m.name === mn);
              return this.textLink(t, `mm-lay-mod-${mn}`, mn, (_e, cx) => {
                if (!installed) return;
                if (installed.shipped) {
                  this.statusMessage = {
                    level: "info",
                    text: `"${mn}" is bundled with Herdr — built-in mods aren't listed in Modman.`,
                  };
                  cx.notify();
                  return;
                }
                this.filterTab = "installed";
                this.selectedName = mn;
                this.confirmDeleteLayout = null;
                cx.notify();
              }, { dim: !installed, tooltip: !installed ? `${mn} is not installed` : installed.shipped ? `Bundled with Herdr` : `Open ${mn}` });
            })
          ),
        orphans.length > 0
          ? div()
            .text_size(11.5)
            .text_color(t.ansi3 ?? t.done)
            .child(`Used only by this layout: ${orphans.join(", ")}`)
          : null,
        div().text_size(11.5).text_color(t.muted).child(`Keybindings referencing this layout: ${layout.keyCount ?? 0}`),
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_none().text_size(11).text_color(t.dim).child("Path:"))
          .child(
            this.textLink(t, "mm-lay-open-path", `${layout.filePath} ↗`, (_e, cx) => this.onOpenLayoutFolder(cx, layout), {
              dim: true,
              truncate: true,
              tooltip: "Open layouts folder in file manager",
            })
          ),
      ].filter(Boolean))
    );

    return v_flex()
      .id("mm-layout-detail-scroll")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .p(14)
      .gap(12)
      .overflow_y_scrollbar()
      .child(
        v_flex()
          .gap(4)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(10)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .min_w(0)
                      .truncate()
                      .text_size(17)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(layout.name)
                  )
                  .when(layout.isActive, (el) => el.child(this.badge(t, "Active", t.accent)))
                  .when(layout.hasUpdate, (el) => el.child(this.badge(t, "Update Available", t.accent)))
                  .when(layout.needsSync, (el) => el.child(this.badge(t, "Needs Sync", t.ansi3 ?? t.done)))
                  .when(layout.shipped, (el) => el.child(this.badge(t, "Shipped", t.muted)))
              )
              .child(h_flex().flex_none().gap(8).items_center().children(headerControls))
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child(layout.shipped ? "Built-in Herdr layout" : `${mods.length} mod reference(s) · ${(layout.blockIds ?? []).length} block(s)`)
          )
      )
      .children(cards);
  }

  renderSectionCard(t, title, children, rightHeader = null) {
    return v_flex()
      .p(12)
      .gap(8)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.surface ?? t.raised)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(title))
          .when(Boolean(rightHeader), (el) => el.child(rightHeader))
      )
      .children(children);
  }

  checkbox(t, id, checked, label, onClick) {
    return h_flex()
      .id(id)
      .gap(6)
      .items_center()
      .cursor_pointer()
      .on_click(onClick)
      .child(
        h_flex()
          .w(14)
          .h(14)
          .items_center()
          .justify_center()
          .rounded(3)
          .border_1()
          .border_color(checked ? t.accent : t.input)
          .bg(checked ? t.accent : t.background)
          .text_size(10)
          .text_color(t.accent_foreground ?? t.solid_foreground)
          .child(checked ? "✓" : "")
      )
      .child(div().text_size(11.5).text_color(t.foreground).child(label));
  }

  toggleSwitch(t, id, checked, disabled, tooltip, onClick) {
    return h_flex()
      .id(id)
      .w(32)
      .h(18)
      .px(2)
      .rounded_full()
      .items_center()
      .border_1()
      .border_color(checked ? t.accent : (t.input ?? t.border))
      .bg(checked ? t.accent : (t.raised ?? t.surface))
      .map((el) => (checked ? el.justify_end() : el.justify_start()))
      .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.86)).on_click(onClick))
      .when(disabled, (el) => el.opacity(0.5))
      .child(
        div()
          .w(12)
          .h(12)
          .rounded_full()
          .bg(checked ? (t.accent_foreground ?? t.solid_foreground) : t.dim)
      );
  }

  textLink(t, id, label, onClick, { accent = false, dim = false, tooltip = null, truncate = false } = {}) {
    return div()
      .id(id)
      .text_size(dim ? 11 : 11.5)
      .text_color(accent ? t.accent : dim ? t.dim : t.muted)
      .cursor_pointer()
      .when(truncate, (el) => el.flex_1().min_w(0).truncate())
      .hover((s) => s.text_color(accent ? t.accent : t.foreground).underline())
      .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
      .on_click(onClick)
      .child(label);
  }

  menuItem(t, id, label, onClick, { danger = false, disabled = false, rightText = null, menuStateKey = "actionMenuOpen" } = {}) {
    return h_flex()
      .id(id)
      .h(27)
      .px(8)
      .rounded(5)
      .items_center()
      .justify_between()
      .gap(8)
      .text_size(11.5)
      .font_medium()
      .text_color(disabled ? t.dim : danger ? (t.ansi1 ?? t.blocked) : t.foreground)
      .when(!disabled, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((e, cx) => {
            this[menuStateKey] = false;
            onClick(e, cx);
            cx.notify();
          })
      )
      .when(disabled, (el) => el.opacity(0.45))
      .child(div().truncate().child(label))
      .when(Boolean(rightText), (el) =>
        el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(rightText))
      );
  }

  menuDivider(t) {
    return div().h(1).my(3).mx(4).bg(t.border);
  }

  renderDetail(t, mod, counts) {
    if (!mod) {
      return v_flex()
        .id("mm-detail-empty")
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .child(div().text_size(12.5).text_color(t.dim).child("Select a mod to inspect and manage."));
    }

    // The add/edit form takes over this pane while it is open for this mod.
    if (this.keyFormMode !== "view" && this.keyFormMod === mod.name) {
      return this.renderKeyForm(t);
    }

    const meta = mod.meta;
    const source = meta?.source ?? null;
    const checkInfo = this.lastCheckByMod[mod.name] ?? null;
    const forcePending = this.pendingForceUpdate?.name === mod.name ? this.pendingForceUpdate : null;
    const deletePending = this.confirmDelete?.name === mod.name ? this.confirmDelete : null;

    const shaDisplay = source
      ? mod.needsSync
        ? "linked · unsynced"
        : mod.hasUpdate
          ? `${shortSha(meta.installedSha)} → ${shortSha(meta.remoteSha)}`
          : shortSha(meta.installedSha)
      : "untracked";
    const semver = semverLabel(mod.modJson);

    const headerControls = [];
    if (mod.shipped) {
      headerControls.push(
        this.btn(t, "mm-act-folder", "Open Folder", (_e, cx) => this.onOpenFolder(cx, mod), {
          tooltip: mod.path,
        })
      );
    } else {
      if (source && mod.enabled && !mod.isSymlink) {
        if (mod.hasUpdate) {
          headerControls.push(
            this.btn(t, "mm-act-update", "Update", (_e, cx) => this.onUpdateSingle(cx, mod, false), {
              primary: true,
              disabled: this.busy,
            })
          );
        } else if (mod.needsSync) {
          headerControls.push(
            this.btn(t, "mm-act-sync", "Sync Latest", (_e, cx) => this.onUpdateSingle(cx, mod, false), {
              primary: true,
              disabled: this.busy,
              tooltip: "Download latest upstream commit to establish local tracking baseline",
            })
          );
        }
      }

      if (!mod.isSelf && !mod.shipped) {
        headerControls.push(
          this.toggleSwitch(
            t,
            "mm-act-toggle",
            Boolean(mod.inActiveLayout),
            this.busy,
            mod.inActiveLayout
              ? "Remove from current layout (files stay installed)"
              : mod.enabled
                ? "Add to current layout"
                : "Enable and add to current layout",
            (_e, cx) => this.onToggleEnabled(cx, mod)
          )
        );
      }

      const group1 = [];
      if (source && mod.enabled && !mod.isSymlink) {
        group1.push(
          this.menuItem(t, "mm-menu-check-up", "Check for Updates", (_e, cx) => this.onCheckSingleUpdate(cx, mod), {
            disabled: this.busy,
          }),
          this.menuItem(
            t,
            "mm-menu-reinstall",
            "Reinstall from Upstream",
            (_e, cx) => this.onUpdateSingle(cx, mod, false),
            { disabled: this.busy }
          )
        );
        if (mod.hasBackup) {
          group1.push(
            this.menuItem(t, "mm-menu-rollback", "Rollback", (_e, cx) => this.onRollback(cx, mod), {
              disabled: this.busy,
              rightText: shortSha(mod.backups?.[0]?.sha ?? meta?.backupSha),
            })
          );
        }
      }
      if (mod.enabled) {
        group1.push(
          this.menuItem(t, "mm-menu-health", "Validate Mod", (_e, cx) => this.onCheckHealth(cx, mod), {
            disabled: this.busy,
            rightText: "check",
          })
        );
      }

      const group2 = [
        this.menuItem(t, "mm-menu-folder", "Open Folder", (_e, cx) => this.onOpenFolder(cx, mod)),
      ];
      if (source?.webUrl) {
        group2.push(
          this.menuItem(t, "mm-menu-repo", "Open on GitHub", (_e, cx) => cx.open_url(source.webUrl), {
            rightText: "↗",
          })
        );
      }
      if (source?.webUrl && meta?.hasRecipe) {
        group2.push(
          this.menuItem(
            t,
            "mm-menu-recipe",
            "View RECIPE.md",
            (_e, cx) => cx.open_url(`${source.webUrl}/blob/${source.branch || "HEAD"}/RECIPE.md`),
            { rightText: "↗" }
          )
        );
      }
      if (source) {
        group2.push(
          this.menuItem(t, "mm-menu-unlink", "Unlink Source", (_e, cx) => this.onUnlinkSource(cx, mod), {
            disabled: this.busy,
          })
        );
      }

      const menuItems = [
        ...(group1.length > 0 ? [...group1, this.menuDivider(t)] : []),
        ...group2,
        this.menuDivider(t),
        this.menuItem(
          t,
          "mm-menu-delete",
          mod.isSelf ? "Uninstall Modman" : "Delete Mod",
          (_e, cx) => {
            this.confirmDelete = {
              name: mod.name,
              isSelf: mod.isSelf,
              cleanRefs: true,
              removeData: true,
            };
            cx.notify();
          },
          { danger: true, disabled: this.busy }
        ),
      ];

      headerControls.push(
        Popover.new("mm-mod-actions-popover")
          .anchor("top_right")
          .open(this.actionMenuOpen)
          .on_open_change((open, cx) => {
            this.actionMenuOpen = open;
            cx.notify();
          })
          .trigger(
            h_flex()
              .id("mm-act-more")
              .w(28)
              .h(26)
              .items_center()
              .justify_center()
              .rounded(6)
              .border_1()
              .border_color(this.actionMenuOpen ? t.accent : (t.input ?? t.border))
              .bg(this.actionMenuOpen ? t.hover : (t.raised ?? t.surface))
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .tooltip("More actions")
              .child("⋯")
          )
          .content(
            v_flex()
              .w(210)
              .mt(4)
              .p(4)
              .gap(2)
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .bg(t.popover)
              .shadow_md()
              .children(menuItems)
          )
      );
    }

    const cards = [];

    if (deletePending) {
      const disabledCount = counts?.disabled ?? 0;
      cards.push(
        v_flex()
          .p(12)
          .gap(8)
          .rounded(8)
          .border_1()
          .border_color(t.ansi1 ?? t.blocked)
          .bg(t.surface ?? t.raised)
          .child(
            div()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.ansi1 ?? t.blocked)
              .child(deletePending.isSelf ? "Uninstall Modman?" : `Delete "${mod.name}"?`)
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(t.muted)
              .child(
                deletePending.isSelf
                  ? "This removes Modman from Herdr and closes this window automatically."
                  : "This removes the mod files and backups permanently."
              )
          )
          .when(deletePending.isSelf && disabledCount > 0, (el) =>
            el.child(
              div()
                .text_size(11.5)
                .text_color(t.ansi3 ?? t.done)
                .child(`Note: ${disabledCount} disabled mod(s) exist in data/modman/disabled/ and will be preserved.`)
            )
          )
          .child(
            this.checkbox(
              t,
              "mm-del-clean-refs",
              deletePending.cleanRefs,
              deletePending.isSelf
                ? "Also remove layout blocks, keybindings & AGENTS.local.md rule"
                : "Also remove layout blocks & keybindings",
              (_e, cx) => {
                this.confirmDelete = {
                  ...deletePending,
                  cleanRefs: !deletePending.cleanRefs,
                };
                cx.notify();
              }
            )
          )
          .when(deletePending.isSelf && disabledCount === 0, (el) =>
            el.child(
              this.checkbox(
                t,
                "mm-del-remove-data",
                deletePending.removeData,
                "Also remove Modman metadata & backups (data/modman)",
                (_e, cx) => {
                  this.confirmDelete = {
                    ...deletePending,
                    removeData: !deletePending.removeData,
                  };
                  cx.notify();
                }
              )
            )
          )
          .child(
            h_flex()
              .gap(8)
              .justify_end()
              .child(
                this.btn(t, "mm-del-cancel", "Cancel", (_e, cx) => {
                  this.confirmDelete = null;
                  cx.notify();
                })
              )
              .child(
                this.btn(
                  t,
                  "mm-del-confirm",
                  deletePending.isSelf ? "Confirm Uninstall" : "Confirm Delete",
                  (_e, cx) => this.onDeleteConfirmed(cx),
                  {
                    danger: true,
                    disabled: this.busy,
                  }
                )
              )
          )
      );
    }

    if (forcePending) {
      cards.push(
        v_flex()
          .p(12)
          .gap(8)
          .rounded(8)
          .border_1()
          .border_color(t.ansi3 ?? t.done)
          .bg(t.surface ?? t.raised)
          .child(
            div()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.ansi3 ?? t.done)
              .child("Local edits detected")
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(t.muted)
              .child(`Modified files: ${forcePending.modifiedFiles.join(", ")}`)
          )
          .child(
            h_flex()
              .gap(8)
              .justify_end()
              .child(
                this.btn(t, "mm-force-cancel", "Cancel", (_e, cx) => {
                  this.pendingForceUpdate = null;
                  cx.notify();
                })
              )
              .child(
                this.btn(
                  t,
                  "mm-force-go",
                  "Force Update (keeps backup)",
                  (_e, cx) => this.onUpdateSingle(cx, mod, true),
                  { primary: true, disabled: this.busy }
                )
              )
          )
      );
    } else if (mod.locallyModified) {
      cards.push(
        v_flex()
          .p(10)
          .gap(4)
          .rounded(8)
          .border_1()
          .border_color(t.ansi3 ?? t.done)
          .bg(t.surface ?? t.raised)
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.ansi3 ?? t.done)
              .child(`Local changes in ${mod.modifiedFiles.length} file(s)`)
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.muted)
              .child(mod.modifiedFiles.join(", "))
          )
      );
    }

    if (checkInfo) {
      cards.push(
        v_flex()
          .p(10)
          .gap(4)
          .rounded(8)
          .border_1()
          .border_color(checkInfo.ok ? (t.ansi2 ?? t.done) : (t.ansi1 ?? t.blocked))
          .bg(t.surface ?? t.raised)
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(checkInfo.ok ? (t.ansi2 ?? t.done) : (t.ansi1 ?? t.blocked))
              .child(checkInfo.ok ? "herdr-app check passed" : "herdr-app check failed")
          )
          .child(div().text_size(11).text_color(t.muted).child(checkInfo.output))
      );
    }

    // Source & Tracking card
    if (mod.shipped) {
      cards.push(
        this.renderSectionCard(t, "Origin", [
          div()
            .text_size(11.5)
            .text_color(t.muted)
            .child("Shipped by Herdr (managed and replaced automatically on app startup)."),
        ])
      );
    } else if (source) {
      const repoLabel =
        source.owner && source.repo ? `${source.owner}/${source.repo}` : source.webUrl || source.repoUrl;
      cards.push(
        this.renderSectionCard(
          t,
          "Source & Tracking",
          [
            source.webUrl
              ? h_flex()
                .gap(6)
                .items_center()
                .child(div().flex_none().text_size(11.5).text_color(t.muted).child("Repo:"))
                .child(
                  this.textLink(t, "mm-open-repo", `${repoLabel} ↗`, (_e, cx) => cx.open_url(source.webUrl), {
                    accent: true,
                    truncate: true,
                    tooltip: source.webUrl,
                  })
                )
              : div().text_size(11.5).text_color(t.foreground).child(`Repo: ${source.repoUrl}`),
            div()
              .text_size(11.5)
              .text_color(t.muted)
              .child(
                (semver ? `Version: ${semver} · ` : "") +
                `Branch: ${source.branch ?? "default"}` +
                (source.subpath ? ` · Subpath: ${source.subpath}` : "") +
                ` · Commit: ${shaDisplay}`
              ),
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(
                `Last checked: ${formatAgo(meta.lastCheckedAt)}` +
                (meta.hasBackup ? ` · Backup: ${shortSha(meta.backupSha)} (${formatAgo(meta.backupAt)})` : "")
              ),
            meta.lastError
              ? div().text_size(11).text_color(t.ansi1 ?? t.blocked).child(`Last error: ${meta.lastError}`)
              : null,
          ].filter(Boolean),
          source.webUrl && meta?.hasRecipe
            ? this.textLink(
              t,
              "mm-open-recipe",
              "RECIPE.md ↗",
              (_e, cx) => cx.open_url(`${source.webUrl}/blob/${source.branch || "HEAD"}/RECIPE.md`),
              { tooltip: "Open RECIPE.md on GitHub" }
            )
            : null
        )
      );
    } else {
      cards.push(
        this.renderSectionCard(t, "Source & Tracking", [
          mod.detectedGit
            ? h_flex()
              .items_center()
              .justify_between()
              .gap(8)
              .p(8)
              .rounded(6)
              .bg(t.background)
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(2)
                  .child(div().text_size(11.5).font_medium().text_color(t.foreground).child("Git repository detected"))
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .truncate()
                      .child(`${mod.detectedGit.source.webUrl || mod.detectedGit.source.repoUrl} (${shortSha(mod.detectedGit.sha)})`)
                  )
              )
              .child(
                this.btn(t, "mm-adopt-git", "Adopt", (_e, cx) => this.onAdoptGit(cx, mod), {
                  primary: true,
                  disabled: this.busy,
                })
              )
            : div()
              .text_size(11.5)
              .text_color(t.dim)
              .child("No upstream repository linked yet. Link one below to enable update checks."),
          h_flex()
            .gap(6)
            .items_center()
            .child(
              Input.new(this.linkInput)
                .flex_1()
                .h(26)
                .px(8)
                .rounded(6)
                .border_1()
                .border_color(this.focusedInput === "link" ? t.accent : t.input)
                .bg(t.background)
                .text_size(11.5)
                .text_color(t.foreground)
            )
            .child(
              this.btn(t, "mm-link-btn", "Link Source", (_e, cx) => this.onLinkSource(cx, mod), {
                disabled: this.busy || !this.linkUrl.trim(),
              })
            ),
        ])
      );
    }

    if (mod.hasUpdate && Array.isArray(meta?.remoteCommits) && meta.remoteCommits.length > 0) {
      cards.push(
        this.renderSectionCard(
          t,
          "Incoming Commits",
          meta.remoteCommits.map((c, idx) =>
            h_flex()
              .id(`mm-commit-${idx}`)
              .gap(8)
              .items_center()
              .text_size(11.5)
              .child(div().flex_none().text_color(t.accent).child(c.sha))
              .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.message))
          )
        )
      );
    }

    // Mod backup snapshots (taken before each update) — list, restore, delete.
    const modBackups = Array.isArray(mod.backups) ? mod.backups : [];
    if (!mod.shipped && mod.enabled && !mod.isSymlink && modBackups.length > 0) {
      cards.push(
        this.renderSectionCard(
          t,
          "Backups",
          [
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(`Snapshots taken before each update · keeping the ${MOD_BACKUP_KEEP} most recent`),
            ...modBackups.map((b) => this.renderModBackupRow(t, mod, b)),
          ].filter(Boolean)
        )
      );
    }

    // Usage & Metadata
    const layoutText = mod.references.layouts.length
      ? mod.references.layouts
        .map((l) => `${l.layout}${l.shipped ? " (shipped)" : ""}`)
        .join(", ")
      : "None (palette / overlay / standalone)";

    const modJsonSummary = mod.modJson
      ? `place: ${mod.modJson.place ?? "none"}` +
      (mod.modJson.overlay ? ` · overlay: ${mod.modJson.overlay.width ?? "?"}×${mod.modJson.overlay.height ?? "?"}` : "") +
      (Array.isArray(mod.modJson.palette) ? ` · palette: ${mod.modJson.palette.length}` : "") +
      (Array.isArray(mod.modJson.link_handlers) ? ` · link rules: ${mod.modJson.link_handlers.length}` : "")
      : "No mod.json";

    cards.push(this.renderModKeysCard(t, mod));

    cards.push(
      this.renderSectionCard(t, "Details & References", [
        div().text_size(11.5).text_color(t.foreground).child(`Manifest: ${modJsonSummary}`),
        div().text_size(11.5).text_color(t.muted).child(`Layouts: ${layoutText}`),
        mod.isSymlink
          ? div().text_size(11).text_color(t.ansi4 ?? t.accent).child(`Symlink → ${mod.symlinkTarget ?? "?"}`)
          : null,
        h_flex()
          .gap(6)
          .items_center()
          .child(div().flex_none().text_size(11).text_color(t.dim).child("Path:"))
          .child(
            this.textLink(t, "mm-open-path", `${mod.path} ↗`, (_e, cx) => this.onOpenFolder(cx, mod), {
              dim: true,
              truncate: true,
              tooltip: "Open folder in file manager",
            })
          ),
      ].filter(Boolean))
    );

    const subtitleText = mod.shipped
      ? "Built-in Herdr mod"
      : source
        ? `${shaDisplay}${mod.isSymlink ? " · symlink" : ""}`
        : `${mod.fileCount} file(s) · local${mod.isSymlink ? " · symlink" : ""}`;

    return v_flex()
      .id("mm-detail-scroll")
      .flex_1()
      .min_h(0)
      .min_w(0)
      .p(14)
      .gap(12)
      .overflow_y_scrollbar()
      .child(
        v_flex()
          .gap(4)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(10)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .min_w(0)
                      .truncate()
                      .text_size(17)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(mod.name)
                  )
                  .when(mod.isSelf, (el) => el.child(this.badge(t, "Self", t.accent)))
                  .when(mod.shipped, (el) => el.child(this.badge(t, "Shipped", t.muted)))
                  .when(!mod.shipped && mod.inActiveLayout, (el) => el.child(this.badge(t, "Enabled", t.done)))
                  .when(!mod.shipped && !mod.inActiveLayout, (el) => el.child(this.badge(t, "Disabled", t.dim)))
                  .when(mod.hasUpdate, (el) => el.child(this.badge(t, "Update Available", t.accent)))
                  .when(mod.needsSync, (el) => el.child(this.badge(t, "Needs Sync", t.ansi3 ?? t.done)))
              )
              .child(h_flex().flex_none().gap(8).items_center().children(headerControls))
          )
          .child(div().text_size(11.5).text_color(t.dim).child(subtitleText))
      )
      .children(cards);
  }

  /**
   * (Re)create the Install-tab inputs. InputState fixes its placeholder at
   * creation and may only be created in init or an event handler, so switching
   * the Mod/Layout kind rebuilds both states — preserving typed text — to keep
   * their hints matching the selected target.
   */
  wireInstallInputs() {
    const layout = this.installKind === "layout";

    try { this.installInput?.release(); } catch { }
    this.installInput = InputState.new({
      placeholder: `owner/repo, github.com/..., or ${layout ? "herdr.dev/layouts/..." : "herdr.dev/mods/..."}`,
      value: this.installUrl,
    });
    this.installInput.on("change", (_e, cx) => {
      this.installUrl = this.installInput.value();
      cx.notify();
    });
    this.installInput.on("submit", (_e, cx) => this.onInstall(cx));
    this.installInput.on("focus", (_e, cx) => { this.focusedInput = "install"; cx.notify(); });
    this.installInput.on("blur", (_e, cx) => { if (this.focusedInput === "install") this.focusedInput = null; cx.notify(); });

    try { this.discoverInput?.release(); } catch { }
    this.discoverInput = InputState.new({
      placeholder: `Filter by name/description, @owner, or owner/repo...`,
      value: this.discoverQuery,
    });
    this.discoverInput.on("change", (_e, cx) => {
      this.discoverQuery = this.discoverInput.value();
      cx.notify();
    });
    this.discoverInput.on("submit", (_e, cx) => this.onDiscover(cx));
    this.discoverInput.on("focus", (_e, cx) => { this.focusedInput = "discover"; cx.notify(); });
    this.discoverInput.on("blur", (_e, cx) => { if (this.focusedInput === "discover") this.focusedInput = null; cx.notify(); });
  }

  installKindChip(t, id, kind, label) {
    const active = this.installKind === kind;
    return h_flex()
      .id(id)
      .h(24)
      .px(9)
      .items_center()
      .rounded(6)
      .text_size(11.5)
      .font_medium()
      .cursor_pointer()
      .bg(active ? t.selected : t.popover)
      .text_color(active ? t.foreground : t.dim)
      .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        if (this.installKind === kind) return;
        this.installKind = kind;
        this.installCandidates = null;
        this.discoverResults = null;
        this.statusMessage = null;
        this.wireInstallInputs(); // placeholders follow the selected target
        cx.notify();
      })
      .child(label);
  }

  renderInstallView(t) {
    return v_flex()
      .id("mm-install-scroll")
      .flex_1()
      .min_h(0)
      .p(16)
      .gap(14)
      .overflow_y_scrollbar()
      .child(
        this.renderSectionCard(
          t,
          this.installKind === "layout"
            ? "Install layout from a repository"
            : "Install from GitHub or herdr.dev/mods",
          [
            h_flex().gap(4).items_center().children([
              div().text_size(11).text_color(t.dim).child("Type:"),
              this.installKindChip(t, "mm-install-kind-mod", "mod", "Mod"),
              this.installKindChip(t, "mm-install-kind-layout", "layout", "Layout"),
            ]),
            h_flex()
              .gap(8)
              .items_center()
              .child(
                Input.new(this.installInput)
                  .flex_1()
                  .h(30)
                  .px(10)
                  .rounded(7)
                  .border_1()
                  .border_color(this.focusedInput === "install" ? t.accent : t.input)
                  .bg(t.background)
                  .text_size(12)
                  .text_color(t.foreground)
              )
              .child(
                this.btn(
                  t,
                  "mm-install-go",
                  "Install",
                  (_e, cx) => (this.installKind === "layout" ? this.onInstallLayout(cx) : this.onInstall(cx)),
                  {
                    primary: true,
                    disabled: this.busy || !this.installUrl.trim(),
                  }
                )
              ),
            this.installKind === "mod"
              ? h_flex()
                .id("mm-merge-keys-toggle")
                .gap(6)
                .items_center()
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.installMergeKeys = !this.installMergeKeys;
                  cx.notify();
                })
                .child(
                  h_flex()
                    .w(14)
                    .h(14)
                    .items_center()
                    .justify_center()
                    .rounded(3)
                    .border_1()
                    .border_color(this.installMergeKeys ? t.accent : t.input)
                    .bg(this.installMergeKeys ? t.accent : t.background)
                    .text_size(10)
                    .text_color(t.accent_foreground ?? t.solid_foreground)
                    .child(this.installMergeKeys ? "✓" : "")
                )
                .child(
                  div()
                    .text_size(11.5)
                    .text_color(t.muted)
                    .child("Merge non-conflicting shortcuts from repo keys.json if present")
                )
              : null,
            this.installKind === "layout"
              ? div()
                .text_size(11)
                .text_color(t.dim)
                .child(
                  "Scans layouts/*.json in the repository (or an explicit path to a .json file). Installs into ~/.config/herdr-app/layouts/ and records the git source for update checks."
                )
              : null,
            this.installCandidates
              ? v_flex()
                .pt(4)
                .gap(6)
                .child(
                  div()
                    .text_size(11.5)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(`Select a ${this.installCandidates.kind === "layout" ? "layout" : "mod"} from ${this.installCandidates.source.owner}/${this.installCandidates.source.repo}:`)
                )
                .children(
                  this.installCandidates.candidates.map((cand) =>
                    h_flex()
                      .id(`mm-cand-${cand.name}`)
                      .p(8)
                      .rounded(6)
                      .bg(t.background)
                      .items_center()
                      .justify_between()
                      .child(
                        v_flex()
                          .gap(2)
                          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(cand.name))
                          .child(div().text_size(11).text_color(t.dim).child(cand.subpath))
                      )
                      .child(
                        this.btn(
                          t,
                          `mm-cand-install-${cand.name}`,
                          "Install",
                          (_e, cx) =>
                            this.installCandidates.kind === "layout"
                              ? this.onInstallLayout(cx, this.installCandidates.raw, cand.subpath)
                              : this.onInstall(cx, this.installCandidates.raw, cand.subpath),
                          { primary: true, disabled: this.busy }
                        )
                      )
                  )
                )
              : null,
          ].filter(Boolean))
      )
      .child(
        this.renderSectionCard(
          t,
          this.installKind === "layout"
            ? "Discover Community Layouts (GitHub topic:herdr-layout)"
            : "Discover Community Mods (GitHub topic:herdr-mod)",
          [
            h_flex()
              .gap(8)
              .items_center()
              .child(
                Input.new(this.discoverInput)
                  .flex_1()
                  .h(28)
                  .px(10)
                  .rounded(7)
                  .border_1()
                  .border_color(this.focusedInput === "discover" ? t.accent : t.input)
                  .bg(t.background)
                  .text_size(11.5)
                  .text_color(t.foreground)
              )
              .child(
                this.btn(
                  t,
                  "mm-discover-go",
                  this.installKind === "layout" ? "Load Community Layouts" : "Load Community Mods",
                  (_e, cx) => this.onDiscover(cx),
                  { disabled: this.busy },
                ),
              ),
            ...(this.discoverResults === null
              ? [
                div()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .child(
                    this.installKind === "layout"
                      ? "Click \"Load Community Layouts\" to browse public GitHub repositories tagged with herdr-layout."
                      : "Click \"Load Community Mods\" to browse public GitHub repositories tagged with herdr-mod.",
                  ),
              ]
              : this.discoverResults.length === 0
                ? [div().text_size(11.5).text_color(t.dim).child("No repositories matched your filter.")]
                : this.discoverResults.map((repo) =>
                  h_flex()
                    .id(`mm-disc-${repo.fullName}`)
                    .p(9)
                    .gap(10)
                    .rounded(7)
                    .bg(t.background)
                    .items_center()
                    .justify_between()
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(2)
                        .child(
                          h_flex()
                            .gap(8)
                            .items_center()
                            .child(div().text_size(12).font_semibold().text_color(t.foreground).child(repo.fullName))
                            .child(div().text_size(11).text_color(t.ansi3 ?? t.dim).child(`★ ${repo.stars}`))
                        )
                        .child(
                          div()
                            .text_size(11)
                            .text_color(t.muted)
                            .truncate()
                            .child(repo.description || "No description")
                        )
                    )
                    .child(
                      h_flex()
                        .gap(6)
                        .flex_none()
                        .child(
                          this.btn(t, `mm-disc-open-${repo.fullName}`, "↗", (_e, cx) => cx.open_url(repo.htmlUrl))
                        )
                        .child(
                          this.btn(
                            t,
                            `mm-disc-inst-${repo.fullName}`,
                            "Install",
                            (_e, cx) =>
                              this.installKind === "layout"
                                ? this.onInstallLayout(cx, repo.fullName)
                                : this.onInstall(cx, repo.fullName),
                            { primary: true, disabled: this.busy }
                          )
                        )
                    )
                )),
            // Bottom of the list, only while another page exists.
            ...(this.discoverResults && this.discoverResults.length < this.discoverTotal
              ? [
                  h_flex()
                    .justify_center()
                    .child(
                      this.btn(
                        t,
                        "mm-disc-more",
                        this.discoverLoadingMore ? "Loading…" : `Load ${Math.min(20, this.discoverTotal - this.discoverResults.length)} more`,
                        (_e, cx) => this.onDiscoverMore(cx),
                        { disabled: this.busy || this.discoverLoadingMore },
                      ),
                    ),
                ]
              : []),
          ],
        )
      );
  }

  footerPill(t, id, label, active, tooltip, onClick) {
    return h_flex()
      .id(id)
      .px(7)
      .h(20)
      .items_center()
      .rounded(4)
      .bg(t.surface ?? t.hover)
      .text_size(10.5)
      .text_color(active ? t.foreground : t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(tooltip)
      .on_click(onClick)
      .child(label);
  }

  renderFooter(t) {
    let statusText = "Ready";
    let statusColor = t.dim;
    if (this.busy) {
      statusText = this.busyLabel || "Working…";
      statusColor = t.accent;
    } else if (this.statusMessage) {
      statusText = this.statusMessage.text;
      statusColor =
        this.statusMessage.level === "error"
          ? (t.ansi1 ?? t.blocked)
          : this.statusMessage.level === "warning"
            ? (t.ansi3 ?? t.done)
            : this.statusMessage.level === "success"
              ? (t.ansi2 ?? t.done)
              : t.muted;
    }

    const autoCheckOn = this.state?.settings?.autoCheck !== false;
    return h_flex()
      .h(32)
      .flex_none()
      .px(14)
      .gap(12)
      .items_center()
      .justify_between()
      .border_t(1)
      .border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(statusColor).child(statusText))
      .child(
        h_flex()
          .flex_none()
          .gap(8)
          .items_center()
          .child(
            this.footerPill(
              t,
              "mm-agentsync-toggle",
              this.agentSyncEnabled ? "Agent Sync: On" : "Agent Sync: Off",
              this.agentSyncEnabled,
              "Write Modman tracking rule to ~/.config/herdr-app/AGENTS.local.md so agents auto-register installed mods",
              (_e, cx) => this.onToggleAgentSync(cx)
            )
          )
          .child(
            this.footerPill(
              t,
              "mm-autocheck-toggle",
              autoCheckOn ? "Auto-check: On" : "Auto-check: Off",
              autoCheckOn,
              "Check tracked mods automatically on open (1h cooldown)",
              (_e, cx) => this.onToggleAutoCheck(cx)
            )
          )
          .child(div().text_size(11).text_color(t.dim).child("Esc to close"))
      );
  }

  render() {
    const t = theme();
    const counts = this.counts();
    const visible = this.filteredMods();
    const selected = this.mods.find((m) => m.name === this.selectedName) ?? visible[0] ?? null;
    const visibleLayouts = this.filteredLayouts();
    const selectedLayout = this.layouts.find((l) => l.name === this.selectedLayoutName) ?? visibleLayouts[0] ?? null;

    return v_flex()
      .id("modman-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.actionMenuOpen) this.actionMenuOpen = false;
          else if (this.layoutMenuOpen) this.layoutMenuOpen = false;
          else if (this.confirmDeleteKey) this.confirmDeleteKey = null;
          else if (this.keyFormMode !== "view") { this.keyFormMode = "view"; this.keyFormMod = null; this.editingKey = null; this.keyFormError = null; }
          else if (this.confirmDeleteLayout) this.confirmDeleteLayout = null;
          else if (this.pendingBackupDelete) this.pendingBackupDelete = null;
          else if (this.confirmDelete) this.confirmDelete = null;
          else if (this.pendingForceUpdate) this.pendingForceUpdate = null;
          else if (this.filterTab === "install") { this.filterTab = "installed"; this.installCandidates = null; }
          else closeOverlay(props()?.overlay);
          cx.notify();
          cx.stop_propagation();
        } else if (this.focusedInput === "key-chord" && this.keyFormMode !== "view") {
          // Capture mode: while the key field is focused, real presses become
          // normalized chords instead of typed text. Bare navigation keys keep
          // their normal meaning, and modifier-only presses are ignored so
          // holding Cmd before a combo doesn't leave "cmd" in the field.
          const ks = String(e.keystroke ?? "");
          const tokens = ks.split("-").filter(Boolean);
          const modifierOnly =
            tokens.length > 0 && tokens.every((tk) => CHORD_MODIFIER_TOKENS.has(tk)) && !ks.endsWith("-");
          const navKey = ["enter", "tab", "backspace", "left", "right", "up", "down"].includes(ks);
          if (ks && !modifierOnly && !navKey) {
            this.keyChordInput.set_value(ks);
            this.keyChordRaw = ks;
            this.keyFormError = null;
            cx.notify();
            cx.stop_propagation();
          }
        }
      })
      .size_full()
      .min_h(0)
      .bg(t.popover)
      .text_color(t.foreground)
      .child(this.renderHeader(t, counts))
      .child(this.renderFilterBar(t, counts))
      .child(
        this.filterTab === "install"
          ? this.renderInstallView(t)
          : this.filterTab === "layouts"
            ? h_flex()
              .flex_1()
              .min_h(0)
              .min_w(0)
              .child(this.renderLayoutList(t, visibleLayouts))
              .child(this.renderLayoutDetail(t, selectedLayout))
            : h_flex()
              .flex_1()
              .min_h(0)
              .min_w(0)
              .child(this.renderList(t, visible))
              .child(this.renderDetail(t, selected, counts))
      )
      .child(this.renderFooter(t));
  }
}
