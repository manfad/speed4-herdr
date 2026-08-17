// The decisions, without herdr and without `sf`.
//
// Everything in `lib.ts` that spawns something is exercised by running the plugin
// against a real herdr; what CANNOT be exercised that way is the thing this file
// is for — the branches where the right behaviour is to do nothing.
//
// A `pane.focused` hook is a new process per event, so its coalescing lives in a
// file rather than a timer, and its "should I act at all" is a pair of pure
// functions. Both are the difference between a strip that follows the reader and
// a strip that restarts four times while somebody walks a keyboard across a tab —
// and neither shows up in a screenshot.
//
//   bun test            (from herdr-plugin/)

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let dir: string
let saved: string | undefined

beforeEach(() => {
  saved = process.env.HERDR_PLUGIN_STATE_DIR
  dir = mkdtempSync(join(tmpdir(), "speed4-journey-"))
  process.env.HERDR_PLUGIN_STATE_DIR = dir
})

afterEach(() => {
  if (saved === undefined) delete process.env.HERDR_PLUGIN_STATE_DIR
  else process.env.HERDR_PLUGIN_STATE_DIR = saved
  rmSync(dir, { recursive: true, force: true })
})

/**
 * `lib.ts` reads `HERDR_PLUGIN_STATE_DIR` once, at import, the way a one-shot
 * hook process does — so each test imports it fresh, after the env is set. A
 * cache-busting query is the only way to get a second copy out of Bun's module
 * registry.
 */
async function fresh() {
  return (await import(`./lib.ts?${Math.random()}`)) as typeof import("./lib.ts")
}

// -------------------------------------------------------------- decideFocus

describe("decideFocus", () => {
  const base = { paneId: "wR:p9", workspaceId: "wR", journeyPaneId: "wR:p21" }

  test("acts on a focus change to another pane", async () => {
    const { decideFocus } = await fresh()
    expect(decideFocus(base)).toEqual({ act: true })
  })

  test("does nothing when there is no journey pane to repoint", async () => {
    const { decideFocus } = await fresh()
    // The important half of this: it does not OPEN one. A focus change is not a
    // request for a split — only `toggle` and `startup` open panes.
    const verdict = decideFocus({ ...base, journeyPaneId: null })
    expect(verdict.act).toBe(false)
    expect(verdict).toMatchObject({ reason: "no journey pane in this workspace" })
  })

  test("does nothing when the journey pane is the one that took focus", async () => {
    const { decideFocus } = await fresh()
    // Skipped BY ID, not by "it resolves to the same journey": a restart moves
    // focus, so a plugin that reacted to its own pane is one restart from a loop.
    const verdict = decideFocus({ ...base, paneId: "wR:p21" })
    expect(verdict.act).toBe(false)
    expect(verdict).toMatchObject({ reason: "the journey pane's own focus" })
  })

  test("does nothing on an event missing its pane or its workspace", async () => {
    const { decideFocus } = await fresh()
    expect(decideFocus({ ...base, paneId: null }).act).toBe(false)
    expect(decideFocus({ ...base, workspaceId: null }).act).toBe(false)
  })
})

// ------------------------------------------------------------ decideRepoint

describe("decideRepoint", () => {
  test("repoints when the focused pane belongs to another journey", async () => {
    const { decideRepoint } = await fresh()
    expect(decideRepoint({ resolved: "/w/other", showing: "/w/speed4" })).toEqual({ act: true })
  })

  test("does nothing for the same journey — the common case by a mile", async () => {
    const { decideRepoint } = await fresh()
    // Every focus change INSIDE one project reaches here, so this branch is the
    // one that has to be free.
    const verdict = decideRepoint({ resolved: "/w/speed4", showing: "/w/speed4" })
    expect(verdict.act).toBe(false)
    expect(verdict).toMatchObject({ reason: "the same journey" })
  })

  test("does nothing for a folder nothing records", async () => {
    const { decideRepoint } = await fresh()
    // Moving focus to a pane in /tmp should leave the journey you were reading on
    // screen, not blank it. `null` here is `sf status --json` answering
    // `{"recording": false}` — a fact, and not a reason to throw a view away.
    const verdict = decideRepoint({ resolved: null, showing: "/w/speed4" })
    expect(verdict.act).toBe(false)
    expect(verdict).toMatchObject({ reason: "nothing recorded where that pane is" })
  })

  test("repoints from nothing to a journey", async () => {
    const { decideRepoint } = await fresh()
    // A strip opened on an unrecorded folder should adopt the first real journey
    // the reader walks into.
    expect(decideRepoint({ resolved: "/w/speed4", showing: null })).toEqual({ act: true })
  })
})

// ------------------------------------------------------- coalescing the focus

