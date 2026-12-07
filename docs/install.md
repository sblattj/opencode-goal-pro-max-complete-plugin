# Install

A full install is **two config entries in two different files plus a skill**.
The installer does all three; the manual route is below it, in case you would
rather see every byte before it lands.

## The easy way

```sh
npx -y opencode-goal-pro-max-complete-plugin install
```

The GitHub form, `npx -y github:sblattj/opencode-goal-pro-max-complete-plugin install`, installs the same thing straight from the repository.

No `npx` (or no Node yet)? The bootstrap script does the same thing, and falls
back to `git clone` + `node` when `npx` is missing:

```sh
curl -fsSL https://raw.githubusercontent.com/sblattj/opencode-goal-pro-max-complete-plugin/main/install.sh | sh
```

From a clone of this repository:

```sh
node scripts/cli.mjs install
```

The installer needs **Node 18 or newer** (that is all `npx` requires; no Bun
needed). The plugin itself is loaded and run by OpenCode, not by your Node.
Contributors building from a clone use Bun 1.3.14 for dependencies and tests: see
[CONTRIBUTING.md](../CONTRIBUTING.md).

Then **restart opencode**. The installer never calls a model and makes no
network call of its own — `npx` fetches the package, and after that everything
is local file copying.

### OpenCode 2

The installer above works unchanged on OpenCode 2. It writes the same entries,
OpenCode 2 reads them, and both the goal loop and the sidebar panel load.

OpenCode 2 can also install the plugin by itself:

```sh
opencode plugin add opencode-goal-pro-max-complete-plugin
```

That writes one entry to `plugins` in `opencode.json`. Nothing else is needed:

* **No `tui.json` entry.** OpenCode 2 loads the sidebar panel from the same entry.
* **No `command.goal` entry.** The plugin registers `/goal` itself. OpenCode 2 has
  a `/goal` of its own, and the plugin's command replaces it. An old
  `command.goal` entry does no harm.
* **No skill.** Only the installer copies the shipped skill. Add it with
  `npx -y opencode-goal-pro-max-complete-plugin install --skill-only`.

Use one way or the other, not both: having both entries at once is not tested.

The first time OpenCode 2 starts, it copies the plugin entries of `tui.json` into
its own `cli.json` and reads that file from then on. The installer never adds
anything to `cli.json`, but `install` removes stale entries for this plugin there
and `uninstall` removes its own.

### What it does

1. Copies the plugin (`dist/`, `package.json`, the type declarations, the
   licence) into `$XDG_DATA_HOME/opencode-goal-pro-max-complete-plugin`
   (`~/.local/share/…` by default), with an ownership marker beside it.
2. Adds one `plugin` entry — `file://<that directory>` — to OpenCode's global
   **server** config, i.e. the first of `opencode.jsonc`, `opencode.json`,
   `config.json` that already exists in `~/.config/opencode`, creating
   `opencode.json` when none does.
3. Adds the same entry to the global **TUI** config, `tui.json` (or `tui.jsonc`
   if that is what you have). This is a separate file and it is the only place
   the sidebar half is read from.
4. Copies the shipped skill to `~/.config/opencode/skill/using-the-goal-plugin/SKILL.md`.

Before it edits a config file it writes a snapshot beside it
(`opencode.json.20260907T214450Z.bak`), unless you pass `--no-backup`.

It is idempotent: a second run prints `Already installed (<version>)` and writes
nothing at all — not even a timestamp.

### Commands and flags

| Command | Effect |
| --- | --- |
| `install` | Wire both halves and install the skill. |
| `uninstall` | Remove this installer's entries, its plugin copy and its skill. |
| `status` | Print where everything is and whether each half is wired. |
| `verify` | Run the shipped installation verifier (no model call). |
| `help` | Usage. Also what a bare invocation prints. |

