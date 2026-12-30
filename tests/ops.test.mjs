import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./herdr-hook.mjs", import.meta.url);
const stub = await import("./herdr-stub.mjs");
const { switchActiveLayout, checkModHealth, healthNote, attachModToLayout, compareModsForList } = await import("../mods/modman/herdr-ops.js");

test("compareModsForList puts an updated Modman first, above layout mods without updates", () => {
  // Modman is a place:none overlay, so it is never inActiveLayout; hasUpdate
  // must outrank inActiveLayout or a self-update never reaches the top.
  const layoutMod = { name: "aaa-layout-mod", shipped: false, inActiveLayout: true, enabled: true, hasUpdate: false, needsSync: false };
  const self = { name: "modman", shipped: false, inActiveLayout: false, enabled: true, hasUpdate: true, needsSync: false };
  assert.deepEqual([layoutMod, self].sort(compareModsForList).map((m) => m.name), ["modman", "aaa-layout-mod"]);
});

test("compareModsForList ranks hasUpdate above needsSync, then layout/enabled/name", () => {
  const syncOnly = { name: "aaa-sync", shipped: false, inActiveLayout: true, enabled: true, hasUpdate: false, needsSync: true };
  const update = { name: "zzz-update", shipped: false, inActiveLayout: false, enabled: true, hasUpdate: true, needsSync: false };
  const plain = { name: "mmm-plain", shipped: false, inActiveLayout: true, enabled: true, hasUpdate: false, needsSync: false };
  assert.deepEqual([plain, syncOnly, update].sort(compareModsForList).map((m) => m.name), ["zzz-update", "aaa-sync", "mmm-plain"]);
  const shipped = { name: "aaa-shipped", shipped: true, inActiveLayout: true, enabled: true, hasUpdate: false, needsSync: false };
  assert.deepEqual([shipped, plain].sort(compareModsForList).map((m) => m.name), ["mmm-plain", "aaa-shipped"]);
});

test("checkModHealth reports missingCli when no herdr-app binary can run", async () => {
  // Windows installs often have no `herdr-app` CLI on PATH; the update flows must then
  // report an explicit skip (missingCli) instead of pretending validation passed.
  stub.failCommands.add("herdr-app");
  try {
    const res = await checkModHealth(stub.appHome());
    assert.equal(res.ok, true); // a skipped check must not fail the operation itself
    assert.equal(res.missingCli, true);
    assert.match(res.output, /not found/i);
  } finally {
    stub.failCommands.delete("herdr-app");
  }
});

test("healthNote surfaces warnings and skipped validations", () => {
  assert.equal(healthNote(null), "");
  assert.equal(healthNote(undefined), "");
  assert.equal(healthNote({ ok: true }), "");
  assert.equal(healthNote({ ok: false, output: "boom" }), "Check warning: boom");
  assert.match(
    healthNote({ ok: true, missingCli: true, output: "herdr-app CLI not found on PATH; skipped check." }),
    /^Validation skipped — /,
  );
});

test("switchActiveLayout dispatches layout.switch with the trimmed name", () => {
  stub.runCalls.length = 0;
  switchActiveLayout("  jesomi-cozy  ");
  assert.deepEqual(stub.runCalls, [{ name: "layout.switch", args: { name: "jesomi-cozy" } }]);
});

test("switchActiveLayout rejects empty or non-string names without dispatching", () => {
  stub.runCalls.length = 0;
  assert.throws(() => switchActiveLayout(""), /name is required/);
  assert.throws(() => switchActiveLayout("   "), /name is required/);
  assert.throws(() => switchActiveLayout(null), /name is required/);
  assert.equal(stub.runCalls.length, 0);
});

// Re-enabling a mod must not hand the layout a foreign template block id: the
// layout's panel tabs / palette / keybindings select the block by its original
// id ("files"), while another layout's template may carry "files-2".
function stackLayout() {
  return {
    type: "root",
    children: [
      {
        id: "panel-body",
        type: "stack",
        active: "changes",
        children: [{ id: "changes", type: "block", content: { mod: "changes" } }],
      },
    ],
  };
}

const foreignTemplate = {
  layout: "jesomi-cozy",
  parentId: "panel-body",
  node: { id: "files-2", type: "block", content: { mod: "files-editor", props: { bare: true } } },
};

test("attachModToLayout prefers the remembered block id over a foreign template id", () => {
  const res = attachModToLayout(stackLayout(), "files-editor", {
    templates: [foreignTemplate],
    preferredId: "files",
  });
  assert.equal(res.changed, true);
  assert.equal(res.blockId, "files");
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.equal(pushed.id, "files");
  assert.equal(pushed.content.mod, "files-editor");
});

test("attachModToLayout keeps the template id when no remembered id is given", () => {
  const res = attachModToLayout(stackLayout(), "files-editor", { templates: [foreignTemplate] });
  assert.equal(res.changed, true);
  assert.equal(res.blockId, "files-2");
});

test("attachModToLayout falls back to the template id when the remembered one is taken", () => {
  const layout = stackLayout();
  layout.children[0].children.push({ id: "files", type: "block", content: { mod: "something-else" } });
  const res = attachModToLayout(layout, "files-editor", { templates: [foreignTemplate], preferredId: "files" });
  assert.equal(res.changed, true);
  assert.equal(res.blockId, "files-2");
});

test("attachModToLayout prefers the remembered id on the container path too", () => {
  const res = attachModToLayout(stackLayout(), "files-editor", { templates: [], preferredId: "files" });
  assert.equal(res.changed, true);
  assert.equal(res.blockId, "files");
  assert.equal(res.parentId, "panel-body");
});