describe("the claim file", () => {
  test("the newest claim wins and the ones it overtook stand down", async () => {
    const { claim, newClaim, readClaim, stillMine } = await fresh()

    // Four panes walked through, four hook processes, four claims. Only the last
    // one still owns the workspace when the debounce elapses.
    const tokens = [newClaim(), newClaim(), newClaim(), newClaim()]
    for (const token of tokens) claim("wR", token)

    const onDisk = readClaim("wR")
    expect(onDisk).toBe(tokens[3]!)
    expect(stillMine(tokens[3]!, onDisk)).toBe(true)
    for (const token of tokens.slice(0, 3)) expect(stillMine(token, onDisk)).toBe(false)
  })

  test("tokens are unique inside one millisecond", async () => {
    const { newClaim } = await fresh()
    // Four hook processes started by one keypress can easily share a millisecond;
    // if they shared a token, all four would think they had won.
    const many = new Set(Array.from({ length: 500 }, () => newClaim()))
    expect(many.size).toBe(500)
  })

  test("a claim that has vanished counts as ours", async () => {
    const { newClaim, stillMine } = await fresh()
    // The state dir can be cleared between the claim and the check. Standing down
    // then would make a focus change silently do nothing, which is worse than
    // acting on one that nobody contested.
    expect(stillMine(newClaim(), null)).toBe(true)
  })

  test("claims are per workspace", async () => {
    const { claim, newClaim, readClaim } = await fresh()
    const a = newClaim()
    const b = newClaim()
    claim("wR", a)
    claim("wE", b)
    expect(readClaim("wR")).toBe(a)
    expect(readClaim("wE")).toBe(b)
  })

  test("the debounce is long enough to swallow a walk across a tab", async () => {
    const { RETARGET_DEBOUNCE_MS } = await fresh()
    expect(RETARGET_DEBOUNCE_MS).toBeGreaterThanOrEqual(300)
  })
})

// -------------------------------------------------------------- the channels

describe("the state and target files", () => {
  test("the target is a DIRECTORY, round-tripped verbatim", async () => {
    const { readTarget, writeTarget } = await fresh()
    expect(readTarget("wR")).toBe(null)
    writeTarget("wR", "/Users/someone/speed4/tui")
    // A directory and not a journey root: which journey covers it is
    // `sf status --json`'s call, and the strip asks that itself.
    expect(readTarget("wR")).toBe("/Users/someone/speed4/tui")
  })

  test("a record keeps the cwd and the root apart, and null is a real root", async () => {
    const { readState, recordPane } = await fresh()
    recordPane("wR", "wR:p21", "/w/repo/sub", "/w/repo")
    expect(readState().wR).toEqual({ pane_id: "wR:p21", cwd: "/w/repo/sub", root: "/w/repo" })

    // An unrecorded folder is a fact the record has to be able to hold: without
    // it, the next focus change has nothing to compare against and a plugin is
    // tempted to substitute the cwd — which is how a stale `.sf` at `$HOME` ends
    // up on screen looking correct.
    recordPane("wE", "wE:p3", "/tmp/scratch", null)
    expect(readState().wE).toEqual({ pane_id: "wE:p3", cwd: "/tmp/scratch", root: null })
  })

  test("forgetting one workspace leaves the others", async () => {
    const { forgetPane, readState, recordPane } = await fresh()
    recordPane("wR", "wR:p21", "/w/a", "/w/a")
    recordPane("wE", "wE:p3", "/w/b", "/w/b")
    forgetPane("wR")
    expect(Object.keys(readState())).toEqual(["wE"])
  })

  test("a workspace id that is not filename-safe still gets its own files", async () => {
    const { claim, newClaim, readClaim, readTarget, writeTarget } = await fresh()
    const nasty = "w/../R:1"
    const token = newClaim()
    writeTarget(nasty, "/w/a")
    claim(nasty, token)
    // The point is that neither escaped the state directory.
    expect(readTarget(nasty)).toBe("/w/a")
    expect(readClaim(nasty)).toBe(token)
  })

  test("a missing state file is no panes, not a crash", async () => {
    const { readState } = await fresh()
    expect(readState()).toEqual({})
  })
})

// --------------------------------------------------------------- pane replies

describe("paneIdOf", () => {
  test("reads the id out of what plugin.pane.open actually answers", async () => {
    const { paneIdOf } = await fresh()
    // The shape herdr 0.8.0 sends.
    expect(
      paneIdOf({ plugin_pane: { entrypoint: "journey", pane: { pane_id: "wR:p21" } } }),
    ).toBe("wR:p21")
    // Two flatter shapes, so a reply that gains or loses a wrapper does not make
    // the plugin silently forget which pane it opened.
    expect(paneIdOf({ pane: { pane_id: "wR:p22" } })).toBe("wR:p22")
    expect(paneIdOf({ pane_id: "wR:p23" })).toBe("wR:p23")
    expect(paneIdOf(null)).toBe(null)
    expect(paneIdOf({})).toBe(null)
  })
})
