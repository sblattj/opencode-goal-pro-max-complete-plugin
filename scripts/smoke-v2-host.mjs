#!/usr/bin/env bun
// Live check of the v2 adapter: a real `opencode` 2.x server in an isolated
// HOME/XDG tree, this checkout's built plugin, and a local mock model.
//
//   bun scripts/smoke-v2-host.mjs [--keep] [scenario ...]
//
// Needs `opencode` 2.x on PATH and a fresh `bun run bundle`. Exits non-zero when
// a scenario fails. Nothing leaves the machine and no real config is read.
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  configureHost,
  conversationText,
  freePort,
  installPlugin,
  isolatedEnv,
  makeIsolatedTree,
  sleep,
  textTurn,
  toolCallTurn,
} from "./lib/todo-smoke-host.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const keep = args.includes("--keep")
const only = args.filter((arg) => !arg.startsWith("--"))

const DONE = "All set.\n[goal:evidence] checked the files by hand\n[goal:complete]"
const USAGE = { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }
const SUMMARY = `## Objective
- KEEP-THIS-SUMMARY

## Important Details
- none

## Work State
- Completed: step one
- Active: step two
- Blocked: none

## Next Move
1. finish

## Relevant Files
- none`

function assert(condition, message, detail) {
  if (!condition) throw new Error(`${message}${detail === undefined ? "" : `: ${JSON.stringify(detail)?.slice(0, 1500)}`}`)
}

async function startMock() {
  const requests = []
  const routes = new Map()
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      const all = conversationText(body.messages)
      const token = [...routes.keys()].find((key) => all.includes(key))
      const last = conversationText(body.messages?.slice(-1))
      // A goal prompt mentions compaction too, so it is ruled out first.
      const isGoalPrompt = /goal_continuation|New active goal/.test(last)
      const kind = !isGoalPrompt && /summar|compact/i.test(last) ? "summary" : body.tools?.length ? "turn" : "other"
      const request = { token, kind, body }
      requests.push(request)
      const turn = requests.filter((item) => item.token === token && item.kind === kind).length
      let answer = textTurn("ok")
      if (token) answer = (await routes.get(token)({ kind, turn, body, all })) ?? (kind === "summary" ? textTurn(SUMMARY) : textTurn("title"))
      if (answer.status) {
        res.writeHead(answer.status, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: answer.message, type: "invalid_request_error" } }))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (const line of answer) {
        const value = typeof line === "string" ? line : { ...line, ...(line.choices?.[0]?.finish_reason ? { usage: USAGE } : {}) }
        res.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`)
      }
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    route: (token, respond) => routes.set(token, respond),
    turns: (token) => requests.filter((item) => item.token === token && item.kind === "turn"),
    close: () => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

async function startHost(mock, { pluginOptions, configCommand = false, todo = false } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "goal-v2-smoke-")))
  const iso = await makeIsolatedTree(path.join(root, "tree"))
  await installPlugin({ repoRoot, iso })
  const config = await configureHost(iso, {
    baseURL: mock.baseURL,
    pluginOptions: { continueDelayMs: 100, ...pluginOptions },
  })
  if (!configCommand) delete config.command
  if (todo) config.experimental = { ...config.experimental, todo: true }
  await writeFile(iso.configFile, JSON.stringify(config, null, 2))
  const port = await freePort()
  const child = spawn("opencode", ["serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs"], {
    cwd: iso.cwd,
    env: { ...isolatedEnv(iso), OPENCODE_PASSWORD: "smoke" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  child.stdout.on("data", (data) => (log += data))
  child.stderr.on("data", (data) => (log += data))
  const headers = {
    "content-type": "application/json",
    authorization: `Basic ${Buffer.from("opencode:smoke").toString("base64")}`,
  }
  const api = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    const raw = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: HTTP ${response.status} ${raw.slice(0, 300)}`)
    return raw ? (JSON.parse(raw).data ?? JSON.parse(raw)) : undefined
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await api("GET", "/session")
      break
    } catch (error) {
      if (attempt > 60) throw new Error(`host did not start: ${error.message}\n${log.slice(-2000)}`)
      await sleep(500)
    }
  }
  const newSession = async (directory = iso.cwd) => {
    await mkdir(directory, { recursive: true })
    const session = await api("POST", "/session", { location: { directory } })
    await sleep(2500) // the first session of a directory loads its plugins
    return session.id
  }
  // Every goal record in the project's state shards, finished ones included.
  const goals = async (directory = iso.cwd) => {
    const base = path.join(directory, ".opencode", "goals")
    const files = await readdir(base, { recursive: true }).catch(() => [])
    const found = []
    for (const file of files.filter((name) => name.endsWith("state.json"))) {
      const state = await readFile(path.join(base, file), "utf8").then(JSON.parse).catch(() => ({}))
      found.push(...(state.goals ?? []).map((goal) => ({ ...goal, state: goal.state ?? "active" })), ...(state.results ?? []))
    }
    return found
  }
  const waitForGoal = async (token, predicate, { directory, timeoutMs = 30_000 } = {}) => {
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      last = (await goals(directory)).find((goal) => goal.condition?.includes(token))
      if (last && predicate(last)) return last
      await sleep(200)
    }
    throw new Error(`goal ${token} did not reach the expected state; last: ${JSON.stringify(last)?.slice(0, 1200)}; model turns: ${mock.turns(token).length}`)
  }
  const stop = async () => {
    child.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(3000)])
    child.kill("SIGKILL")
    if (keep) {
      await writeFile(path.join(root, "serve.log"), log)
      console.log(`  kept ${root}`)
    } else {
      await rm(root, { recursive: true, force: true })
    }
  }
  return { api, iso, newSession, goals, waitForGoal, stop }
}

