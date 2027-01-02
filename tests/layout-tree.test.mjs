// Pure layout-tree / keys / marker manipulation (herdr-ops.js): detach/restore
// round trips, unsafe-placement rules, key stashing, .modman.json marker parsing
// and the AGENTS.local.md sync-block management. These functions drive the
// install/update/disable flows but had no direct coverage.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
await import("./herdr-stub.mjs");
const ops = await import("../mods/modman/herdr-ops.js");

const SHA_40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function sampleLayout() {
  return {
    id: "root",
    type: "row",
    children: [
      {
        id: "sidebar",
        type: "column",
        children: [
          { id: "spaces", type: "block", content: { mod: "spaces" } },
          { id: "llmon", type: "block", content: { mod: "llmon" } },
        ],
      },
      {
        id: "work",
        type: "column",
        children: [
          { id: "tabs", type: "block", size: { px: 30 }, content: { mod: "tabs" } },
          { id: "main", type: "block", content: { tab: "active" } },
        ],
      },
    ],
  };
}

test("detachModFromLayout removes the mod's blocks and records where they were", () => {
  const layout = sampleLayout();
  const res = ops.detachModFromLayout(layout, "llmon");
  assert.equal(res.changed, true);
  assert.equal(res.unsafeReason, null);
  assert.equal(res.removals.length, 1);
  const [r] = res.removals;
  assert.equal(r.kind, "block");
  assert.equal(r.parentId, "sidebar");
  assert.equal(r.index, 1);
  assert.equal(r.node.id, "llmon");
  // The input tree is not mutated; the updated clone no longer references the mod.
  assert.equal(layout.children[0].children.length, 2);
  assert.equal(ops.findModReferencesInLayout(res.updatedLayout, "llmon").blockIds.length, 0);
});

test("restoreModToLayout puts a detached block back at its original index", () => {
  const layout = sampleLayout();
  const det = ops.detachModFromLayout(layout, "llmon");
  const res = ops.restoreModToLayout(det.updatedLayout, det.removals);
  assert.equal(res.changed, true);
  assert.deepEqual(res.updatedLayout, layout);
});

test("detach prunes option set entries for removed blocks (and restore brings them back)", () => {
  const layout = {
    id: "root",
    type: "column",
    options: {
      panel_opacity: {
        kind: "choice",
        default: "75",
        set: {
          "55": {
            sidebar: { background: "chrome_55" },
            statusbar: { background: "chrome_55" },
            panel: { background: "panel_55" },
          },
          "75": {
            sidebar: { background: "chrome_75" },
            statusbar: { background: "chrome_75" },
            panel: { background: "panel_75" },
          },
        },
      },
      pane_gaps: {
        kind: "choice",
        set: { "8": { sheet: { gap: 8 } } },
      },
    },
    children: [
      { id: "sidebar", type: "block", content: { mod: "spaces" } },
      { id: "statusbar", type: "block", size: { px: 30 }, content: { mod: "jesomi-statusbar" } },
      { id: "main", type: "block", content: { tab: "active" } },
    ],
  };
  const det = ops.detachModFromLayout(layout, "jesomi-statusbar");
  assert.equal(det.changed, true);
  assert.equal(det.updatedLayout.children.some((c) => c.id === "statusbar"), false);
  // No dangling reference may survive — Herdr rejects the layout with
  // `unknown node "statusbar"` while any option set still points at it.
  for (const choice of Object.values(det.updatedLayout.options.panel_opacity.set)) {
    assert.equal(choice.statusbar, undefined);
    assert.ok(choice.sidebar && choice.panel);
  }
  assert.deepEqual(det.updatedLayout.options.pane_gaps, layout.options.pane_gaps);
  assert.equal(
    det.removals.filter((r) => r.kind === "option_set_entry" && r.option === "panel_opacity" && r.nodeId === "statusbar").length,
    2,
  );
  const res = ops.restoreModToLayout(det.updatedLayout, det.removals);
  assert.equal(res.changed, true);
  assert.deepEqual(res.updatedLayout, layout);
});

test("restoreModToLayout skips a block that is already present", () => {
  const layout = sampleLayout(); // llmon is still in the tree
  const det = ops.detachModFromLayout(sampleLayout(), "llmon");
  const res = ops.restoreModToLayout(layout, det.removals);
  assert.equal(res.changed, false);
  assert.deepEqual(res.updatedLayout, layout);
});