test("attachModToLayout still prefers the palette id over the mod name without a remembered id", () => {
  const res = attachModToLayout(stackLayout(), "files-editor", { templates: [], paletteId: "files" });
  assert.equal(res.changed, true);
  assert.equal(res.blockId, "files");
});

// Starry nests sidebar blocks under "sidebar-panel" instead of "sidebar-lists"
// (cozy/diary). A template from a cozy-hosted mod must still land in the
// starry sidebar, preserving the template's sizing.
function starryLayout() {
  return {
    type: "root",
    children: [
      {
        id: "sidebar-panel",
        type: "column",
        children: [
          { id: "spaces", type: "block", content: { mod: "jesomi-tree" } },
          { id: "agents", type: "block", content: { mod: "sheet-side", props: { part: "agents" } } },
        ],
      },
      {
        id: "panel-body",
        type: "stack",
        children: [{ id: "files", type: "block", content: { mod: "files-editor", props: { bare: true } } }],
      },
    ],
  };
}

const cozySidebarTemplate = {
  layout: "jesomi-cozy",
  parentId: "sidebar-lists",
  node: { id: "llmon", type: "block", content: { mod: "llmon" }, size: { px: 120 }, min: 68, max: 360 },
};

test("attachModToLayout maps a sidebar-lists template into a starry sidebar-panel", () => {
  const res = attachModToLayout(starryLayout(), "llmon", { templates: [cozySidebarTemplate] });
  assert.equal(res.changed, true);
  assert.equal(res.placement, "template");
  assert.equal(res.parentId, "sidebar-panel");
  assert.equal(res.blockId, "llmon");
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.deepEqual(pushed.size, { px: 120 });
  assert.equal(pushed.content.mod, "llmon");
});

test("attachModToLayout maps a sidebar-panel template into a cozy sidebar-lists", () => {
  const layout = {
    type: "root",
    children: [
      { id: "sidebar-lists", type: "column", children: [{ id: "spaces", type: "block", content: { mod: "jesomi-tree" } }] },
    ],
  };
  const starryTemplate = { ...cozySidebarTemplate, layout: "jesomi-starry", parentId: "sidebar-panel" };
  const res = attachModToLayout(layout, "llmon", { templates: [starryTemplate] });
  assert.equal(res.changed, true);
  assert.equal(res.parentId, "sidebar-lists");
  assert.equal(res.blockId, "llmon");
});

test("attachModToLayout falls back to sidebar-panel when no template exists", () => {
  const res = attachModToLayout(starryLayout(), "macmon", { templates: [] });
  assert.equal(res.changed, true);
  assert.equal(res.parentId, "sidebar-panel");
});

test("attachModToLayout still refuses a sidebar mod when the layout has no sidebar container", () => {
  const layout = { type: "root", children: [{ id: "panel-body", type: "stack", children: [] }] };
  const res = attachModToLayout(layout, "llmon", { templates: [cozySidebarTemplate] });
  assert.equal(res.changed, false);
  assert.equal(res.reason, "container-missing");
});

// Diary styles sidebar blocks per-block (spaces / agents carry background,
// border, radius); a template block from cozy carries none and would render
// box-less. The inserted block must inherit the sibling card chrome.
function diaryLayout() {
  const card = (id, mod) => ({
    id, type: "block", content: { mod }, size: { weight: 1 }, min: 90,
    background: "surface_88", border: { width: 1, color: "border" }, radius: 10,
  });
  return {
    type: "root",
    children: [
      { id: "sidebar-lists", type: "column", padding: [4, 8], gap: 8, children: [card("spaces", "jesomi-tree"), card("agents", "sheet-side")] },
    ],
  };
}

test("attachModToLayout inherits per-block card chrome from diary siblings", () => {
  const res = attachModToLayout(diaryLayout(), "llmon", { templates: [cozySidebarTemplate] });
  assert.equal(res.changed, true);
  assert.equal(res.parentId, "sidebar-lists");
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.equal(pushed.background, "surface_88");
  assert.deepEqual(pushed.border, { width: 1, color: "border" });
  assert.equal(pushed.radius, 10);
  assert.deepEqual(pushed.size, { px: 120 }); // template sizing still wins
});

test("attachModToLayout inherits card chrome on the no-template container path too", () => {
  const res = attachModToLayout(diaryLayout(), "macmon", { templates: [] });
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.equal(pushed.background, "surface_88");
  assert.equal(pushed.radius, 10);
});

test("attachModToLayout keeps a template's own chrome instead of inheriting", () => {
  const tpl = {
    ...cozySidebarTemplate,
    node: { ...cozySidebarTemplate.node, background: "panel_88", radius: 14 },
  };
  const res = attachModToLayout(diaryLayout(), "llmon", { templates: [tpl] });
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.equal(pushed.background, "panel_88");
  assert.equal(pushed.radius, 14);
});

test("attachModToLayout adds no chrome when siblings have none (cozy / starry)", () => {
  const layout = {
    type: "root",
    children: [
      { id: "sidebar-lists", type: "column", children: [{ id: "spaces", type: "block", content: { mod: "jesomi-tree" } }] },
    ],
  };
  const res = attachModToLayout(layout, "llmon", { templates: [cozySidebarTemplate] });
  const pushed = res.updatedLayout.children[0].children.at(-1);
  assert.equal(pushed.background, undefined);
  assert.equal(pushed.border, undefined);
  assert.equal(pushed.radius, undefined);
});