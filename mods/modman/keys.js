import * as fs from "fs/promises";
import { appHome, readTextFile, writeTextFile } from "herdr";
import { joinPath, writeFileAtomic, writeJsonFile } from "./store.js";

// Keybinding management for ~/.config/herdr-app/keys.json. The pure helpers
// (parse*/list/find/apply*) never touch the filesystem so they are unit-testable
// under plain Node; the IO helpers wrap Herdr's limited fs/promises surface.

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function keysPath() {
  return joinPath(appHome(), "keys.json");
}

export function keysErrorPath() {
  return joinPath(appHome(), "keys.error");
}

// --- Section validation -----------------------------------------------------

const MODIFIER_TOKENS = new Set(["cmd", "ctrl", "control", "alt", "option", "shift"]);

/**
 * Validate a section input ("global", "terminal", "layout:<name>", "mod:<name>").
 * `known` (optional) carries { layouts, mods, existing } Sets: a section that is
 * already present in keys.json stays editable even when its layout/mod has since
 * been removed; brand-new targets must name something installed.
 */
// The section's name keeps its case: a layout/mod can legitimately be named
// with uppercase letters, and lowercasing it would break the binding.
function hasSection(existing, section) {
  if (existing.has(section)) return true;
  const needle = section.toLowerCase();
  for (const s of existing) {
    if (String(s).toLowerCase() === needle) return true;
  }
  return false;
}

export function parseSectionInput(raw, known = null) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { ok: false, error: "Section is required — global, terminal, layout:<name> or mod:<name>." };
  const lowered = trimmed.toLowerCase();
  if (lowered === "global" || lowered === "terminal") return { ok: true, section: lowered };
  const m = /^(layout|mod):(.+)$/.exec(trimmed);
  if (!m) return { ok: false, error: `Unknown section "${trimmed}" — use global, terminal, layout:<name> or mod:<name>.` };
  const kind = m[1];
  const name = m[2];
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, error: `Invalid ${kind} name "${name}" — use letters, digits, dots, dashes or underscores.` };
  }
  const section = `${kind}:${name}`;
  const existing = known?.existing instanceof Set ? known.existing : null;
  if (known && !(existing && hasSection(existing, section))) {
    const pool = kind === "layout" ? known.layouts : known.mods;
    if (pool instanceof Set && !pool.has(name)) {
      return { ok: false, error: `No ${kind} named "${name}" is installed — check the spelling or install it first.` };
    }
  }
  return { ok: true, section };
}

// --- Chord validation -------------------------------------------------------

// Conventional meanings of plain Ctrl+<key> in terminal programs (AGENTS.md).
const CTRL_LETTER_MEANINGS = {
  c: "copy / interrupt",
  d: "EOF / close",
  l: "clear screen",
  r: "reverse search",
  w: "cut word",
  a: "line start",
  e: "line end",
  u: "delete line backwards",
  k: "delete line forwards",
  z: "suspend / undo",
  "[": "escape",
};

/**
 * Validate and normalize a chord ("cmd-shift-k"). Deliberately lenient about
 * exotic keys — Herdr is the authority; a rejected file shows up as keys.error
 * and Modman rolls the write back. Catches obvious typos (spaces, modifier-only
 * chords) and warns about keys terminal programs rely on.
 */
