# speed4.journey — the journey in a herdr pane

A read-only column beside your work: every anchor in the journey, newest first,
grouped by whose turn sealed it. Press `enter` on one and the files that turn
changed open inline underneath it.

```
┌ journey ───────────────────────┐
│ ⚡ speed4 · speed4             │
│ 84 anchors · 3 timelines       │
│ Anchors (84)              1/84 │
│                                │
│   ◆ Working tree               │
│     3 changes unrecorded · ✎ 1 │
│                                │
│ claude-code             12 · 2h│
│ ❯⚡ wire the reader to the …    │
│     current · ✎ 2 · 2h · 5ff4… │
│      3 files          +12 -3   │
│      ▾ src             +9 -3   │
│        M main.rs       +9 -3   │
│      M a.txt           +3 -0   │
│      A logo.png             —  │
│   ● another road entirely      │
│     3h · 9d0b5dc3 · post       │
│ j/k · enter · r refresh · q quit│
└────────────────────────────────┘
```

In the journey, `⚡` forked the tree, `●` is the tip of its timeline, `⑂` is not
on the timeline you are standing on, `✎ N` is how many notes are waiting there,
and a dimmed row is one from before the last push. In an open block, `A`/`M`/`D`
is what happened to the file, `+n -m` is how many lines, and an em dash means core
had no lines to count — a binary, a symlink.

**One open at a time.** Opening a row closes whichever row was open. `enter` on
the open row, or on its `N files` header, closes it.

**One cursor.** `j`/`k`/`g`/`G` walk the journey's rows and, while a row is open,
the file rows under it — no panes, no modes, never two cursors on screen. The
wheel scrolls the column.

**It is read-only and it stays read-only.** `enter` opens and closes, `r`
re-reads, `q` closes the pane. There is no diff text, no travel, no notes, no
dialogs. `enter` on a directory row folds it; on a file row it does nothing, which
is what a read-only file list has to offer. For everything else, run the full
`sf-tui` in a pane of its own.

The plugin is thin chrome. Everything on screen is `sf-tui --sidebar`, which
follows the journey itself with a 2s `sf fingerprint` poll — a seal landing in
another pane shows up here within two seconds, with nothing watching `.sf/` and
no events flowing through herdr.

Run `bun test` in this directory for the decision logic — the branches whose
correct behaviour is to do nothing, which is exactly what a screenshot cannot show.

## Install

```sh
herdr plugin install manfad/speed4-herdr
```

For local development, link the checkout instead:

```sh
herdr plugin link /path/to/speed4-herdr
```

### It needs

- [**bun**](https://bun.sh) — the four scripts are Bun files with no dependencies,
  so there is nothing to install and `plugin link` runs no build.
- **`sf`** on PATH — the speed4 engine ([github.com/manfad/speed4](https://github.com/manfad/speed4)). Everything on screen came out of
  `sf … --json`.
- **`sf-tui`** on PATH — the reader. It ships in the speed4 checkout as
  `tui/sf-tui`:

  ```sh
  ln -s /path/to/speed4/tui/sf-tui ~/.local/bin/sf-tui
  ```

  Or, without touching your PATH, point the plugin at it:

  ```sh
  herdr plugin config-dir speed4.journey        # prints <config>
  echo /path/to/speed4/tui/sf-tui > <config>/sf-tui-path
  ```

  Missing entirely, the pane prints these instructions instead of the journey.

## Use it

```sh
herdr plugin action invoke speed4.journey.toggle          # open, or close
herdr plugin pane open --plugin speed4.journey --entrypoint journey
```

A key is better. In your herdr config:

```toml
[[keys.command]]
key = "prefix+a"
type = "plugin_action"
command = "speed4.journey.toggle"
description = "toggle the speed4 journey"
```

## What each piece does

| file | when it runs | what it does |
|---|---|---|
| `open.ts` | the pane's own command | supervises `sf-tui --sidebar <root>`; restarts it in place when the target changes |
| `toggle.ts` | the `toggle` action | opens the strip as a right split (`--no-focus`), sized to ~40 columns, or closes the one already here |
| `startup.ts` | `[[startup]]`, once after herdr restores | puts the strip back where it was, and opens one in the focused workspace if it has none |
| `retarget.ts` | `[[events]] on = "pane.focused"` | after a 500ms settle, if the newly focused pane belongs to a different journey, repoints the strip |

Things worth knowing, because most of them are about what the plugin does **not**
do:

- **The journey is always there, on the right.** `startup` opens one in the
  focused workspace if it has none, and puts back the ones a restart lost. `toggle`
  is how you close it.
- **`retarget` never opens.** No journey pane in the workspace means a focus
  change does nothing at all — a focus change is not a request for a split.
- **Focus changes are coalesced, 500ms, last one wins.** A `[[events]]` hook is a
  new process per event, so walking a keyboard across four panes starts four of
  them. Each stamps a claim file and sleeps; only the newest goes on. Everything
  expensive happens after that, so four focus changes cost **one**
  `sf status --json`, not four — and a focus change inside one project costs
  nothing at all beyond that one call.
- **The strip is restarted, not reopened.** `retarget` writes one file;
  `open.ts` is watching it and replaces its child. The pane id, its place in the
  layout and its size all survive.
- **Nothing here decides which journey covers a folder.** `sf status --json` does,
  and the strip asks it itself. What travels between these scripts is a
  *directory* — somewhere one of your panes was standing — and an unrecorded one
  is a fine thing to send: the pane says `no journey here` and keeps looking. That
  is deliberate and it is load-bearing: a walk for `.sf` has no ceiling, and a
  stale `.sf` in your home directory would otherwise put somebody else's journey on
  screen looking perfectly correct.
- **It splits the widest pane in the tab, then sizes itself to ~40 columns.** A
  split takes half of whatever it splits and `plugin pane open` has no `--ratio`,
  so splitting the pane you happen to be standing in can hand the strip ten
  columns in a tab that already has three panes. The roomiest neighbour is where a
  person would take the space from, and one `pane resize` pass brings it back down
  to a sidebar. Resize it afterwards however you like — under 24 columns the strip
  drops the file list and keeps the journey rather than showing you two columns of
  ellipses.

## State

`HERDR_PLUGIN_STATE_DIR` holds:

- `panes.json` — `{ "<workspace id>": { "pane_id", "cwd", "root" } }`, so nothing
  double-opens and a restart knows what to put back. It is a hint, always
  checked against `herdr pane list` before it is believed. `cwd` is where the strip
  was pointed; `root` is the journey that answered for it (`null` when none), kept
  only so a focus change can tell whether it means anything.
- `target-<workspace id>` — the directory the strip should be showing. The
  retarget channel, and the whole of it.
- `request-<workspace id>` — the newest focus claim. How four hook processes agree
  that one of them acts.

`HERDR_PLUGIN_CONFIG_DIR` holds one optional file, `sf-tui-path`.

Nothing here is precious: delete the state dir and the next `toggle` rebuilds it.
