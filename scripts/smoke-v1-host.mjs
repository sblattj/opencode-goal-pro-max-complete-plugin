#!/usr/bin/env bun
// Live check that a goal still runs on an OpenCode 1.x host: a real `opencode`
// 1.x server in an isolated HOME/XDG tree, this checkout's built plugin, and a
// local mock model. The v2 counterpart is smoke-v2-host.mjs.
//
//   bun scripts/smoke-v1-host.mjs
//
// Needs `opencode` 1.x first on PATH and a fresh `bun run bundle`. The mock waits
// MODEL_MS (default 700) before it answers: 1.19.6 can stall on an instant
// answer, with plugin v1.5.3 too.
import { mkdtempSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { bootHost, runGoalCommand, sleep, textTurn } from "./lib/todo-smoke-host.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const modelMs = Number(process.env.MODEL_MS ?? 700)
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "goal-v1-smoke-")))

let calls = 0
let host
let ok = false
try {
  host = await bootHost({
    repoRoot,
    root: path.join(scratch, "tree"),
    logPath: path.join(scratch, "serve.log"),
    respond: (body) => {
      if (!(body.tools ?? []).length) return textTurn("title")
      calls++
      Bun.sleepSync(modelMs)
      if (calls < 3) return textTurn(`Step ${calls} is done, more to do.`)
      return textTurn("All set.\n[goal:evidence] checked the files by hand\n[goal:complete]")
    },
  })
  const session = await host.api.post("/session", { body: {} })
  await runGoalCommand(host.api, session.id, "finish the three steps")
  let goal
  for (let attempt = 0; attempt < 60 && goal?.state !== "completed"; attempt++) {
    await sleep(500)
    goal = (await host.api.get(`/session/${session.id}`)).metadata?.goal
  }
  ok = goal?.state === "completed" && goal.turns?.used === 2 && calls === 3
  console.log(`${ok ? "ok  " : "FAIL"} goal ${goal?.state}, ${goal?.turns?.used} continuations, ${calls} model calls`)
} finally {
  await host?.stop()
  await rm(scratch, { recursive: true, force: true })
}
process.exit(ok ? 0 : 1)
