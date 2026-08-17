// What all four scripts need: the herdr CLI, the state file, and the journey.
//
// NO DEPENDENCIES. Bun's standard library and two subprocesses — `herdr` and
// `sf` — are the whole toolkit. A plugin that needs `bun install` before it
// works is a plugin that fails at `herdr plugin link`, because link does not
// run build commands.
//
// EVERY HERDR CALL GOES THROUGH `HERDR_BIN_PATH`. The raw socket differs
// between a Unix socket and a Windows named pipe; the CLI does not.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// ------------------------------------------------------------------- herdr

export const HERDR = process.env.HERDR_BIN_PATH ?? "herdr"

export interface Ran {
  ok: boolean
  stdout: string
  stderr: string
  status: number
}

/** Run the herdr CLI. Never throws — the caller decides what a failure means. */
export function herdr(args: string[]): Ran {
  const proc = Bun.spawnSync([HERDR, ...args], { stdout: "pipe", stderr: "pipe" })
  return {
    ok: proc.exitCode === 0,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    status: proc.exitCode ?? 1,
  }
}

/**
 * The `result` object out of a herdr CLI reply.
 *
 * The CLI prints the socket envelope verbatim — `{"id":…,"result":{…}}` — so
 * this unwraps one level and hands back `null` for anything that is not a
 * successful reply. `null` is a normal answer here: a pane that no longer
 * exists, a workspace that closed.
 */
export function herdrJson(args: string[]): Record<string, unknown> | null {
  const ran = herdr(args)
  if (!ran.ok) return null
  try {
    const body = JSON.parse(ran.stdout) as { result?: Record<string, unknown> }
    return body.result ?? null
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ context

/**
 * `HERDR_PLUGIN_CONTEXT_JSON`, parsed. Workspace, tab, focused pane, worktree
 * and agent when herdr has them for this invocation.
 */
export function context(): Record<string, any> {
  try {
    return JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}") as Record<string, any>
  } catch {
    return {}
  }
}

/** `HERDR_PLUGIN_EVENT_JSON`, parsed — the `{event, data}` envelope. */
export function event(): Record<string, any> {
  try {
    return JSON.parse(process.env.HERDR_PLUGIN_EVENT_JSON ?? "{}") as Record<string, any>
  } catch {
    return {}
  }
}

/** The workspace this invocation is about, from the env or the context JSON. */
export function workspaceId(): string | null {
  const ctx = context()
  return (
    process.env.HERDR_WORKSPACE_ID ??
    (ctx.workspace?.workspace_id as string | undefined) ??
    (ctx.workspace_id as string | undefined) ??
    null
  )
}

// -------------------------------------------------------------------- state
//
// `HERDR_PLUGIN_STATE_DIR/panes.json`, keyed by workspace id:
//
//   { "wR": { "pane_id": "wR:p1Z", "cwd": "/Users/manfad/speed4/tui",
//             "root": "/Users/manfad/speed4" } }
//
// `pane_id` is how `toggle` knows there is already a journey here and how
// `startup` knows one is owed after a restart.
//
// TWO PLACES, NOT ONE, and the difference is the whole of the ceiling rule.
// `cwd` is the folder the strip was POINTED at — a directory somebody's pane was
// standing in, and the only thing this plugin is entitled to state. `root` is the
// journey that ANSWERED for it, which only `sf status --json` can say, and it is
// held here for exactly one purpose: letting `retarget` tell a focus change that
// means something from one that does not. It is `null` when nothing is recorded
// there, which is a fact and not a gap.

export const STATE_DIR = process.env.HERDR_PLUGIN_STATE_DIR ?? join(process.cwd(), ".state")

export interface PaneRecord {
  pane_id: string
  cwd: string
  root: string | null
}

export type State = Record<string, PaneRecord>

function statePath(): string {
  return join(STATE_DIR, "panes.json")
}

export function readState(): State {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8")) as State
  } catch {
    return {}
  }
}