const achieved = (goal) => goal.state === "achieved"

const scenarios = {
  async prompt({ host, mock }) {
    mock.route("ALPHA", ({ kind, turn }) => (kind !== "turn" ? undefined : turn < 3 ? textTurn(`Step ${turn} done, more to do.`) : textTurn(DONE)))
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal ALPHA" })
    const goal = await host.waitForGoal("ALPHA", achieved)
    assert(goal.turnCount === 2 && mock.turns("ALPHA").length === 3, "expected 2 continuations and 3 model calls", goal)
    assert(goal.usage.output >= 100, "expected token usage to be counted", goal.usage)
    return `2 continuations, 3 model calls, usage ${JSON.stringify(goal.usage)}`
  },
  async command({ host, mock }) {
    mock.route("BRAVO", ({ kind }) => (kind === "turn" ? textTurn(DONE) : undefined))
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/command`, { name: "goal", text: "BRAVO" })
    await host.waitForGoal("BRAVO", achieved)
    return "the /goal command set the goal"
  },
  async control({ host, mock }) {
    mock.route("CONTROL", async ({ kind, turn, all }) => {
      if (kind !== "turn") return undefined
      if (turn === 1) return textTurn("Step 1 done, more to do.")
      return textTurn(all.includes("Goal paused") || turn === 2 ? "noted" : DONE)
    })
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal CONTROL" })
    await host.waitForGoal("CONTROL", (goal) => goal.turnCount >= 1)
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal pause" })
    await host.waitForGoal("CONTROL", (goal) => goal.stopped === true)
    await sleep(1500)
    const before = mock.turns("CONTROL").length
    await sleep(2000)
    assert(mock.turns("CONTROL").length === before, "a paused goal must not continue")
    return `paused, no further model calls (${before})`
  },
  async tool({ host, mock }) {
    mock.route("CHARLIE", ({ kind, turn }) => {
      if (kind !== "turn") return undefined
      if (turn === 1) return toolCallTurn("call_plan", "goal_plan_set", { actions: [{ id: "A1", title: "look" }] })
      return turn === 2 ? textTurn("Planned, more to do.") : textTurn(DONE)
    })
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal CHARLIE" })
    const goal = await host.waitForGoal("CHARLIE", (item) => item.turnCount >= 1)
    const result = mock.turns("CHARLIE")[1]?.body.messages.find((message) => message.role === "tool")
    assert(result, "expected a tool result in the second model call")
    assert(!/No tool named|"error"/.test(JSON.stringify(result.content)), "the goal tool failed", result.content)
    assert(goal.plan.actions.length === 1, "expected the plan the tool set", goal.plan)
    // 2.x has no todowrite tool by default, so nothing may send the model to it.
    assert(!JSON.stringify(mock.turns("CHARLIE").map((item) => item.body)).includes("todowrite"), "the model was told about a todo tool it does not have")
    return `tool turn counted once (turn ${goal.turnCount}), result: ${JSON.stringify(result.content).slice(0, 100)}`
  },
  async compaction({ host, mock }) {
    let release
    const gate = new Promise((resolve) => (release = resolve))
    mock.route("DELTA", async ({ kind, turn }) => {
      if (kind !== "turn") return undefined
      if (turn === 1) return textTurn("Step 1 done, more to do.")
      if (turn === 2) {
        await gate
        return textTurn("Step 2 done, more to do.")
      }
      return textTurn(DONE)
    })
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal DELTA" })
    await host.waitForGoal("DELTA", (goal) => goal.turnCount >= 1)
    await host.api("POST", `/session/${id}/compact`, {})
    release()
    const goal = await host.waitForGoal("DELTA", achieved)
    const summary = mock.requests.find((item) => item.token === "DELTA" && item.kind === "summary")
    assert(summary, "expected a compaction request")
    assert(
      summary.body.messages.some((message) => message.role === "system" && /goal/i.test(JSON.stringify(message.content)) && JSON.stringify(message.content).includes("DELTA")),
      "expected the goal in the compaction system prompt",
    )
    const context = await host.api("GET", `/session/${id}/context`)
    const compaction = context.find((message) => message.type === "compaction")
    assert(compaction?.status === "completed", "expected a completed compaction", context.map((m) => [m.type, m.status, m.error]))
    return `goal survived a compaction (${goal.turnCount} continuations)`
  },
  async forcedCompaction({ host, mock }) {
    // Each mock turn reports 1,050 context tokens, over this goal's limit.
    mock.route("KILO", ({ kind, turn }) => (kind !== "turn" ? undefined : turn < 2 ? textTurn("Step 1 done, more to do.") : textTurn(DONE)))
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal --compact-at 500 KILO" })
    const goal = await host.waitForGoal("KILO", achieved)
    const summaries = mock.requests.filter((item) => item.token === "KILO" && item.kind === "summary").length
    // The finishing turn crosses the limit too: it is compacted first, and its
    // [goal:complete] must still be read afterwards.
    assert(summaries === 2 && mock.turns("KILO").length === 2, "expected 2 turns, each compacted once", [summaries, goal.history])
    const compaction = (await host.api("GET", `/session/${id}/context`)).find((message) => message.type === "compaction")
    assert(compaction?.status === "completed", "expected a completed compaction", compaction)
    return "2 turns, each compacted at the goal's limit; completion read after the compaction"
  },
  async interrupt({ host, mock }) {
    mock.route("ECHO", async ({ kind, turn }) => {
      if (kind !== "turn") return undefined
      if (turn === 1) await sleep(8000)
      return turn === 1 ? textTurn("too late") : textTurn(DONE)
    })
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal ECHO" })
    await sleep(1500)
    await host.api("POST", `/session/${id}/interrupt`)
    // As on v1, an interrupt ends the turn and not the goal.
    const goal = await host.waitForGoal("ECHO", achieved)
    const entry = goal.history.find((item) => /interrupt|abort/i.test(`${item.type} ${item.detail}`))
    assert(entry, "expected the interrupt in the goal history", goal.history)
    return `recorded as ${JSON.stringify(entry.detail)}, then the goal went on`
  },
  async failure({ host, mock }) {
    mock.route("FOXTROT", ({ kind, turn }) => {
      if (kind !== "turn") return undefined
      return turn === 1 ? { status: 400, message: "mock provider refused" } : textTurn(DONE)
    })
    const id = await host.newSession()
    await host.api("POST", `/session/${id}/prompt`, { text: "/goal FOXTROT" })
    const goal = await host.waitForGoal("FOXTROT", (item) => /provider error/i.test(JSON.stringify(item.history)))
    return `provider error recorded: ${goal.history.find((entry) => /provider error/i.test(entry.detail)).detail.slice(0, 120)}`
  },
  async directories({ host, mock }) {
    for (const token of ["GOLF", "HOTEL"]) {
      mock.route(token, ({ kind, turn }) => (kind !== "turn" ? undefined : turn < 3 ? textTurn(`Step ${turn} done, more to do.`) : textTurn(DONE)))
    }
    const other = path.join(host.iso.root, "other")
    const first = await host.newSession()
    const second = await host.newSession(other)
    await host.api("POST", `/session/${first}/prompt`, { text: "/goal GOLF" })
    await host.api("POST", `/session/${second}/prompt`, { text: "/goal HOTEL" })
    const a = await host.waitForGoal("GOLF", achieved)
    const b = await host.waitForGoal("HOTEL", achieved, { directory: other })
    await sleep(1500)
    assert(a.turnCount === 2 && b.turnCount === 2, "each goal should take 2 continuations", [a.turnCount, b.turnCount])
    assert(mock.turns("GOLF").length === 3 && mock.turns("HOTEL").length === 3, "each goal should take 3 model calls")
    return "two directories on one server, each goal continued once per turn"
  },
  async configCommand({ startHost: start, mock }) {
    const host = await start({ configCommand: true })
    try {
      mock.route("INDIA", ({ kind }) => (kind === "turn" ? textTurn(DONE) : undefined))
      const id = await host.newSession()
      // A directory loads on first use; the TUI does that by listing commands.
      await host.api("GET", "/command")
      await sleep(2000)
      await host.api("POST", `/session/${id}/command`, { name: "goal", text: "INDIA" })
      await host.waitForGoal("INDIA", achieved)
      return "the v1 config command (template $ARGUMENTS) next to the plugin's command still sets the goal"
    } finally {
      await host.stop()
    }
  },
  async todoTool({ startHost: start, mock }) {
    const host = await start({ todo: true, pluginOptions: { mirrorTodos: "plan" } })
    try {
      const todos = [{ content: "my own item", status: "pending", priority: "high" }]
      mock.route("LIMA", ({ kind, turn }) => {
        if (kind !== "turn") return undefined
        if (turn === 1) return toolCallTurn("call_plan", "goal_plan_set", { actions: [{ id: "A1", title: "look" }] })
        if (turn === 2) return toolCallTurn("call_todo", "todowrite", { todos })
        return turn === 3 ? textTurn("Planned, more to do.") : textTurn(DONE)
      })
      const id = await host.newSession()
      await host.api("POST", `/session/${id}/prompt`, { text: "/goal LIMA" })
      await host.waitForGoal("LIMA", (item) => item.turnCount >= 1)
      const context = await host.api("GET", `/session/${id}/context`)
      const call = context.flatMap((message) => message.content ?? []).find((part) => part.type === "tool" && part.name === "todowrite")
      const saved = call?.state?.metadata?.todos ?? []
      assert(call?.state?.status === "completed" && saved.length === 1 && saved[0].content === "my own item", "expected the model's own todo list, untouched", call)
      return "with the host's todo tool on, the model's own list is left alone"
    } finally {
      await host.stop()
    }
  },
  async audit({ startHost: start, mock }) {
    const host = await start({ pluginOptions: { completionAudit: true } })
    try {
      const isAudit = (messages) => conversationText(messages).includes("Decide whether the goal below has genuinely been satisfied")
      mock.route("JULIET", ({ kind, body }) => {
        if (isAudit(body.messages)) return textTurn("Checked the workspace.\n[audit:approved]")
        return kind === "turn" ? textTurn(DONE) : undefined
      })
      const id = await host.newSession()
      await host.api("POST", `/session/${id}/prompt`, { text: "/goal JULIET" })
      await host.waitForGoal("JULIET", achieved)
      const auditRequest = mock.requests.find((item) => item.token === "JULIET" && isAudit(item.body.messages))
      assert(auditRequest, "expected an audit request")
      assert(
        conversationText(auditRequest.body.messages).includes("Independently verify the claim"),
        "expected the audit to run under the verifier's system prompt",
      )
      const tools = (auditRequest.body.tools ?? []).map((tool) => tool.function.name).sort()
      assert(!tools.some((name) => /bash|shell|write|edit|patch|goal|task/.test(name)), "the verifier must only get read tools", tools)
      return `audited by a child session with tools ${tools.join(", ")}`
    } finally {
      await host.stop()
    }
  },
}

const mock = await startMock()
const hosts = []
const start = async (options) => startHost(mock, options)
let failures = 0
let shared
try {
  for (const [name, run] of Object.entries(scenarios)) {
    if (only.length && !only.includes(name)) continue
    try {
      const ownHost = ["configCommand", "todoTool", "audit"].includes(name)
      if (!ownHost && !shared) hosts.push((shared = await start()))
      console.log(`ok   ${name}: ${await run({ host: shared, startHost: start, mock })}`)
    } catch (error) {
      failures += 1
      console.log(`FAIL ${name}: ${error.message}`)
    }
  }
} finally {
  for (const host of hosts) await host.stop()
  await mock.close()
}
process.exit(failures ? 1 : 0)