export function parseChordInput(raw) {
  const chord = String(raw ?? "").trim().toLowerCase();
  if (!chord) return { ok: false, error: "Key is required — e.g. cmd-shift-k." };
  if (/\s/.test(chord)) {
    return { ok: false, error: 'Write the key as one hyphenated chord without spaces, e.g. "cmd-shift-k".' };
  }
  if (chord.length > 48) return { ok: false, error: "That is too long to be a valid key chord." };
  const tokens = chord.split("-").filter((tk) => tk !== "");
  // "cmd--" (the minus key) legitimately has no non-modifier token; only reject
  // chords that are nothing but modifier names ("ctrl-shift", "shift").
  if (tokens.length > 0 && tokens.every((tk) => MODIFIER_TOKENS.has(tk)) && !chord.endsWith("-")) {
    return { ok: false, error: `"${chord}" is only modifier keys — add the actual key at the end.` };
  }

  let warning = null;
  const ctrlLetter = /^(?:ctrl|control)-([a-z[])$/.exec(chord);
  if (ctrlLetter) {
    const meaning = CTRL_LETTER_MEANINGS[ctrlLetter[1]];
    warning = `Plain Ctrl+${ctrlLetter[1]} goes to terminal programs by default${meaning ? ` (${meaning})` : ""} — binding it takes that away from typing.`;
  } else if (/^(?:alt|option)-[a-z0-9]$/.test(chord)) {
    warning = "Option/Alt + letter or digit types special characters on many Mac keyboards — binding it takes those characters away from typing.";
  } else if (chord.length === 1) {
    warning = `A bare "${chord}" fires on every keystroke of that key — consider adding a modifier.`;
  }
  return { ok: true, chord, warning };
}

// --- Action validation ------------------------------------------------------

/**
 * Validate an action input. Accepts the string forms ("command", "name:value",
 * "send:<text>", "<mod>.<command>", "terminal") and the object form
 * {"command": "...", "args": {...}} (typed as JSON). Returns the normalized
 * action — a string, or a { command, args? } object.
 */
export function parseActionInput(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: false, error: 'Action is required — e.g. "mod.open:modman", "send:text", or {"command": …}.' };
  if (s.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(s);
    } catch (err) {
      return { ok: false, error: `Action JSON is invalid — ${err.message}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: 'The action must be a JSON object with a "command" string.' };
    }
    const command = typeof parsed.command === "string" ? parsed.command.trim() : "";
    if (!command) return { ok: false, error: 'The action object needs a non-empty "command" string.' };
    if (parsed.args !== undefined && (typeof parsed.args !== "object" || parsed.args === null || Array.isArray(parsed.args))) {
      return { ok: false, error: '"args" must be a JSON object — numbers, booleans, arrays and nesting inside it are fine.' };
    }
    const action = { command };
    if (parsed.args !== undefined) action.args = parsed.args;
    return { ok: true, action };
  }
  return { ok: true, action: s };
}

// --- Listing & lookup -------------------------------------------------------

/** Display order: global first, then layout:/mod: sections alphabetically, terminal last. */
export function sectionOrder(section) {
  if (section === "global") return 0;
  if (section.startsWith("layout:")) return 1;
  if (section.startsWith("mod:")) return 2;
  if (section === "terminal") return 3;
  return 4; // unknown sections stay visible but sort last
}

function isBindingMap(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Flatten keys.json into [{ section, chord, action }], sorted for display. */
export function listBindings(keysData) {
  const out = [];
  for (const [section, bindings] of Object.entries(isBindingMap(keysData) ? keysData : {})) {
    if (!isBindingMap(bindings)) continue; // malformed sections are skipped here but preserved on write
    for (const [chord, action] of Object.entries(bindings)) out.push({ section, chord, action });
  }
  out.sort(
    (a, b) =>
      sectionOrder(a.section) - sectionOrder(b.section) ||
      a.section.localeCompare(b.section) ||
      a.chord.localeCompare(b.chord)
  );
  return out;
}

/** The action registered at section+chord, or null when that slot is free. */
export function findBinding(keysData, section, chord) {
  const bindings = keysData?.[section];
  if (!isBindingMap(bindings)) return null;
  return Object.prototype.hasOwnProperty.call(bindings, chord) ? bindings[chord] : null;
}

/** True when an action opens <modName> as an overlay (string or object form). */
export function actionOpensMod(action, modName) {
  if (typeof action === "string") return action.trim() === `mod.open:${modName}`;
  if (action && typeof action === "object") {
    return String(action.command ?? "") === "mod.open" && action.args?.name === modName;
  }
  return false;
}

/**
 * Plan how to make `mod.open:<modName>` reachable from anywhere, without ever
 * clobbering an existing binding. Only a `global` binding opens the overlay from
 * any context — layout- or terminal-scoped ones do not — so those are ignored.
 * Pure — does not mutate keysData.
 * - `present`: a global binding already opens it; nothing to do.
 * - `add`: the target global chord is free; caller should upsert `binding`.
 * - `conflict`: global[chord] is taken by a different action; report it, leave it.
 */
export function planSelfOpenBinding(keysData, { modName, chord }) {
  const data = isBindingMap(keysData) ? keysData : {};
  const global = isBindingMap(data.global) ? data.global : {};
  for (const [c, action] of Object.entries(global)) {
    if (actionOpensMod(action, modName)) return { action: "present", section: "global", chord: c, binding: action };
  }
  const existing = findBinding(data, "global", chord);
  if (existing !== null) return { action: "conflict", chord, existing };
  return { action: "add", chord, binding: `mod.open:${modName}` };
}

/**
 * Plan moving Modman's own auto-registered shortcut off an old default chord
 * (early Windows builds registered ctrl-shift-x before switching to the Win-key
 * spelling). Only the mod's own registration qualifies: the legacy slot must still
 * open <modName>, so a user-created or since-repurposed binding is never touched,
 * and the target chord must be free or already open the same mod — anything else
 * leaves both bindings alone. Pure; the caller mutates with applyRemoveBinding +
 * applyUpsertBinding when the plan says "migrate".
 */
export function planLegacySelfChordMigration(keysData, { modName, legacyChord, chord }) {
  if (!legacyChord || !chord || legacyChord === chord) return { action: "skip" };
  if (!actionOpensMod(findBinding(keysData, "global", legacyChord), modName)) return { action: "skip" };
  const target = findBinding(keysData, "global", chord);
  if (target !== null && !actionOpensMod(target, modName)) return { action: "conflict", existing: target };
  return { action: "migrate", binding: `mod.open:${modName}` };
}

/**
 * Other sections that register the same chord. Legal by design (the more
 * specific section wins), so this is informational — never a conflict.
 */
export function findChordConflicts(keysData, section, chord) {
  const others = [];
  for (const [sec, bindings] of Object.entries(isBindingMap(keysData) ? keysData : {})) {
    if (sec === section || !isBindingMap(bindings)) continue;
    if (Object.prototype.hasOwnProperty.call(bindings, chord)) others.push({ section: sec, action: bindings[chord] });
  }
  return others;
}

// --- Mutations (pure) -------------------------------------------------------

/** Set section[chord] = action on a clone. Returns { data, created }. */
export function applyUpsertBinding(keysData, section, chord, action) {
  const data = cloneJson(isBindingMap(keysData) ? keysData : {});
  if (!isBindingMap(data[section])) data[section] = {};
  const created = !Object.prototype.hasOwnProperty.call(data[section], chord);
  data[section][chord] = cloneJson(action);
  return { data, created };
}

/**
 * Delete section[chord] on a clone. Empty non-global sections are dropped (same
 * convention as the mod-disable stash). Returns { data, removed }.
 */
export function applyRemoveBinding(keysData, section, chord) {
  const data = cloneJson(isBindingMap(keysData) ? keysData : {});
  if (!isBindingMap(data[section])) return { data, removed: false };
  if (!Object.prototype.hasOwnProperty.call(data[section], chord)) return { data, removed: false };
  delete data[section][chord];
  if (section !== "global" && Object.keys(data[section]).length === 0) delete data[section];
  return { data, removed: true };
}

// --- IO ---------------------------------------------------------------------

/**
 * Read keys.json fresh. Throws a user-facing error when the file exists but is
 * corrupt or unreadable for any other reason — callers must never overwrite it
 * blindly in that case, and a failed read must not be mistaken for "file absent"
 * (which would let the next save clobber real bindings). fs/promises reads have
 * no 1 MiB cap, unlike herdr's readTextFile.
 */
export async function readKeysFile() {
  let text;
  try {
    text = await fs.readFile(keysPath(), "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { data: {}, exists: false, raw: null };
    throw new Error(`Could not read keys.json (${err?.message ?? err}) — fix the file or its permissions before editing bindings here.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`keys.json is not valid JSON (${err.message}) — fix it in an editor before editing bindings here.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("keys.json must contain a JSON object of sections.");
  }
  return { data: parsed, exists: true, raw: text };
}

export async function writeKeysFile(data) {
  await writeJsonFile(keysPath(), data);
}

/**
 * CAS commit: write only while the file still matches `expected` (the raw text
 * readKeysFile returned). herdr's writeTextFile rejects a stale snapshot instead
 * of clobbering a concurrent edit; serialization matches writeKeysFile exactly.
 */
export async function writeKeysFileCas(data, expectedRaw) {
  await writeTextFile(keysPath(), `${JSON.stringify(data, null, 2)}\n`, expectedRaw ?? null);
}

/** Put back the exact previous file content (raw === null removes it). */
export async function restoreKeysRaw(raw) {
  const path = keysPath();
  if (raw === null || raw === undefined) {
    await fs.unlink(path).catch(() => {});
    return;
  }
  // Atomic tmp+mv (store helper): a rollback must never leave a half-written file.
  await writeFileAtomic(path, raw);
}

/** Herdr writes keys.error when it rejects the live file; null when absent. */
export async function readKeysError() {
  try {
    const text = await readTextFile(keysErrorPath());
    return text ?? null;
  } catch {
    return null;
  }
}