export function writeState(state: State): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`)
  } catch (e) {
    // State is a convenience, not the source of truth — `pane list` is. A
    // read-only state dir costs a double-open at worst, and saying so on
    // stderr puts it in the plugin log where it can be found.
    process.stderr.write(`speed4.journey: could not write state: ${String(e)}\n`)
  }
}

export function recordPane(ws: string, pane_id: string, cwd: string, root: string | null): void {
  const state = readState()
  state[ws] = { pane_id, cwd, root }
  writeState(state)
}

export function forgetPane(ws: string): void {
  const state = readState()
  delete state[ws]
  writeState(state)
}

// ------------------------------------------------------------------- target
//
// THE RETARGET CHANNEL, and the reason the pane never has to be closed and
// reopened to follow a `cd`.
//
// `open.ts` supervises the sidebar rather than being it: it spawns `sf-tui
// --sidebar <dir>`, watches this file, and respawns against the new directory
// when it changes. `retarget.ts` only writes the file. So a focus change costs
// one small write and one process restart INSIDE the existing pane — the pane
// id, its position in the layout and its size all survive.
//
// A DIRECTORY, NOT A ROOT. Nothing in this plugin is entitled to decide which
// journey covers a folder; `sf status --json` decides, and the strip asks it
// itself. So what travels down this channel is somewhere a pane was standing,
// and an unrecorded one is a perfectly good thing to send — the strip says "no
// journey here" and keeps looking, which is the honest answer and the one a
// plugin-side guess would have replaced with somebody else's journey.

export function targetPath(ws: string): string {
  return join(STATE_DIR, `target-${ws.replace(/[^A-Za-z0-9_.:-]/g, "_")}`)
}