test("detachModFromLayout refuses placements it cannot restore safely", () => {
  const rootBlock = { id: "root", type: "block", content: { mod: "llmon" } };
  const rootRes = ops.detachModFromLayout(rootBlock, "llmon");
  assert.equal(rootRes.changed, false);
  assert.match(rootRes.unsafeReason, /root block/i);

  const paneHeader = {
    id: "root",
    type: "column",
    children: [
      { id: "main", type: "block", content: { tab: "active", pane: { header: { content: { mod: "llmon" } } } } },
    ],
  };
  const headerRes = ops.detachModFromLayout(paneHeader, "llmon");
  assert.equal(headerRes.changed, false);
  assert.ok(headerRes.unsafeReason);

  // A container made only of the mod's blocks cannot lose them all.
  const allMine = {
    id: "root",
    type: "column",
    children: [
      { id: "a", type: "block", content: { mod: "llmon" } },
      { id: "b", type: "block", content: { mod: "llmon" } },
    ],
  };
  const allRes = ops.detachModFromLayout(allMine, "llmon");
  assert.equal(allRes.changed, false);
  assert.ok(allRes.unsafeReason);
});

test("detach handles root fields, link handlers and floating blocks", () => {
  const layout = {
    id: "root",
    type: "column",
    terminal_menu: "llmon",
    toast: "llmon",
    link_handlers: ["my-viewer", "llmon"],
    children: [
      {
        id: "main",
        type: "block",
        content: { tab: "active" },
        floating: [
          { id: "board", content: { mod: "llmon" } },
          { id: "other", content: { mod: "x" } },
        ],
      },
    ],
  };
  const res = ops.detachModFromLayout(layout, "llmon");
  const kinds = res.removals.map((r) => r.kind).sort();
  assert.deepEqual(kinds, ["floating", "link_handler", "root_field", "root_field"]);
  assert.equal(res.updatedLayout.terminal_menu, undefined);
  assert.equal(res.updatedLayout.toast, undefined);
  assert.deepEqual(res.updatedLayout.link_handlers, ["my-viewer"]);
  assert.equal(res.updatedLayout.children[0].floating.length, 1);
  assert.equal(res.updatedLayout.children[0].floating[0].id, "other");
});

test("detach re-points a stack's active child when that child is removed", () => {
  const layout = {
    id: "root",
    type: "stack",
    active: "llmon-block",
    children: [
      { id: "other-block", type: "block", content: { mod: "x" } },
      { id: "llmon-block", type: "block", content: { mod: "llmon" } },
    ],
  };
  const res = ops.detachModFromLayout(layout, "llmon");
  assert.equal(res.updatedLayout.active, "other-block");
  assert.ok(res.removals.some((r) => r.kind === "stack_active" && r.value === "llmon-block"));
});

test("findModReferencesInLayout collects ids, root fields and unsafe placements", () => {
  const layout = sampleLayout();
  layout.terminal_menu = "llmon";
  const refs = ops.findModReferencesInLayout(layout, "llmon");
  assert.deepEqual(refs.blockIds, ["llmon"]);
  assert.deepEqual(refs.rootFields, ["terminal_menu"]);
  assert.equal(refs.hasUnsafePlacement, false);
  assert.equal(ops.findModReferencesInLayout(null, "llmon").blockIds.length, 0);
});

test("extractModKeys stashes the mod's bindings; empty non-global sections go", () => {
  const keys = {
    global: { "cmd-shift-o": "layout.toggle:llmon", "cmd-t": "tab.new" },
    "layout:jesomi-cozy": { "cmd-g": "llmon.toggle" },
    "mod:llmon": { "cmd-x": "llmon.x" },
  };
  const ex = ops.extractModKeys(keys, "llmon", ["llmon-block"]);
  assert.equal(ex.changed, true);
  assert.equal(ex.updatedKeys.global["cmd-shift-o"], undefined);
  assert.equal(ex.updatedKeys.global["cmd-t"], "tab.new");
  assert.equal(ex.updatedKeys["layout:jesomi-cozy"], undefined);
  assert.equal(ex.updatedKeys["mod:llmon"], undefined);
  assert.deepEqual(Object.keys(ex.stashedKeys).sort(), ["global", "layout:jesomi-cozy", "mod:llmon"]);
  // Nothing to do for an unrelated mod.
  const none = ops.extractModKeys(keys, "other-mod", []);
  assert.equal(none.changed, false);
});

