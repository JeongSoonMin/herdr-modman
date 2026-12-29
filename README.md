# herdr-modman

Native plugin (mod) manager overlay for [Herdr](https://herdr.dev) (`modman`).

Manage all installed Herdr mods and layouts from a single `840×600` overlay without editing layout files—list installed mods, check for upstream updates, update individual mods or all outdated mods at once, enable/disable mods safely, delete mods, install and sync layouts from git sources, and discover community mods and layouts.

![Modman intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data mock — and the preview the Herdr gallery shows. The figures in the preview are sample data, not real usage.*

## Features

- **Mods Overview:** Lists user mods and disabled mods with status badges (`Update`, `Sync`, `Modified`, `Disabled`, `Symlink`), filter tabs (`Mods`, `Layouts`, `+ Install`) in the tab bar, and an `Open Folder` shortcut.
- **Layout Management:** The `Layouts` tab lists every personal layout with its upstream status; install layouts from GitHub / `herdr.dev/layouts` repositories (single files or the monorepo `layouts/` convention) via the `+ Install` tab's `Mod` / `Layout` switch, refresh a linked layout with one-click `Sync Latest`, discover community layouts tagged `herdr-layout`, remove a mod from the current layout without uninstalling it, and delete layouts safely — deleting the active layout is blocked. **Switch** the window to any listed layout — personal or shipped — from its detail header (`Switch`) or the ⋯ menu, so moving between looks no longer means cycling with `ctrl-shift-l`. Every sync snapshots the previous layout JSON; the detail view's **Backups** card lists those snapshots (newest first) with one-click **Restore** (the file you're replacing is snapshotted too) and inline-confirm **Delete**. Only the 3 most recent snapshots per layout are kept — older ones are pruned automatically, and deleting a layout removes its snapshots as well.
- **Keybindings (per mod):** Each mod's detail view carries a **Keybindings** card listing every binding that invokes it — its own `mod:<name>` section plus references from the `global` / `layout:<name>` sections — with add, edit (including moving a binding to another section or key), and delete via inline confirmation. The add form defaults the section to the layout currently showing (`layout:<name>`) and its key field captures real presses as normalized chords — no typing required. Every write re-reads the file fresh and refuses to overwrite an already-registered section+chord slot — duplicates are blocked with an error instead of silently replacing; the same chord in *other* sections is legal by design (the more specific section wins) and only earns a note. Chords terminal programs rely on (`ctrl-c`, `alt-<char>`, bare keys) warn before you save, a corrupt `keys.json` is surfaced instead of clobbered, and if Herdr rejects a written file (`keys.error`) the previous content is restored exactly.
- **Update All & Individual Update:** Checks linked GitHub / `herdr.dev/mods` repositories (with subpath-aware checking for monorepos and a `git`-less GitHub REST API fallback), auto-checks on startup with a toggleable 1-hour cooldown, previews incoming commit summaries, and updates either a single mod (`Update` / `Sync Latest` / `Reinstall`) or everything in one pass — the enabled mods with an update **or a missing baseline**, and every tracked layout likewise — with `Modman` itself updating last through a state handover, so the run summary survives the hot reload.
- **Safe Updates, Verification & Rollback:**
  - Computes SHA-256 file hashes to detect local edits before overwriting (`Force Update` option if you want to overwrite anyway).
  - Stores the replaced version as a timestamped snapshot (`data/modman/backups/<name>/<ts>-<sha>/`) before every update and automatically runs `herdr-app check`—if validation fails, it rolls back to that snapshot automatically. Only the 3 most recent snapshots per mod are kept; older ones are pruned automatically.
  - The mod detail view's **Backups** card lists that history (newest first) with one-click **Restore** and inline-confirm **Delete** — mirroring layouts — while **Rollback** in the action bar / ⋯ menu restores the newest snapshot directly. Flat backups left by older versions migrate into snapshots automatically.
- **In/Out of Layout (toggle switch):** The mod detail's switch adds or removes the mod from the layout you're in (personal layouts only, never shipped ones) — with safeguards against breaking root/sole-child layout containers. Removal keeps the files installed and remembers the block ids, so adding it back reuses the placement other layouts already use for it — sidebar lists, panel stacks, block ids from its palette — instead of appending a stray column at the layout root. Mods stored under `data/modman/disabled/` come back with their stashed layout and `keys.json` references restored.
- **Delete & Self-Uninstall:** Permanently deletes a mod and its backups, with an option to also strip its blocks and keybindings from personal layouts and `keys.json`. `Modman` also supports self-uninstallation (`Uninstall Modman`)—closing the overlay automatically and preserving any disabled mods in `data/modman/disabled/` if present.
- **Source Linking & Git Adoption:** Automatically detects `.git` repositories on existing or symlinked mods (`Adopt`), or lets you manually link any `owner/repo` (optionally with `/tree/<branch>/<subpath>`), GitHub URL, or `herdr.dev/mods/...` / `herdr.dev/layouts/...` URL — for both mods and layouts.
- **Agent Auto-Tracking (`AGENTS.local.md` + `.modman.json`):** Toggle `Agent Sync: On` in the footer (or install via `RECIPE.md`) to add a managed rule block to `~/.config/herdr-app/AGENTS.local.md`. When your Herdr agent installs another mod from GitHub/`herdr.dev/mods`, writing `mods/<name>/.modman.json` automatically registers that mod in Modman on the next scan.
- **Install & Community Discovery:** Install directly from GitHub / `herdr.dev/mods` URLs (including monorepos with multiple mods under `mods/` and optional `keys.json` merging), or browse public GitHub repositories tagged `herdr-mod` (mods) or `herdr-layout` (layouts).

## Prerequisites

- `git` on `PATH` (optional for public GitHub repositories—`modman` automatically falls back to the GitHub REST API and the `raw.githubusercontent.com` CDN if `git` is unavailable)
- `gh` (GitHub CLI, optional)—when logged in (`gh auth login`), API checks authenticate with its token instead of the anonymous 60 requests/hour quota
- `herdr-app` CLI (automatically linked at `~/.local/bin/herdr-app` by Herdr on macOS)

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install `https://github.com/JeongSoonMin/herdr-modman` using its `RECIPE.md`.

The recipe opens Modman once after installing (`herdr-app do mod.open --name modman`), so the window appears without touching the palette. A `place: "none"` overlay cannot start itself; only an installer (agent/script) can launch it on first install.

## Manual Installation

No layout cloning or JSON editing is required—`modman` runs as an overlay modal from the command palette or a global shortcut:

1. Copy `mods/modman/` into `~/.config/herdr-app/mods/modman/`.
2. Verify:
   ```sh
   herdr-app check ~/.config/herdr-app/mods/modman
   ```
3. Open it once — from the Command Palette (`Cmd+Shift+P` → **Manage Mods (Modman)**) or with `herdr-app do mod.open --name modman`. On first open Modman registers its own global shortcut in `~/.config/herdr-app/keys.json` when that chord is free: `Cmd+Shift+X` on macOS, `Win+Shift+X` on Windows (Herdr spells the platform modifier `cmd` everywhere, so both are the same `cmd-shift-x` chord), `Ctrl+Shift+X` on Linux. If the chord is already bound to something else it leaves that binding untouched and says so in the footer; you can then add a binding from the mod detail's **Keybindings** card.
   - To bind it yourself (or pick a different chord), merge into the `global` section of `~/.config/herdr-app/keys.json`:
     ```json
     "global": { "cmd-shift-x": "mod.open:modman" }
     ```
4. After that, open via `Cmd+Shift+X` (or your chosen chord) or the Command Palette.
5. *(Optional)* Click **`Agent Sync: Off`** in the bottom-right footer to switch it to **`Agent Sync: On`** so mods installed later by your Herdr agent are tracked automatically.

## Data & State Storage

All metadata, disabled mod archives, and update backups live inside Herdr's standard mod data directory:

- `~/.config/herdr-app/data/modman/state.json` — mod and layout source links, commit SHAs, file hashes, stashed layout/key references
- `~/.config/herdr-app/data/modman/disabled/<name>/` — disabled mods
- `~/.config/herdr-app/data/modman/backups/<name>/<ts>-<sha7>/` — timestamped snapshot of the mod version each update replaces (newest 3 kept; restorable/deletable from the mod detail's **Backups** card)
- `~/.config/herdr-app/data/modman/backups/layouts/` — previous version snapshot of a layout JSON taken before syncing or restoring it from upstream; only the 3 most recent per layout are kept (restorable/deletable from the layout detail view)

## Publishing to Herdr Gallery

To list this mod on `herdr.dev/mods`, push this repository to a public GitHub repo and add the repository topic `herdr-mod`.

## License

Licensed under the [MIT License](LICENSE).