export function readTarget(ws: string): string | null {
  try {
    const raw = readFileSync(targetPath(ws), "utf8").trim()
    return raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

export function writeTarget(ws: string, dir: string): void {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(targetPath(ws), `${dir}\n`)
}

// ---------------------------------------------------- coalescing the focus
//
// A `[[events]]` hook is a NEW PROCESS PER EVENT, so there is no in-memory timer
// to debounce with: walking a keyboard through four panes starts four of these,
// and each one that acted would restart the strip. The coalescing therefore has
// to live somewhere all four can see.
//
// THE CLAIM FILE. Each run stamps `request-<ws>` with a token of its own, sleeps,
// and then looks again: the token it reads back is the LAST run to have stamped
// it, so exactly one of the four proceeds and it is the newest. Everything
// expensive — `pane get`, `sf status --json`, the restart — happens after that
// check, which is the point: four focus changes cost one `sf status`, not four.

/** How long the focus has to settle before the strip is repointed. */
export const RETARGET_DEBOUNCE_MS = 500

export function requestPath(ws: string): string {
  return join(STATE_DIR, `request-${ws.replace(/[^A-Za-z0-9_.:-]/g, "_")}`)
}

/** A token no two runs share, even inside the same millisecond. */
export function newClaim(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function claim(ws: string, token: string): void {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(requestPath(ws), `${token}\n`)
}

export function readClaim(ws: string): string | null {
  try {
    const raw = readFileSync(requestPath(ws), "utf8").trim()
    return raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

/**
 * Is this run still the newest claim on the workspace?
 *
 * A missing file counts as ours: the state dir may have been cleared between the
 * claim and the check, and the alternative to proceeding is a focus change that
 * silently does nothing.
 */
export function stillMine(token: string, onDisk: string | null): boolean {
  return onDisk === null || onDisk === token
}

// ------------------------------------------------------------- the verdicts
//
// PURE, and separate from everything that spawns, because these are the two
// decisions worth being sure about: whether a focus event is worth waiting on at
// all, and whether the answer that comes back means anything.

export type Verdict = { act: true } | { act: false; reason: string }

const NO = (reason: string): Verdict => ({ act: false, reason })
const YES: Verdict = { act: true }

/**
 * Is this `pane.focused` event worth claiming? Cheap checks only — no spawns.
 *
 * The strip's OWN pane is skipped by id and not merely by "it resolves to the
 * same journey": a plugin that reacted to its own pane taking focus is one
 * restart away from a loop, and the restart itself moves focus.
 */
export function decideFocus(input: {
  paneId: string | null
  workspaceId: string | null
  journeyPaneId: string | null
}): Verdict {
  if (!input.paneId) return NO("no pane in the event")
  if (!input.workspaceId) return NO("no workspace in the event")
  // Nothing to repoint, and opening one off a focus change would be this plugin
  // deciding it wanted a split. Only `toggle` and `startup` open panes.
  if (!input.journeyPaneId) return NO("no journey pane in this workspace")
  if (input.journeyPaneId === input.paneId) return NO("the journey pane's own focus")
  return YES
}

/**
 * Does the newly focused pane belong to a different journey than the one on
 * screen?
 *
 * An UNRESOLVED folder is not a reason to repoint: moving focus to a pane in
 * `/tmp` should leave the journey you were reading on screen, not blank it.
 */
export function decideRepoint(input: {
  resolved: string | null
  showing: string | null
}): Verdict {
  if (input.resolved === null) return NO("nothing recorded where that pane is")
  if (input.resolved === input.showing) return NO("the same journey")
  return YES
}

// ------------------------------------------------------------------- panes

/** The workspace herdr has focused, or `null` if it will not say. */
export function focusedWorkspaceId(): string | null {
  const result = herdrJson(["workspace", "list"])
  const rows = (result?.workspaces as Array<{ workspace_id?: string; focused?: boolean }> | undefined) ?? []
  const focused = rows.find((w) => w.focused === true) ?? rows[0]
  return typeof focused?.workspace_id === "string" ? focused.workspace_id : null
}

/** Every workspace id herdr still has. */
export function openWorkspaceIds(): Set<string> {
  const result = herdrJson(["workspace", "list"])
  const rows = (result?.workspaces as Array<{ workspace_id?: string }> | undefined) ?? []
  return new Set(
    rows.map((w) => w.workspace_id).filter((id): id is string => typeof id === "string"),
  )
}

/** Every pane id herdr currently knows about, optionally in one workspace. */
export function livePaneIds(ws?: string | null): Set<string> {
  const result = herdrJson(["pane", "list", ...(ws ? ["--workspace", ws] : [])])
  const panes = (result?.panes as Array<{ pane_id?: string }> | undefined) ?? []
  return new Set(panes.map((p) => p.pane_id).filter((id): id is string => typeof id === "string"))
}

/** A tab's pane rectangles, and the area they divide. */
export interface Geometry {
  area: number
  panes: Array<{ pane_id: string; width: number; focused: boolean }>
}

/** `pane layout` for the tab a pane is in, reduced to widths. */
export function geometry(pane_id: string): Geometry | null {
  const result = herdrJson(["pane", "layout", "--pane", pane_id])
  const layout = result?.layout as
    | {
        area?: { width?: number }
        panes?: Array<{ pane_id?: string; focused?: boolean; rect?: { width?: number } }>
      }
    | undefined
  if (!layout?.panes) return null
  return {
    area: layout.area?.width ?? 0,
    panes: layout.panes
      .filter((p): p is { pane_id: string; focused?: boolean; rect?: { width?: number } } =>
        typeof p.pane_id === "string",
      )
      .map((p) => ({
        pane_id: p.pane_id,
        width: p.rect?.width ?? 0,
        focused: p.focused === true,
      })),
  }
}

/** One pane's current width in the tab it is in. */
export function widthOf(pane_id: string): number | null {
  return geometry(pane_id)?.panes.find((p) => p.pane_id === pane_id)?.width ?? null
}

/**
 * A pane in `ws` to split the strip off, or `null` for an empty workspace.
 *
 * REQUIRED, not a nicety: `plugin.pane.open` with `placement = "split"` refuses
 * a bare `--workspace` with "split and zoomed plugin panes target an existing
 * pane; use target_pane_id". `toggle` gets away without one because herdr fills
 * in the focused pane when no workspace is named; `startup` names a workspace
 * that is very often not the focused one, so it has to say which pane.
 *
 * THE WIDEST PANE IN THE FOCUSED PANE'S TAB, not the focused pane itself, and
 * that is a decision worth the extra call. A split takes half of whatever it
 * splits, so in a tab that already holds a big editor and a narrow log, splitting
 * the pane you happen to be standing in can hand the strip ten columns — which
 * is not a narrow surface, it is a column of ellipses. The roomiest neighbour is
 * what a person would take the space from by hand.
 */
export function splitTarget(ws: string): string | null {
  const result = herdrJson(["pane", "list", "--workspace", ws])
  const panes = (result?.panes as Array<{ pane_id?: string; focused?: boolean }> | undefined) ?? []
  const usable = panes.filter((p): p is { pane_id: string; focused?: boolean } =>
    typeof p.pane_id === "string",
  )
  const anchor = (usable.find((p) => p.focused) ?? usable[0])?.pane_id
  if (anchor === undefined) return null

  const geo = geometry(anchor)
  if (!geo || geo.panes.length === 0) return anchor
  let widest = geo.panes[0]!
  for (const pane of geo.panes) if (pane.width > widest.width) widest = pane
  return widest.pane_id
}

/**
 * Nudge a freshly-opened right-hand pane towards `target` columns.
 *
 * WHY AT ALL: `plugin pane open` has no `--ratio`, so a split is always half of
 * what it split. Half of a 144-column editor is 72, which is twice what the
 * strip was designed for and a lot of somebody's editor to take.
 *
 * SELF-CORRECTING, because the sign convention is not something to assume:
 * `--direction left` grows a right-hand pane and `right` shrinks it, but a pane
 * on the other side of its split reads the opposite way. Each pass re-measures,
 * and a width that moved AWAY from the target flips the direction for the next
 * one. Bounded hard at four passes — an unreachable target (a tab with no room)
 * leaves the pane at whatever the split gave it, which is not a failure.
 */
export function sizeTo(pane_id: string, target: number, passes = 4): void {
  let direction: "left" | "right" | null = null
  let last: number | null = null

  for (let pass = 0; pass < passes; pass++) {
    const geo = geometry(pane_id)
    const width = geo?.panes.find((p) => p.pane_id === pane_id)?.width
    if (geo === null || width === undefined || geo.area <= 0) return

    const off = width - target
    if (Math.abs(off) <= 3) return

    // Did the previous pass help? If it made things worse, we had the sign
    // backwards for this pane's side of the split.
    if (last !== null && direction !== null && Math.abs(off) > Math.abs(last - target)) {
      direction = direction === "left" ? "right" : "left"
    } else {
      direction = off > 0 ? "right" : "left"
    }
    last = width

    const amount = Math.min(0.3, Math.max(0.02, Math.abs(off) / geo.area))
    if (!herdr(["pane", "resize", "--pane", pane_id, "--direction", direction, "--amount", amount.toFixed(3)]).ok) {
      return
    }
  }
}

/** The columns the strip wants: `Frame`'s `SIDEBAR_WIDTH`, with room to spare. */
export const TARGET_WIDTH = 40

/** The recorded journey pane for a workspace, if herdr still has it. */
export function journeyPane(ws: string): PaneRecord | null {
  const record = readState()[ws]
  if (!record) return null
  return livePaneIds(ws).has(record.pane_id) ? record : null
}

/**
 * The pane id out of a `plugin.pane.open` reply.
 *
 * The shape is `{"plugin_pane":{"entrypoint","plugin_id","pane":{"pane_id",…}}}`.
 * Two flatter shapes are accepted too, because the alternative to reading three
 * spellings is a plugin that silently forgets which pane it opened the day the
 * reply gains a wrapper.
 */
export function paneIdOf(result: Record<string, unknown> | null): string | null {
  if (result === null) return null
  const nested = (result.plugin_pane as { pane?: { pane_id?: string } } | undefined)?.pane?.pane_id
  const flat = (result.pane as { pane_id?: string } | undefined)?.pane_id
  const bare = result.pane_id as string | undefined
  return nested ?? flat ?? bare ?? null
}

/** One pane's record — `cwd`, `foreground_cwd`, `workspace_id`, … */
export function paneInfo(pane_id: string): Record<string, any> | null {
  const result = herdrJson(["pane", "get", pane_id])
  return (result?.pane as Record<string, any> | undefined) ?? null
}

/**
 * Where a pane is standing — `foreground_cwd` first, because a shell that has
 * `cd`-ed reports the new folder there while `cwd` still names where it started.
 */
export function paneCwd(pane_id: string): string | null {
  const pane = paneInfo(pane_id)
  if (!pane) return null
  const cwd = (pane.foreground_cwd ?? pane.cwd) as string | null | undefined
  return typeof cwd === "string" && cwd.length > 0 ? cwd : null
}

// ---------------------------------------------------------------- the journey

export const SF = process.env.SF_BIN ?? "sf"

/**
 * The journey root recorded at or above `cwd`, or `null`.
 *
 * ASKED OF THE BINARY, NEVER GUESSED, and there is NO FALLBACK — a caller that
 * gets `null` must carry `null`, not substitute the cwd. `sf status --json`
 * answers with the `root` its own `project_root` walk resolved, ceiling included,
 * and that ceiling is the whole reason this function exists: a stale `.sf` left
 * at `$HOME` captures every folder underneath it, so a plugin that walked for
 * `.sf` itself — or that shrugged and used the cwd — would point the strip at
 * somebody else's journey and look right while doing it.
 *
 * An unrecorded folder answers `{"recording": false}` at exit 0, which is a
 * fact and not a failure.
 */
export function journeyRoot(cwd: string): string | null {
  try {
    const proc = Bun.spawnSync([SF, "status", "--json"], { cwd, stdout: "pipe", stderr: "pipe" })
    if (proc.exitCode !== 0) return null
    const doc = JSON.parse(proc.stdout.toString()) as { root?: string; recording?: boolean }
    if (doc.recording === false) return null
    return typeof doc.root === "string" ? doc.root : null
  } catch {
    return null
  }
}

// ------------------------------------------------------------------- sf-tui

/**
 * The strip's own launcher, in the order a machine is likely to have it:
 *
 *   1. `$SF_TUI`, for a one-off — `plugin pane open --env SF_TUI=…`.
 *   2. `sf-tui` on PATH, which is the installed shape.
 *   3. `sf-tui-path` in `HERDR_PLUGIN_CONFIG_DIR`, holding a path — the
 *      answer for a checkout that is not on PATH, and the reason this plugin
 *      works against `~/src/speed4/tui/sf-tui` without editing anyone's shell.
 *
 * `null` means "not installed", and every caller prints the same instructions
 * rather than failing silently in a pane nobody is looking at yet.
 */
export function findSfTui(): string | null {
  const fromEnv = process.env.SF_TUI
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const onPath = Bun.which("sf-tui")
  if (onPath) return onPath

  const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR
  if (configDir) {
    try {
      const named = readFileSync(join(configDir, "sf-tui-path"), "utf8").trim()
      if (named.length > 0 && existsSync(named)) return named
    } catch {
      // No pointer file — the common case once sf-tui is on PATH.
    }
  }
  return null
}

export const INSTALL_HELP = [
  "speed4.journey: no `sf-tui` found.",
  "",
  "  It ships in the speed4 checkout as tui/sf-tui. Either put it on PATH:",
  "    ln -s /path/to/speed4/tui/sf-tui ~/.local/bin/sf-tui",
  "",
  "  or point this plugin at it:",
  "    herdr plugin config-dir speed4.journey   # prints <config>",
  "    echo /path/to/speed4/tui/sf-tui > <config>/sf-tui-path",
  "",
  "  It needs bun (https://bun.sh) and `sf` on PATH.",
].join("\n")