test("restoreModKeys puts bindings back and skips chords the user rebound", () => {
  const keys = { global: { "cmd-shift-o": "layout.toggle:llmon", "cmd-t": "tab.new" } };
  const ex = ops.extractModKeys(keys, "llmon", []);
  const restored = ops.restoreModKeys(ex.updatedKeys, ex.stashedKeys);
  assert.equal(restored.changed, true);
  assert.equal(restored.updatedKeys.global["cmd-shift-o"], "layout.toggle:llmon");
  assert.deepEqual(restored.skippedConflicts, []);

  // The chord was rebound while the mod was disabled: the user's binding wins.
  const conflict = ops.restoreModKeys({ global: { "cmd-shift-o": "space.select:1" } }, ex.stashedKeys);
  assert.equal(conflict.updatedKeys.global["cmd-shift-o"], "space.select:1");
  assert.equal(conflict.skippedConflicts.length, 1);
  assert.equal(conflict.skippedConflicts[0].section, "global");
});

test("restoreModKeys rejects prototype-pollution and malformed remote keys.json content", () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":"yes"}}');
  const res = ops.restoreModKeys({ global: { "cmd-t": "tab.new" } }, polluted);
  assert.equal(({}).polluted, undefined);
  assert.equal(res.changed, false);
  assert.equal(res.updatedKeys.global["cmd-t"], "tab.new");

  // Forbidden section/chord names, bad actions and array sections are skipped.
  const nasty = JSON.parse('{"mod:x":{"__proto__":"mod.open:x","constructor":{"command":"mod.open:x"},"cmd-k":"mod.open:x"},"global":{"cmd-k":123,"cmd-j":{"command":"mod.open:x"},"cmd-l":"mod.open:x"},"toString":{"a":"b"},"mod:a b":{"x":"y"}}');
  const res2 = ops.restoreModKeys({}, nasty);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.keys(res2.updatedKeys).sort().join(","), "global,mod:x");
  assert.deepEqual(res2.updatedKeys["mod:x"], { "cmd-k": "mod.open:x" });
  assert.deepEqual(res2.updatedKeys.global, { "cmd-j": { command: "mod.open:x" }, "cmd-l": "mod.open:x" });

  // Inherited Object.prototype names are not treated as existing bindings.
  const res3 = ops.restoreModKeys({}, { global: { toString: "mod.open:x" } });
  assert.equal(res3.changed, true);
  assert.equal(res3.updatedKeys.global.toString, "mod.open:x");
});

test("parseModmanMarker accepts repo/url/branch/subpath/sha variants and rejects junk", () => {
  const m1 = ops.parseModmanMarker({ repo: "owner/repo", sha: SHA_40.toUpperCase() });
  assert.equal(m1.source.repo, "repo");
  assert.equal(m1.installedSha, SHA_40);

  const m2 = ops.parseModmanMarker({ url: "https://github.com/o/r.git", subpath: "/mods/x/", commit: SHA_40 });
  assert.equal(m2.source.subpath, "mods/x");
  assert.equal(m2.installedSha, SHA_40);

  assert.equal(ops.parseModmanMarker(null), null);
  assert.equal(ops.parseModmanMarker({ branch: "main" }), null); // no repo/url
  assert.equal(ops.parseModmanMarker({ repo: "   " }), null);
  // Untrusted marker subpaths must not escape the clone directory.
  assert.equal(ops.parseModmanMarker({ repo: "o/r", subpath: "../../etc" }), null);
  assert.equal(ops.parseModmanMarker({ repo: "o/r", subpath: "..\\..\\etc" }), null);
  assert.equal(ops.parseModmanMarker({ repo: "o/r", subpath: "C:/Windows" }), null);
});

test("AGENTS.local.md sync block upsert keeps the person's notes and removes cleanly", () => {
  const notes = "# My notes\n\n- prefer dark themes\n";
  const withBlock = ops.upsertAgentSyncBlock(notes);
  assert.equal(ops.hasAgentSyncBlock(withBlock), true);
  assert.match(withBlock, /# My notes/);
  assert.match(withBlock, /prefer dark themes/);

  // Upserting twice does not stack a second block.
  const twice = ops.upsertAgentSyncBlock(withBlock);
  assert.equal(twice.split(ops.AGENT_SYNC_START).length - 1, 1);

  const back = ops.removeAgentSyncBlock(twice);
  assert.equal(ops.hasAgentSyncBlock(back), false);
  assert.match(back, /prefer dark themes/);

  // A block-only file removes to null — the caller deletes the file instead.
  assert.equal(ops.removeAgentSyncBlock(ops.upsertAgentSyncBlock(null)), null);
  assert.equal(ops.hasAgentSyncBlock(null), false);
  assert.equal(ops.hasAgentSyncBlock(""), false);
});