| Flag | Effect |
| --- | --- |
| `--dry-run` | Print every path and entry that would change; write nothing. |
| `--skill-only` | Install only the skill. |
| `--no-skill` | Install the plugin without the skill. |
| `--no-backup` | Do not snapshot a config file before editing it. |
| `--config-dir DIR` | Override OpenCode's global config directory. |
| `--data-dir DIR` | Override where the plugin copy is written. |
| `--json` | Machine-readable summary instead of the report. |
| `--version`, `-v` | Print the package version and exit. |
| `--help`, `-h` | Print the usage and exit. Also what a bare invocation prints. |

`--config-dir` and `--data-dir` take a directory, and a value that starts with
`-` is rejected as a typo rather than taken literally: `install --data-dir
--dry-run` is a usage error, not an install into a directory named `--dry-run`.
Write `--data-dir=-weird` if you really do have such a path.

Exit codes: `0` ok (including "already installed"), `1` failed, `2` usage error,
`3` refused on purpose — an unusable destination path, or a config file the
installer will not rewrite blind.

`GOAL_PLUGIN_REF=v1.5.3 sh install.sh` installs a specific ref instead of `main`.
It must be a **tag or a branch**: the `git clone` fallback passes it to
`git clone --branch`, which does not accept a commit SHA. `install.sh` passes
its arguments through, supplying `install` only when the first one is not
already a subcommand, so `sh install.sh status` and `sh install.sh uninstall`
work as written.

### What it will refuse to do

* **Install into a path containing `:` or `#`.** Those two characters break the
  TUI half and only the TUI half: the module loader splits a path at the first
  colon, so the host's runtime-module shim never runs, and the TUI runtime's own
  path helper truncates a path at the first `#`. Measured one factor at a time
  on the current runtime: a plain directory loads, `https:/` fails, `a:b` fails,
  `a#b` fails through the truncation. The server half is unaffected, which is
  exactly why this is worth refusing — the tools would work, `opencode debug
  config` would look right, and the sidebar would silently never appear.
* **Rewrite a config file it could not parse.** It prints the file and stops.
* **Write a rewrite that does not come out right.** Every edited config is
  re-parsed and re-checked against the entries it should hold *before* the write
  happens; a mismatch is exit `3` with nothing changed.
* **Delete a directory it did not create.** `uninstall` removes the plugin copy
  only when the ownership marker inside it names this package, and removes the
  installed skill only when the file still matches the shipped bytes.

One deliberate **non**-refusal: on Windows the drive colon in `C:\Users\…` is
exempt from the first rule, because every absolute Windows path has one and
refusing it would leave no installable destination at all. The install warns
instead — the TUI half is unverified on Windows, the server half and the skill
are not affected — so the sidebar not appearing there has a stated reason rather
than a silent one.

It *will* remove an entry naming an **older build of this same plugin** (the
previous package name, a `github:` spec, a tarball, another local copy) and say
so on its way past. That is not tidiness: both halves still export the
historical plugin id `opencode-goal-plugin`, and the TUI runtime rejects a
duplicate id outright, so a second entry does not add a plugin — it breaks the
one that is already there.

## The manual way

Two files in your global config directory (`~/.config/opencode`, or
`$XDG_CONFIG_HOME/opencode`).

`opencode.json` — the server half: the `/goal` command, the tools, the hooks,
the sidebar payload.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file:///Users/you/.local/share/opencode-goal-pro-max-complete-plugin"],
  "command": {
    "goal": {
      "description": "Set a session-scoped goal and auto-continue until complete.",
      "template": "$ARGUMENTS",
      "agent": "build"
    }
  }
}
```

`tui.json` — the TUI half: the sidebar goal panel. Nothing in `opencode.json`
registers it.

```json
{
  "$schema": "https://opencode.ai/tui.json",
  "plugin": ["file:///Users/you/.local/share/opencode-goal-pro-max-complete-plugin"]
}
```

Point both at a **directory** that contains `package.json` and `dist/` — a
checkout of this repository works. Three rules:

1. **Use an absolute `file://` URL with no trailing slash.** A relative path is
   resolved against the config file that declared it, and duplicate detection
   compares `file://` specs as exact strings, so `…/dir` and `…/dir/` are two
   plugins with one id — which is a rejection, not a second plugin.
