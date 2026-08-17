// `speed4.journey.toggle` — the one action. Open the strip, or close it.
//
// THE STATE FILE IS A HINT; `pane list` IS THE TRUTH. A pane can be closed by
// its own `q`, by `herdr pane close`, or by the tab going away, and only the
// first of those runs any of this plugin's code. So the recorded pane id is
// always checked against the panes herdr actually has before it is believed —
// otherwise the first press after a manual close would "close" a pane that was
// already gone and the second would be needed to open one.

import {
  context,
  forgetPane,
  herdr,
  herdrJson,
  journeyPane,
  journeyRoot,
  livePaneIds,
  paneCwd,
  paneIdOf,
  recordPane,
  sizeTo,
  splitTarget,
  TARGET_WIDTH,
  workspaceId,
  writeTarget,
} from "./lib.ts"

const ws = workspaceId()
if (ws === null) {
  process.stderr.write("speed4.journey: no workspace in the invocation context\n")
  process.exit(1)
}

const existing = journeyPane(ws)
if (existing) {
  // `plugin pane close` rather than `pane close`: it is a plugin-owned pane and
  // this is the door that knows that. The record goes either way — a close that
  // failed because the pane had already gone leaves nothing worth remembering.
  const ran = herdr(["plugin", "pane", "close", existing.pane_id])
  forgetPane(ws)
  process.stdout.write(
    ran.ok
      ? `speed4.journey: closed ${existing.pane_id}\n`
      : `speed4.journey: ${existing.pane_id} was already gone\n`,
  )
  process.exit(0)
}

// ------------------------------------------------------------------ opening
//
// The journey the strip should show is the one the FOCUSED pane is standing in,
// because that is the project the reader is working on — not the plugin's own
// directory, which is where a `[[panes]]` command would otherwise start.

const ctx = context()
const focused =
  (ctx.focused_pane_id as string | undefined) ??
  (ctx.pane?.pane_id as string | undefined) ??
  process.env.HERDR_PANE_ID ??
  null

// WHERE THE READER IS STANDING, which is all this plugin gets to state. Which
// journey covers it is `sf status --json`'s call, and the strip asks that itself
// — so an unrecorded folder is a fine thing to hand over: the pane says "no
// journey here" and keeps looking. There is deliberately NO `?? cwd` fallback on
// the root below, because substituting a folder for a journey is exactly how a
// stale `.sf` at `$HOME` ends up on screen looking correct.
const cwd =
  (focused ? paneCwd(focused) : null) ??
  (ctx.focused_pane_cwd as string | undefined) ??
  (ctx.worktree?.path as string | undefined) ??
  process.cwd()

const target = splitTarget(ws) ?? focused
if (target === null) {
  process.stderr.write(`speed4.journey: no pane in ${ws} to split\n`)
  process.exit(1)
}

const root = journeyRoot(cwd)
// Written BEFORE the pane opens, so `open.ts` reads it on its very first tick
// rather than starting on the plugin directory and jumping a second later.
writeTarget(ws, cwd)

const before = livePaneIds(ws)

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
  // The strip is for glancing at, so opening it must not take the keyboard away
  // from whatever the reader was typing in.
  "--no-focus",
  // A split has to be a split OF something, and naming it keeps the pane in the
  // workspace whose state file is about to record it. Herdr would fall back to
  // its own focused pane, which is USUALLY the same one — usually is not a
  // reason to leave a state file keyed by a workspace the pane is not in.
  "--target-pane",
  target,
  // NOT `--cwd`: a `[[panes]]` command is resolved against the plugin
  // directory, and moving its cwd is what makes `bun open.ts` fail to find
  // open.ts. The root travels as an env var instead.
  "--env",
  `SPEED4_JOURNEY_CWD=${cwd}`,
])

if (result === null) {
  process.stderr.write("speed4.journey: herdr refused to open the pane\n")
  process.exit(1)
}

/**
 * The new pane's id.
 *
 * `plugin.pane.open` answers `{"plugin_pane":{"entrypoint","plugin_id","pane":
 * {"pane_id",…}}}`, which is where this reads it from. The pane-list difference
 * behind it is the fallback for a herdr whose reply shape moved: one pane
 * opened, so one id appeared that was not there a moment ago.
 */
const opened =
  paneIdOf(result) ?? [...livePaneIds(ws)].find((id) => !before.has(id)) ?? null

if (opened === null) {
  process.stdout.write(`speed4.journey: opened the journey on ${cwd} (pane id unknown)\n`)
  process.exit(0)
}

// Named, so the pane reads as itself in the layout and in `pane list` rather
// than as an anonymous shell.
herdr(["pane", "rename", opened, "journey"])
// And sized: a split is half of what it split, which is either far too much of
// an editor or — in a tab that already has three panes — ten columns.
sizeTo(opened, TARGET_WIDTH)
recordPane(ws, opened, cwd, root)
process.stdout.write(`speed4.journey: opened ${opened} on ${root ?? `${cwd} (nothing recorded there)`}\n`)
