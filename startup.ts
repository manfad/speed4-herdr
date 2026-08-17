// `[[startup]]` — the journey is always there, on the right.
//
// Manfad's words: "always open at the right". So this does two things once, after
// herdr has restored its session and the API socket is up:
//
//   1. RESTORES every workspace that had a journey pane and has lost it — the
//      state file is exactly the list of those.
//   2. OPENS one in the FOCUSED workspace if it has none, which is what makes
//      the strip something you find already there rather than something you
//      remember to summon.
//
// It never opens a second one anywhere: herdr restores panes itself, so a
// recorded pane id that is still in `pane list` means the pane came back on its
// own and there is nothing owed.
//
// WHERE it points is not this file's call. A restored pane goes back to the
// directory it was last pointed at; a fresh one takes the focused pane's cwd, and
// `sf status --json` inside the strip decides which journey covers it. An
// unrecorded folder gets `no journey here` and a poll, which is the honest answer
// — and the one a plugin-side guess would have replaced with somebody else's
// journey, because a walk for `.sf` has no ceiling and `$HOME` often has one.
//
// `toggle` is still how you close it.

import {
  findSfTui,
  focusedWorkspaceId,
  herdr,
  herdrJson,
  INSTALL_HELP,
  journeyRoot,
  livePaneIds,
  openWorkspaceIds,
  paneCwd,
  paneIdOf,
  readState,
  recordPane,
  sizeTo,
  splitTarget,
  TARGET_WIDTH,
  writeTarget,
} from "./lib.ts"

if (findSfTui() === null) {
  // Said once, into the plugin log, rather than by opening a pane full of
  // instructions nobody asked for at boot.
  process.stderr.write(`${INSTALL_HELP}\n`)
  process.exit(0)
}

/** Open the strip as a right split in `ws`, pointed at `cwd`. */
function open(ws: string, cwd: string, why: string): void {
  const before = livePaneIds(ws)

  // A split has to be a split OF something. An empty workspace has nothing to
  // hang the strip beside, and inventing a tab for it would be this hook
  // reshaping a layout rather than filling one in.
  const target = splitTarget(ws)
  if (target === null) {
    process.stderr.write(`speed4.journey: no pane in ${ws} to split — skipped\n`)
    return
  }

  // The target first, so the pane starts on the right folder instead of resolving
  // one from the plugin directory and correcting itself a second later.
  writeTarget(ws, cwd)

  const result = herdrJson([
    "plugin",
    "pane",
    "open",
    "--plugin",
    "speed4.journey",
    "--entrypoint",
    "journey",
    "--placement",
    "split",
    "--direction",
    "right",
    "--no-focus",
    // The target names the workspace, and `--workspace` ALONGSIDE it is
    // rejected ("split and zoomed plugin panes target an existing pane; use
    // target_pane_id"), so this says which pane and nothing else.
    "--target-pane",
    target,
    // NOT `--cwd` — see toggle.ts.
    "--env",
    `SPEED4_JOURNEY_CWD=${cwd}`,
  ])

  if (result === null) {
    process.stderr.write(`speed4.journey: could not open the journey pane in ${ws}\n`)
    return
  }

  const opened = paneIdOf(result) ?? [...livePaneIds(ws)].find((id) => !before.has(id)) ?? null
  if (opened === null) {
    process.stdout.write(`speed4.journey: ${why} in ${ws} (pane id unknown)\n`)
    return
  }

  herdr(["pane", "rename", opened, "journey"])
  // A split is half of what it split, which is either far too much of an editor
  // or — in a tab that already has three panes — ten columns.
  sizeTo(opened, TARGET_WIDTH)
  recordPane(ws, opened, cwd, journeyRoot(cwd))
  process.stdout.write(`speed4.journey: ${why} ${opened} on ${cwd}\n`)
}

const state = readState()
const openWorkspaces = openWorkspaceIds()
const focused = focusedWorkspaceId()

/** Every workspace worth looking at: the ones that had a strip, and the live one. */
const candidates = new Set<string>(Object.keys(state))
if (focused !== null) candidates.add(focused)

if (candidates.size === 0) {
  process.stdout.write("speed4.journey: no workspace to open the journey in\n")
  process.exit(0)
}

for (const ws of candidates) {
  if (openWorkspaces.size > 0 && !openWorkspaces.has(ws)) {
    process.stdout.write(`speed4.journey: ${ws} is gone — nothing to restore\n`)
    continue
  }

  const record = state[ws]
  if (record && livePaneIds(ws).has(record.pane_id)) {
    process.stdout.write(`speed4.journey: ${record.pane_id} is already open\n`)
    continue
  }

  if (record) {
    open(ws, record.cwd, "restored")
    continue
  }

  // A workspace that has never had one — the focused workspace on a first run.
  // Point it where the reader is standing.
  const anchor = splitTarget(ws)
  const cwd = (anchor ? paneCwd(anchor) : null) ?? process.cwd()
  open(ws, cwd, "opened")
}
