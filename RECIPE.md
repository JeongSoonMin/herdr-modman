# Modman

A native plugin manager dialog (`840×600` overlay) for Herdr that lists installed, disabled, and shipped mods, checks linked GitHub or `herdr.dev/mods` repositories for updates, updates all outdated mods or individual mods with automatic backup and `herdr-app check` verification, safely disables/enables mods while stashing layout and key references, deletes mods, and installs or discovers community mods.

![Modman](preview.png)

## What you see

- **Header (`46px`):** `Modman` title with live counters (`<active> active · <updates> updates · <disabled> disabled`) on the left, and action buttons on the right: `Check Updates`, `Update All` (highlighted in `solid` when updates > 0 and showing `Update All (<N>)`), `+ Install` / `Back to Mods` toggle, and `×` close button.
- **Filter & Search bar (`40px`, hidden in Install view):** Filter tabs (`Installed`, `Updates`, `Disabled`, `Shipped`, `All`) on the left and a live search `Input` (`240px` wide) on the right matching mod names, `owner/repo`, and layout names.
- **Master-detail body (normal mode):**
  - **Left list (`280px` wide, scrollable):** One row per matching mod showing its name, status badges (`Update`, `Modified`, `Disabled`, `Shipped`, `Symlink`), and source subtitle (`owner/repo`, `Git repo detected (unlinked)`, `Built-in Herdr mod`, or file count).
  - **Right detail pane (`flex_1`, scrollable):** Mod title, badges (`Self`, `Shipped`, `Disabled`, `Update Available`), short commit SHA (`old → new` when outdated), action bar (`Update` / `Check Update`, `Check`, `Disable` / `Enable`, `Rollback`, `Delete`), inline warning cards for local edits or check output, `Source & Tracking` card (with `GitHub ↗`, `Unlink`, or `Adopt` + inline link input for untracked mods), `Incoming Commits` card (up to 5 commits when an update is available), and `Details & References` card (`mod.json` summary, layouts, `keys.json` bindings, symlink target, disk path).
- **Install & Discover view (`+ Install` mode):**
  - Repository install card with URL `Input` (`owner/repo`, `github.com/...`, `herdr.dev/mods/...`), `Install` button, checkbox to merge non-conflicting `keys.json` shortcuts, and an inline candidate picker when a repository contains multiple mods under `mods/`.
  - Community discovery card querying GitHub `topic:herdr-mod` with filter `Input`, `Load Community Mods` button, star counts, descriptions, `↗` external link, and one-click `Install`.
- **Footer (`32px`):** Current task progress or last status message on the left, `Esc to close` hint on the right.

## How it behaves

- **Scanning & classification:** Reads `~/.config/herdr-app/installed.json` to mark shipped Herdr mods read-only, scans `~/.config/herdr-app/mods/` and `~/.config/herdr-app/data/modman/disabled/` (including symlinked mod directories), reads all `layouts/*.json` and `keys.json` for references, computes SHA-256 file hashes (ignoring `.git`, `node_modules`, `.DS_Store`, `jsconfig.json`, `*.d.ts`) to detect local edits, and inspects `.git` metadata on unlinked user mods so they can be adopted with one click.
- **Checking & updating:** Runs `git ls-remote` concurrently (up to 4 at a time) for tracked mods and fetches up to 5 incoming commit summaries via the GitHub API when `installedSha !== remoteSha`. Updating clones `--depth 1` into `data/modman/tmp/`, backs up the current mod to `data/modman/backups/<name>/`, copies the new files, and runs `herdr-app check`; if the check fails, it automatically restores the backup. `Update All` updates only enabled, non-shipped, non-symlink mods with available updates and skips mods with local edits unless individually force-updated.
- **Disabling & enabling:** `Disable` checks personal `layouts/*.json` (never touching shipped layouts); if detaching the mod would remove a root block, pane/stack header, or the sole child of a container, it aborts with a clear message. Otherwise it stashes removed layout nodes and matching `keys.json` bindings in `data/modman/state.json`, moves the mod (or symlink record) to `data/modman/disabled/<name>/`, and updates the personal files. `Enable` reverses the process and runs `herdr-app check`.
- **Deleting & self-uninstalling:** Permanently removes the mod from `mods/`, `disabled/`, and `backups/`, optionally detaches safe references from personal layouts and `keys.json`, and cleans `state.json`. `modman` prevents disabling itself, and supports self-uninstallation via `Uninstall Modman` (removing `mods/modman/`, optionally removing `data/modman/` when no disabled mods are stored, and closing the overlay automatically).
- **Keyboard:** `Esc` dismisses an open delete confirmation, force-update prompt, or Install view before closing the overlay.

## Built from

- `mods/modman/mod.json`: `place: "none"`, `overlay: { width: 840, height: 600 }`, command palette entry `Manage Mods (Modman)` calling `mod.open` with `{"name": "modman"}`.
- `mods/modman/main.js`: `class Modman extends View` using `gpui-kit` (`View`, `div`), `gpui-base` (`h_flex`, `v_flex`, `InputState`, `Input`), and `herdr` (`checking`, `closeOverlay`, `props`, `theme`).
- `mods/modman/store.js`: persistence in `data/modman/state.json`, backup/disabled directory management, recursive copy/remove using `fs/promises`, symlink checks (`test -L`, `readlink`), and SHA-256 hashing via `crypto`.
- `mods/modman/sources.js`: URL/shorthand parsing (`owner/repo`, `github.com`, `git@github.com`, `herdr.dev/mods`), `.git` detection, `git ls-remote`, shallow `git clone`, GitHub compare/commits and `topic:herdr-mod` search via `fetch`.
- `mods/modman/herdr-ops.js`: shipped registry parsing, layout tree & `keys.json` detach/restore helpers, mod scanning, `herdr-app check` runner, and lifecycle actions (`installModFromSource`, `updateMod`, `updateAllMods`, `rollbackMod`, `disableMod`, `enableMod`, `deleteMod`).
- `keys.json`: `"global": { "cmd-shift-x": "mod.open:modman" }`.

## Watch out

- Requires `git` on `PATH` for remote update checks and cloning repositories.
- Symlinked mods cannot be overwritten or rolled back in place by `Update`; pull updates in their target repository instead (disabling/enabling still stashes and restores the symlink).
- `herdr`'s `fs/promises` runtime only provides `readFile`, `writeFile`, `readdir`, `exists`, `unlink`, `rmdir`, and `mkdir`, so all directory operations are implemented recursively and guard against deleting paths outside `appHome()`.
- `checking()` is guarded in `init()` so `herdr-app check` performs no filesystem, git, or network side effects.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/modman` exits `0`.
- Opening `Manage Mods (Modman)` from the Command Palette or pressing `Cmd+Shift+X` opens the `840×600` Modman overlay showing installed and shipped mods.
- Linking or adopting a tracked mod and clicking `Check Updates` resolves its remote SHA and shows `Update` / `Update All (N)` when behind upstream.
- `Disable` moves a user mod to `data/modman/disabled/` and `Enable` restores it along with its personal layout/key references.
- Installing a repository from `+ Install` clones, validates with `herdr-app check`, and adds it to the `Installed` list.