2. **Do not point `tui.json` at a `github:` spec or a tarball URL.** OpenCode
   caches such a package in a directory whose name is the raw spec, which
   contains a `:` — see the refusal above. The server half loads from it; the
   sidebar never appears, with no error anywhere.
3. **Pick the right file.** Inside the global directory OpenCode merges
   `config.json`, then `opencode.json`, then `opencode.jsonc`, and the merge
   **replaces** arrays rather than concatenating them. If you have an
   `opencode.jsonc`, a `plugin` array written into `opencode.json` is silently
   discarded. (TUI configs are the friendly exception: their `plugin` arrays are
   unioned across files.) Comments and trailing commas are fine in any of them —
   every config file goes through the same JSONC parser.

### `opencode plugin … --global`

This is OpenCode 1 only; OpenCode 2 has [`opencode plugin add`](#opencode-2).
For the **server half only**, OpenCode's own CLI can write the entry:

```sh
opencode plugin file:///Users/you/.local/share/opencode-goal-pro-max-complete-plugin --global
```

It patches `opencode.json` for the server half and `tui.json` for the TUI half,
so for a local directory declaring both halves it does the same job. The
installer does not shell out to it, for three reasons: it needs the `opencode`
binary on `PATH`, it runs an npm install for anything that is not already a
local path, and when both `opencode.json` and `opencode.jsonc` exist it picks
the *opposite* one from the file the config loader lets win — writing into the
file that loses is a silent no-op.

## Upgrading

Re-run the installer. It rewrites the copy, leaves exactly one entry per file,
and reports what changed:

```sh
npx -y opencode-goal-pro-max-complete-plugin install
```

`status` tells you whether the copy is behind:

```sh
npx -y opencode-goal-pro-max-complete-plugin status
```

Both halves must be upgraded together — they are separate registrations, and an
older panel reading a newer payload quietly drops stats.

## Uninstalling

```sh
npx -y opencode-goal-pro-max-complete-plugin uninstall
```

Removes the config entries, the one OpenCode 2 copied into `cli.json` included
(snapshotting each file first), the skill it
installed, and the plugin copy. Anything it did not write is left alone, and it
says so when it leaves something behind.

## `OPENCODE_CONFIG` and friends

If you export `OPENCODE_CONFIG`, that file is loaded **in addition to** the
global directory and the two sources are unioned — an entry the installer writes
into the global file still takes effect, and you do not need to unset anything.
`OPENCODE_CONFIG_DIR` is different: it *replaces* the global config directory
for config, skills and TUI config alike, and the installer follows it.

## Troubleshooting

**The `/goal` command and the `goal_*` tools work, but there is no sidebar
panel.** On OpenCode 1 the TUI half is not registered. Check `tui.json` — not `opencode.json`
— and check that the path in it contains no `:` or `#`:

```sh
npx -y opencode-goal-pro-max-complete-plugin status
```

**OpenCode 2 says "1 plugin failed", or a goal is set but never continues.** The
installed copy is probably v1.5.3 or older; v1.5.3 does not work on OpenCode 2. Upgrade it
(see [Upgrading](#upgrading)) and restart OpenCode.

**Nothing loaded at all.** Config problems are logged, not fatal. Dump the
resolved config to a file (never a pipe — the output is large and a truncated
JSON error reads like a broken command) and look at `plugin` and
`plugin_origins`:

```sh
opencode debug config > /tmp/opencode-config.json
```

`plugin_origins` names the file each entry came from. If your entry is missing,
another file in the global directory replaced the array — see rule 3 above.

**The skill is not offered.** List what OpenCode found, again to a file:

```sh
opencode debug skill > /tmp/opencode-skills.txt
```

`using-the-goal-plugin` should be there with a `location` under your config
directory. Duplicate names are resolved by taking the first one found, so if
another tool already installs a skill with this name, yours may be shadowed.

**"already installed" but nothing works.** `status` prints every `plugin` entry
in every global config file, marks the one that is ours, and says which files
OpenCode will actually read.
