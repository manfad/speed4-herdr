// `[[events]] on = "pane.focused"` — follow the reader between projects.
//
// The strip shows ONE journey. When the reader moves to a pane standing in a
// different project, the strip beside it is answering about the wrong one, and a
// pane that is quietly about the wrong thing is worse than a pane that is empty.
//
// A NEW PROCESS PER EVENT, which is what makes the shape of this file unusual.
// Walking a keyboard through four panes starts four of these, and four that acted
// would restart the strip four times. So the order below is: decide cheaply,
// CLAIM, sleep, and only then spend anything.
//
//   1. `decideFocus` — pure, no spawns. Is there a strip here to repoint, and is
//      this its own pane taking focus? (Its own focus is not news, and reacting
//      to it is one restart away from a loop, because the restart moves focus.)
//   2. Stamp `request-<ws>` with a token and sleep out the debounce. The token
//      read back afterwards belongs to the LAST run to have stamped it, so
//      exactly one of the four goes on — and it is the newest, which is the one
//      whose pane the reader actually stopped on.
//   3. Ask where that pane is standing (`pane get`) and which journey answers for
//      it (`sf status --json`). ONE `sf status` per settled focus, not per event.
//   4. `decideRepoint` — pure. A different journey is a repoint; the same one, or
//      a folder nothing records, is not. Moving focus to a pane in `/tmp` should
//      leave the journey you were reading on screen, not blank it.
//   5. Write the DIRECTORY into the target file. `open.ts` is watching it and
//      restarts the strip inside the existing pane.
//
// The ceiling rules are the binary's, never ours: this file asks `sf` which
// journey covers a folder and never walks for `.sf`.

import {
  claim,
  decideFocus,
  decideRepoint,
  event,
  journeyPane,
  journeyRoot,
  newClaim,
  paneCwd,
  readClaim,
  recordPane,
  RETARGET_DEBOUNCE_MS,
  stillMine,
  writeTarget,
} from "./lib.ts"

const data = (event().data ?? {}) as { pane_id?: string; workspace_id?: string }
const paneId = data.pane_id ?? process.env.HERDR_PANE_ID ?? null
const ws = data.workspace_id ?? process.env.HERDR_WORKSPACE_ID ?? null

const journey = ws ? journeyPane(ws) : null

const focus = decideFocus({ paneId, workspaceId: ws, journeyPaneId: journey?.pane_id ?? null })
if (!focus.act) {
  // Said out loud, into the plugin log: "nothing happened" is the answer this
  // hook gives most of the time, and a log that cannot tell that apart from a
  // crash is a log nobody can debug with.
  process.stdout.write(`speed4.journey: no-op — ${focus.reason}\n`)
  process.exit(0)
}

// Past here `ws`, `paneId` and `journey` are all non-null — `decideFocus` said so.
const workspace = ws as string
const pane = paneId as string

const token = newClaim()
claim(workspace, token)
await Bun.sleep(RETARGET_DEBOUNCE_MS)
if (!stillMine(token, readClaim(workspace))) {
  process.stdout.write("speed4.journey: no-op — a later focus superseded this one\n")
  process.exit(0)
}

const cwd = paneCwd(pane)
if (cwd === null) {
  process.stdout.write(`speed4.journey: no-op — ${pane} does not say where it is\n`)
  process.exit(0)
}

const resolved = journeyRoot(cwd)
const repoint = decideRepoint({ resolved, showing: journey!.root })
if (!repoint.act) {
  process.stdout.write(`speed4.journey: no-op — ${repoint.reason}\n`)
  process.exit(0)
}

// The DIRECTORY travels, not the root: the strip asks `sf status --json` itself.
// The resolved root is recorded beside it so the next focus change has something
// to compare against — and so `startup` restores the journey the reader was last
// looking at rather than the one the pane was first opened on.
writeTarget(workspace, cwd)
recordPane(workspace, journey!.pane_id, cwd, resolved)
process.stdout.write(`speed4.journey: ${journey!.pane_id} → ${resolved}\n`)
