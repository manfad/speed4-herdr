// The journey pane's command — a supervisor around `sf-tui --sidebar <root>`.
//
// WHY A SUPERVISOR AND NOT JUST THE STRIP. A pane's argv is fixed for the life
// of the pane, and the one thing this plugin has to be able to do is point the
// strip at a different journey when the reader moves to a pane in another
// project. The alternatives were to close the pane and open a new one — which
// loses the pane id, its place in the layout and its size — or to run the strip
// under something that can restart it in place. This is the second.
//
// So: spawn `sf-tui --sidebar <root>` with the terminal inherited, watch one
// small file in `HERDR_PLUGIN_STATE_DIR`, and when `retarget.ts` writes a
// different root into it, replace the child. The pane never moves.
//
// THE CHILD OWNS THE TERMINAL, not this process. stdio is inherited, so the
// alternate screen, the mouse reporting and the keyboard all belong to sf-tui,
// and `SIGTERM` is what gives them back — `tui/src/terminal.ts` installs a
// handler for it and the `sf-tui` shell launcher carries the same reset in a
// trap. That is why a restart is a signal and then an `await`, never a kill -9:
// the next child must not take the alternate screen until the last one has put
// it back.
//
// A CHILD THAT EXITS ON ITS OWN ENDS THE PANE. `q` means "close this", not
// "restart it", so only a target change respawns.

import { forgetPane, findSfTui, INSTALL_HELP, readTarget, workspaceId } from "./lib.ts"

const ws = workspaceId()

const launcher = findSfTui()
if (launcher === null) {
  process.stdout.write(`${INSTALL_HELP}\n`)
  // Held open forever: a pane whose command exits closes, and instructions in a
  // pane that has already gone are instructions nobody read.
  await new Promise(() => {})
}

/**
 * Which DIRECTORY to point the strip at. It resolves nothing.
 *
 * Three answers, in order:
 *   1. The recorded target — `retarget`'s and `toggle`'s channel.
 *   2. `SPEED4_JOURNEY_CWD`, handed over by whoever opened the pane.
 *   3. This process's own cwd.
 *
 * A DIRECTORY, NOT A JOURNEY ROOT, and that is the point: `sf-tui --sidebar`
 * asks `sf status --json` where it lands, so the `project_root` walk and the
 * ceiling that stops a stale `.sf` at `$HOME` swallowing a folder stay in the
 * binary. Nothing here guesses, and an unrecorded folder is a fine thing to be
 * pointed at — the strip says `no journey here` and keeps looking.
 *
 * NOT `plugin pane open --cwd`. That looked like the obvious way to say which
 * project the pane is about, and it is a trap: a `[[panes]]` command runs with
 * the PLUGIN directory as its cwd, `open.ts` is a relative path in the manifest,
 * and `--cwd` moves the ground out from under it — bun exits "module not found"
 * and the pane closes before anything is on screen. An env var says the same
 * thing without touching where the script is resolved from.
 */
function target(): string {
  const recorded = ws ? readTarget(ws) : null
  if (recorded) return recorded
  return process.env.SPEED4_JOURNEY_CWD ?? process.cwd()
}

let root = target()
let child: Bun.Subprocess | null = null

/**
 * Bumped by every restart. The supervisor loop compares the generation it
 * spawned with the current one: a child that exits while they still agree was
 * the reader pressing `q`; one that exits after a bump was replaced.
 *
 * This is the whole synchronisation, and it needs to be: the exit and the file
 * poll are two independent events, and a boolean "restarting" flag between them
 * has a window where an exit is read as a quit.
 */
let generation = 0

function spawn(at: string): Bun.Subprocess {
  return Bun.spawn([launcher as string, "--sidebar", at], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
}

function retargetTo(at: string): void {
  root = at
  generation++
  child?.kill("SIGTERM")
}

// The watch: one stat of one file, once a second. `fs.watch` on a file another
// process rewrites is famously per-platform (rename vs truncate, missed events
// on some filesystems); a poll this cheap next to the strip's own 2s
// `fingerprint` spawn cannot miss a write.
const watcher = setInterval(() => {
  if (!ws) return
  const wanted = readTarget(ws)
  if (wanted && wanted !== root) retargetTo(wanted)
}, 1000)

// Herdr closing the pane arrives as a signal here. Pass it on and go — the
// child's own handler is what restores the terminal.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    clearInterval(watcher)
    child?.kill("SIGTERM")
    process.exit(0)
  })
}

for (;;) {
  const mine = generation
  child = spawn(root)
  const code = await child.exited
  // Replaced, not quit: loop and spawn against the new root. The `await` above
  // has already returned, so the old child is gone and the terminal is back.
  if (mine !== generation) continue

  clearInterval(watcher)
  // The reader pressed `q`. The pane goes with it, and the record of it goes
  // too, so `toggle` and `startup` do not believe one is still open here.
  if (ws) forgetPane(ws)
  process.exit(typeof code === "number" ? code : 0)
}
