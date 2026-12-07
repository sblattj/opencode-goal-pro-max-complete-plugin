import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { z } from "zod"

import pluginModule, { GoalPlugin, GoalPluginV2 } from "../src/goal-plugin.js"
import {
  createV2Setup,
  createV2ServiceClient,
  isV1PluginInput,
  isV2SetupContext,
  translatePromptBody,
  v2AdapterInternals,
} from "../src/v2-adapter.js"

import { createEventTranslator, isLimitedToDefinition, v1Messages } from "../src/v2-translate.js"

const { bodyFrom, sessionIDFrom, toolResultToV2 } = v2AdapterInternals

// ---------------------------------------------------------------------------
// Module shape (dual host)
// ---------------------------------------------------------------------------

test("default export carries id + server + setup for both host generations", () => {
  assert.equal(pluginModule.id, "opencode-goal-plugin")
  // v1 contract: server stays the SAME reference (packed-host-contract).
  assert.equal(pluginModule.server, GoalPlugin)
  // v2 contract: setup is present and callable.
  assert.equal(typeof pluginModule.setup, "function")
  assert.equal(pluginModule.setup, GoalPluginV2.setup)
})

test("host sniff discriminates v2 setup contexts from v1 plugin inputs", () => {
  const v2ctx = {
    location: { directory: "/tmp" },
    options: {},
    tool: { transform: async () => ({ dispose: async () => {} }), hook: async () => ({ dispose: async () => {} }) },
    session: { hook: async () => ({ dispose: async () => {} }) },
  }
  const v1input = { client: { session: {} }, directory: "/tmp" }
  assert.equal(isV2SetupContext(v2ctx), true)
  assert.equal(isV2SetupContext(v1input), false)
  assert.equal(isV1PluginInput(v1input), true)
  assert.equal(isV1PluginInput(v2ctx), false)
  assert.equal(isV2SetupContext(undefined), false)
  assert.equal(isV1PluginInput(undefined), false)
})

// ---------------------------------------------------------------------------
// Prompt body translation
// ---------------------------------------------------------------------------

test("translatePromptBody maps v1 parts onto v2 text", () => {
  const translated = translatePromptBody({
    agent: "goal",
    messageID: "msg_1",
    model: { providerID: "anthropic", modelID: "claude" },
    variant: "high",
    parts: [
      { type: "text", text: "Continue the goal." },
      {
        type: "text",
        text: "[continue]",
        metadata: { "opencode-goal-plugin": { kind: "continuation", id: "cont_7" } },
      },
    ],
  })
  assert.equal(translated.agent, "goal")
  assert.equal(translated.body.text, "Continue the goal.\n[continue]")
  assert.equal(translated.body.id, "msg_1")
  // v2 rejects a prompt body with unknown keys; agent and model go on the session.
  assert.deepEqual(translated.model, { id: "claude", providerID: "anthropic", variant: "high" })
  assert.equal(translated.body.model, undefined)
  assert.equal(translated.body.variant, undefined)
  assert.equal(translated.body.parts, undefined)
  assert.equal(translated.body.agent, undefined)
  assert.deepEqual(translated.body.metadata, {
    "opencode-goal-plugin": { kind: "continuation", id: "cont_7" },
  })
})

test("translatePromptBody leaves part-free bodies intact", () => {
  const translated = translatePromptBody({ text: "already v2" })
  assert.equal(translated.body.text, "already v2")
  assert.equal(translated.agent, undefined)
  assert.equal(translated.body.metadata, undefined)
})

// ---------------------------------------------------------------------------
// Argument-shape extraction
// ---------------------------------------------------------------------------

test("sessionIDFrom and bodyFrom accept both SDK argument shapes", () => {
  assert.equal(sessionIDFrom({ sessionID: "ses_1", parts: [] }), "ses_1")
  assert.equal(sessionIDFrom({ path: { id: "ses_2" }, body: {} }), "ses_2")
  assert.equal(sessionIDFrom({ path: { sessionID: "ses_3" } }), "ses_3")
  assert.equal(sessionIDFrom({}), undefined)
  assert.deepEqual(bodyFrom({ sessionID: "ses_1", title: "t" }), { title: "t" })
  assert.deepEqual(bodyFrom({ path: { id: "ses_1" }, body: { title: "t" } }), { title: "t" })
  assert.deepEqual(bodyFrom(undefined), {})
})

// ---------------------------------------------------------------------------
// Route bridges against a mocked fetch (no live server in unit tests)
// ---------------------------------------------------------------------------

function mockFetchRouter(routes) {
  const calls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET"
    const pathname = new URL(String(url)).pathname
    calls.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers })
    for (const route of routes) {
      if (route.method !== method) continue
      if (pathname === route.path || (route.prefix && pathname.startsWith(route.prefix))) {
        if (route.status && route.status !== 200) {
          return { ok: false, status: route.status, text: async () => "" }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(route.body ?? { data: undefined }) }
      }
    }
    return { ok: false, status: 404, text: async () => "" }
  }
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

function injectedServiceClient() {
  return createV2ServiceClient({}, { service: { url: "http://127.0.0.1:45999", password: "pw" } })
}

test("session client bridges v1 SDK method names onto live v2 routes", async () => {
  const fetchMock = mockFetchRouter([
    {
      method: "GET",
      path: "/api/session/ses_A/message",
      // Newest first, as the route answers.
      body: {
        data: [
          { id: "msg_2", type: "assistant", content: [{ type: "text", text: "hi" }] },
          { id: "msg_1", type: "user", text: "hello" },
        ],
        cursor: {},
      },
    },
    { method: "GET", path: "/api/session/ses_A", body: { data: { id: "ses_A" } } },
    { method: "POST", path: "/api/session/ses_A/prompt", body: { data: { id: "msg_1" } } },
    { method: "POST", path: "/api/session", body: { data: { id: "ses_child" } } },
    { method: "PATCH", path: "/api/session/ses_A", body: { data: { id: "ses_A" } } },
    { method: "DELETE", path: "/api/session/ses_A", body: { data: undefined } },
    { method: "POST", path: "/api/session/ses_A/interrupt", body: { data: undefined } },
  ])
  try {
    const client = injectedServiceClient()
    const session = client.session

    // messages: either argument shape, oldest first, v1-shaped
    for (const input of [{ sessionID: "ses_A" }, { path: { id: "ses_A" }, query: {} }]) {
      const { data } = await session.messages(input)
      assert.deepEqual(data.map((message) => [message.info.id, message.info.role, message.parts[0].text]), [
        ["msg_1", "user", "hello"],
        ["msg_2", "assistant", "hi"],
      ])
      assert.equal(data[1].info.parentID, "msg_1")
      assert.equal(fetchMock.calls.at(-1).method, "GET")
      assert.equal(new URL(fetchMock.calls.at(-1).url).pathname, "/api/session/ses_A/message")
    }
    const limited = await session.messages({ sessionID: "ses_A", limit: 1 })
    assert.deepEqual(limited.data.map((message) => message.info.id), ["msg_2"])

    // get
    await session.get({ sessionID: "ses_A" })
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session/ses_A")
    assert.equal(fetchMock.calls.at(-1).method, "GET")

    // promptAsync rides the synchronous /prompt route with a translated body
    await session.promptAsync({
      sessionID: "ses_A",
      agent: "goal",
      parts: [{ type: "text", text: "keep going" }],
    })
    assert.equal(fetchMock.calls.at(-1).method, "POST")
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session/ses_A/prompt")
    assert.deepEqual(fetchMock.calls.at(-1).body, { text: "keep going" })

    // create
    await session.create({ title: "goal completion audit", parentID: "ses_A" })
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session")
    assert.deepEqual(fetchMock.calls.at(-1).body, { title: "goal completion audit", parentID: "ses_A" })

    // update is a PATCH on the session itself
    await session.update({ sessionID: "ses_A", title: "new title" })
    assert.equal(fetchMock.calls.at(-1).method, "PATCH")
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session/ses_A")
    assert.deepEqual(fetchMock.calls.at(-1).body, { title: "new title" })

    // delete
    await session.delete({ sessionID: "ses_A" })
    assert.equal(fetchMock.calls.at(-1).method, "DELETE")
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session/ses_A")

    // abort bridges onto /interrupt
    await session.abort({ sessionID: "ses_A" })
    assert.equal(fetchMock.calls.at(-1).method, "POST")
    assert.equal(fetchMock.calls.at(-1).url, "http://127.0.0.1:45999/api/session/ses_A/interrupt")

    // Basic auth from service.json is on every request
    for (const call of fetchMock.calls) {
      assert.match(call.headers.authorization, /^Basic /)
    }
  } finally {
    fetchMock.restore()
  }
})

test("an untitled v2 session reads as v1's placeholder title", async () => {
  const titleOf = async (info) => {
    const { session } = createV2ServiceClient({ session: { get: async () => info } })
    return (await session.get({ path: { id: "ses_1" } })).data.title
  }
  const time = { created: Date.UTC(2026, 0, 2, 3, 4, 5, 6) }
  assert.equal(await titleOf({ id: "ses_1", time }), "New session - 2026-01-02T03:04:05.006Z")
  assert.equal(await titleOf({ id: "ses_1", parentID: "ses_0", time }), "Child session - 2026-01-02T03:04:05.006Z")
  assert.equal(await titleOf({ id: "ses_1", title: "my own title", time }), "my own title")
  assert.equal(await titleOf({ id: "ses_1" }), undefined)
})

test("session client sends Basic auth credentials for opencode", async () => {
  const expected = `Basic ${Buffer.from("opencode:pw").toString("base64")}`
  const fetchMock = mockFetchRouter([{ method: "GET", path: "/api/session/ses_A", body: { data: { id: "ses_A" } } }])
  try {
    await injectedServiceClient().session.get({ sessionID: "ses_A" })
    assert.equal(fetchMock.calls.at(-1).headers.authorization, expected)
  } finally {
    fetchMock.restore()
  }
})

test("session client surfaces HTTP failures as rejections, not fake successes", async () => {
  const fetchMock = mockFetchRouter([{ method: "GET", path: "/api/session/ses_missing", status: 404 }])
  try {
    await assert.rejects(
      injectedServiceClient().session.get({ sessionID: "ses_missing" }),
      /HTTP 404/,
    )
  } finally {
    fetchMock.restore()
  }
})

test("prompt switches agent and model, waits for the run and returns the answer", async () => {
  const calls = []
  const record = (name, result) => async (input) => {
    calls.push([name, input])
    return result
  }
  const ctx = {
    session: {
      get: record("get", { id: "ses_A", agent: "build", model: { id: "m1", providerID: "p" } }),
      switchAgent: record("switchAgent"),
      switchModel: record("switchModel"),
      prompt: record("prompt", { id: "msg_1" }),
      wait: record("wait"),
      context: record("context", [
        { id: "msg_1", type: "user", text: "check" },
        { id: "msg_2", type: "assistant", content: [{ type: "text", text: "[audit:approved]" }] },
        { id: "msg_3", type: "idle" },
      ]),
    },
  }
  const client = createV2ServiceClient(ctx)
  const answer = await client.session.prompt({
    sessionID: "ses_A",
    agent: "goal-verify",
    model: { providerID: "p", modelID: "m2" },
    parts: [{ type: "text", text: "check" }],
  })
  assert.deepEqual(calls.map(([name]) => name), ["get", "switchAgent", "switchModel", "prompt", "wait", "context"])
  assert.deepEqual(calls[1][1], { sessionID: "ses_A", agent: "goal-verify" })
  assert.deepEqual(calls[2][1], { sessionID: "ses_A", model: { id: "m2", providerID: "p" } })
  assert.deepEqual(calls[3][1], { sessionID: "ses_A", text: "check" })
  assert.equal(answer.data.parts[0].text, "[audit:approved]")

  // Nothing to switch: no switch entries in the transcript.
  calls.length = 0
  await client.session.promptAsync({
    sessionID: "ses_A",
    agent: "build",
    model: { providerID: "p", modelID: "m1" },
    parts: [{ type: "text", text: "go" }],
  })
  assert.deepEqual(calls.map(([name]) => name), ["get", "prompt"])
})

test("an audit prompt is refused when its agent cannot be selected", async () => {
  const prompts = []
  const session = {
    get: async () => ({ id: "ses_A", agent: "build" }),
    prompt: async (input) => prompts.push(input),
  }
  const audit = { sessionID: "ses_A", agent: "goal-verify", parts: [{ type: "text", text: "check" }] }
  await assert.rejects(createV2ServiceClient({ session }).session.prompt(audit), /cannot switch/)
  session.switchAgent = async () => {
    throw new Error("no such agent")
  }
  await assert.rejects(createV2ServiceClient({ session }).session.prompt(audit), /no such agent/)
  assert.equal(prompts.length, 0)
})

test("unavailable surfaces are omitted instead of faked (todo/children/status/app/tui)", () => {
  const client = injectedServiceClient()
  assert.equal(client.session.todo, undefined)
  assert.equal(client.session.children, undefined)
  assert.equal(client.session.status, undefined)
  assert.equal(client.app, undefined)
  assert.equal(client.tui, undefined)
  assert.equal(client.config, undefined)
})

// ---------------------------------------------------------------------------
// Result + event mapping helpers
// ---------------------------------------------------------------------------

test("toolResultToV2 maps v1 tool results onto v2 Tool.Result", () => {
  assert.deepEqual(toolResultToV2("plain string"), { content: "plain string" })
  assert.deepEqual(toolResultToV2({ title: "T", output: "O", metadata: { k: 1 } }), {
    content: "T\nO",
    metadata: { k: 1 },
  })
  assert.deepEqual(toolResultToV2({}), { content: "{}" })
})

// The event shapes below are the ones opencode 2.2.5 publishes: payload under
// `data`, and no location on the events of a run.
const run = (type, data = {}, id = `evt_${type}`) => ({ id, created: 5, type, data: { sessionID: "ses_1", ...data } })

test("a recorded v2 turn becomes the v1 events the plugin reads", () => {
  const { translate, statuses } = createEventTranslator()
  assert.deepEqual(translate(run("session.execution.started")).map((event) => event.type), ["session.status"])
  assert.equal(statuses().ses_1.type, "busy")
  assert.deepEqual(translate(run("session.inbox.delivered", { inboxID: "msg_u" })), [])
  assert.deepEqual(
    translate(run("session.step.started", { assistantMessageID: "msg_a", agent: "build", model: { id: "m", providerID: "p" }, started: 1 })),
    [],
  )
  const tokens = { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }
  const [updated] = translate(run("session.step.ended", { assistantMessageID: "msg_a", finish: "stop", cost: 0.1, tokens }))
  assert.equal(updated.type, "message.updated")
  assert.deepEqual(updated.properties.info, {
    id: "msg_a",
    sessionID: "ses_1",
    role: "assistant",
    parentID: "msg_u",
    agent: "build",
    modelID: "m",
    providerID: "p",
    finish: "stop",
    cost: 0.1,
    tokens,
    time: { created: 1, completed: 5 },
  })
  assert.deepEqual(translate(run("session.execution.succeeded")), [
    { id: "evt_session.execution.succeeded", type: "session.idle", properties: { sessionID: "ses_1" } },
  ])
  assert.equal(statuses().ses_1.type, "idle")
})

test("a host that also publishes session.idle still ends the turn once", () => {
  for (const order of [
    ["session.execution.succeeded", "session.idle"],
    ["session.idle", "session.execution.succeeded"],
  ]) {
    const { translate } = createEventTranslator()
    for (let turn = 0; turn < 2; turn++) {
      translate(run("session.execution.started"))
      const idles = order.flatMap((type) => translate(run(type))).filter((event) => event.type === "session.idle")
      assert.equal(idles.length, 1, `${order.join(" then ")}, turn ${turn}`)
    }
  }
})

test("failed and interrupted runs report their error before the idle", () => {
  const outcome = (type, data) =>
    createEventTranslator()
      .translate(run(type, data))
      .map((event) => [event.type, event.properties.error?.name])
  assert.deepEqual(outcome("session.execution.failed", { error: { type: "provider.auth", message: "no" } }), [
    ["session.error", "provider.auth"],
    ["session.idle", undefined],
  ])
  assert.deepEqual(outcome("session.execution.interrupted", { reason: "user" }), [
    ["session.error", "MessageAbortedError"],
    ["session.idle", undefined],
  ])
  assert.deepEqual(outcome("session.execution.interrupted", { reason: "inactivity" })[0], ["session.error", "InactivityError"])
  assert.deepEqual(outcome("session.execution.interrupted", { reason: "superseded" }), [])
  assert.deepEqual(outcome("session.execution.interrupted", { reason: "shutdown" }), [])
})

test("v1Messages maps users, tools, compactions and plugin markers", () => {
  const marker = { "opencode-goal-plugin": { kind: "continuation", id: "c1" } }
  const messages = v1Messages(
    [
      { id: "u1", type: "user", text: "continue", metadata: marker },
      { id: "x1", type: "agent-switched" },
      {
        id: "a1",
        type: "assistant",
        model: { id: "m", providerID: "p" },
        content: [
          { type: "tool", id: "call_1", name: "read", state: { status: "completed", content: [{ type: "text", text: "body" }] } },
          { type: "text", text: "done" },
        ],
      },
      { id: "c1", type: "compaction", status: "failed", reason: "manual" },
    ],
    "ses_1",
  )
  assert.deepEqual(messages.map((message) => [message.info.id, message.info.role]), [
    ["u1", "user"],
    ["a1", "assistant"],
    ["c1", "user"],
  ])
  assert.equal(messages[0].parts[0].synthetic, true)
  assert.deepEqual(messages[0].parts[0].metadata, marker)
  assert.equal(messages[1].info.parentID, "u1")
  assert.equal(messages[1].parts[0].callID, "call_1")
  assert.equal(messages[1].parts[0].tool, "read")
  assert.equal(messages[1].parts[0].state.output, "body")
  assert.equal(messages[2].parts[0].type, "compaction")
  // Never a pending request the v1 body would try to delete.
  assert.equal(messages[2].parts[0].auto, true)
})

test("the turn before a compaction stays readable after it", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  let context = [
    { id: "u1", type: "user", text: "go" },
    { id: "a1", type: "assistant", content: [{ type: "text", text: "[goal:complete]" }] },
  ]
  ctx.session.context = async () => context
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
  const { client } = fake.calls.factory[0].context
  const ids = async () => (await client.session.messages({ sessionID: "ses_1" })).data.map((message) => message.info.id)

  await state.sessionHooks.get("compaction")({ sessionID: "ses_1", system: [], messages: [] })
  // A compaction that did not land leaves the context as it was.
  assert.deepEqual(await ids(), ["u1", "a1"])
  context = [{ id: "c1", type: "compaction", status: "completed", reason: "manual" }]
  assert.deepEqual(await ids(), ["u1", "a1", "c1"])

  await dispose()
})

test("isLimitedToDefinition rejects an allow-all added behind the deny rules", () => {
  const definition = { permission: { "*": "deny", read: "allow" } }
  const rule = (action, effect) => ({ action, resource: "*", effect })
  const own = [rule("*", "deny"), rule("read", "allow"), rule("edit", "deny")]
  assert.equal(isLimitedToDefinition({ permissions: own }, definition), true)
  assert.equal(isLimitedToDefinition({ permissions: [rule("*", "allow"), ...own] }, definition), true)
  assert.equal(isLimitedToDefinition({ permissions: [...own, rule("*", "allow")] }, definition), false)
  assert.equal(isLimitedToDefinition({ permissions: [...own, rule("shell", "ask")] }, definition), false)
  assert.equal(isLimitedToDefinition({ permissions: [rule("read", "allow")] }, definition), false)
  assert.equal(isLimitedToDefinition(undefined, definition), false)
})

// ---------------------------------------------------------------------------
// setup(ctx) wiring against a fake host context + fake v1 factory
// ---------------------------------------------------------------------------

function eventQueue() {
  const queue = []
  let onPush = () => {}
  const subscribe = async function* ({ signal }) {
    while (true) {
      while (queue.length > 0) yield queue.shift()
      if (signal?.aborted) return
      await new Promise((resolve) => {
        onPush = resolve
        signal?.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }
  return { subscribe, push: (event) => { queue.push(event); onPush() } }
}

function createFakeContext({ directory = "/tmp/fake-project", events } = {}) {
  const state = {
    addedTools: new Map(),
    toolHooks: new Map(),
    sessionHooks: new Map(),
    agents: new Map(),
    commands: new Map(),
    prompts: [],
    signals: [],
  }
  const ctx = {
    location: { directory },
    options: {},
    tool: {
      transform: async (fn) => {
        const registry = {
          add: (tool) => state.addedTools.set(tool.name, tool),
          get: (name) => state.addedTools.get(name),
          update: (name, updater) => {
            const tool = state.addedTools.get(name)
            if (tool) updater(tool)
          },
        }
        await fn(registry)
        return { dispose: async () => {} }
      },
      hook: async (kind, callback) => {
        state.toolHooks.set(kind, callback)
        return { dispose: async () => {} }
      },
    },
    session: {
      hook: async (kind, callback) => {
        state.sessionHooks.set(kind, callback)
        return { dispose: async () => {} }
      },
      switchAgent: async () => {},
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: state.directories?.[sessionID] ?? directory } }),
      prompt: async (input) => {
        state.prompts.push(input)
        return { id: "msg_prompted" }
      },
    },
    agent: {
      list: async () => ({ data: [...state.agents.values()] }),
      transform: async (fn) => {
        await fn({
          get: (id) => state.agents.get(id),
          update: (id, updater) => {
            if (!state.agents.has(id)) state.agents.set(id, { id, mode: "all", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] })
            updater(state.agents.get(id))
          },
        })
        return { dispose: async () => {} }
      },
    },
    command: {
      list: async () => ({ data: [...state.commands.values()] }),
      transform: async (fn) => {
        await fn({ add: (command) => state.commands.set(command.name, command) })
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: async function* ({ signal }) {
        state.signals.push(signal)
        if (events) {
          yield* events.subscribe({ signal })
          return
        }
        await new Promise((resolve) => {
          if (signal?.aborted) return resolve()
          signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    },
  }
  return { ctx, state }
}

function fakeV1Factory() {
  const calls = {
    factory: [],
    chatMessage: [],
    command: [],
    events: [],
    compacting: [],
    systemTransform: [],
    executeBefore: [],
    executeAfter: [],
    dispose: 0,
  }
  const hooks = {
    config: async (config) => {
      config.agent ||= {}
      config.agent.goal = { description: "goal agent", mode: "primary", prompt: "p" }
      config.agent["goal-verify"] = {
        description: "verifier",
        mode: "subagent",
        hidden: true,
        prompt: "verify",
        permission: { "*": "deny", read: "allow" },
        tools: { write: false },
      }
    },
    "chat.message": async (input, output) => {
      calls.chatMessage.push({ input, output })
    },
    "command.execute.before": async (input, output) => {
      calls.command.push({ input, output })
      output.parts = [{ type: "text", text: "framed reply", metadata: { "opencode-goal-plugin": { kind: "command" } } }]
    },
    event: async (payload) => {
      calls.events.push(payload)
    },
    "experimental.session.compacting": async (input, output) => {
      calls.compacting.push({ input, output })
      output.context.push("goal summary context")
    },
    "experimental.chat.system.transform": async (input, output) => {
      calls.systemTransform.push({ input, output })
      output.system = [...output.system, "<opencode_goal_plugin id='g1'>goal</opencode_goal_plugin>"]
    },
    "tool.execute.before": async (input, output) => {
      calls.executeBefore.push({ input, output })
      if (output && output.args) output.args.todos = [{ id: "t1", content: "mirror row" }]
    },
    "tool.execute.after": async (input, output) => {
      calls.executeAfter.push({ input, output })
    },
    "tool.definition": async () => {},
    dispose: async () => {
      calls.dispose += 1
    },
    tool: {
      goal_status: {
        description: "Return goal state.",
        args: { verbose: z.boolean().optional() },
        execute: async () => ({ title: "status", output: "idle", metadata: { k: 1 } }),
      },
    },
  }
  const GoalPlugin = async (context, options) => {
    calls.factory.push({ context, options })
    return hooks
  }
  return { GoalPlugin, hooks, calls }
}

const waitFor = async (predicate, label = "condition") => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(predicate(), `timed out waiting for ${label}`)
}

test("setup registers tools with JSON-Schema inputs and maps results", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const tool = state.addedTools.get("goal_status")
  assert.ok(tool, "goal_status registered")
  assert.equal(tool.description, "Return goal state.")
  assert.equal(tool.input.type, "object")
  assert.equal(tool.input.properties.verbose.type, "boolean")
  // Offered to the model by name, not only inside Code Mode.
  assert.deepEqual(tool.options, { codemode: false })

  const result = await tool.execute({ verbose: true }, { sessionID: "ses_1", id: "call_1", signal: "SIG" })
  assert.deepEqual(result, { content: "status\nidle", metadata: { k: 1 } })

  await dispose()
})

test("setup wires tool execute.before so args mutations land on the v2 payload", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const before = state.toolHooks.get("execute.before")
  assert.ok(before, "execute.before wired")
  const payload = { tool: "todowrite", sessionID: "ses_1", id: "call_2", input: { todos: [] } }
  await before(payload)
  // The mirror's property write landed on the v2 payload's own input bag.
  assert.deepEqual(payload.input.todos, [{ id: "t1", content: "mirror row" }])

  await dispose()
})

test("setup wires tool execute.after with the completed result mapped back", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const after = state.toolHooks.get("execute.after")
  assert.ok(after, "execute.after wired")
  await after({
    tool: "todowrite",
    sessionID: "ses_1",
    id: "call_3",
    input: { todos: [] },
    status: "completed",
    result: { content: "written", metadata: { m: 2 } },
  })
  assert.deepEqual(fake.calls.executeAfter.at(-1).output, {
    title: "",
    output: "written",
    metadata: { m: 2 },
  })

  await dispose()
})

test("prompt hook bridges chat.message and routes /goal text through the command bridge", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const prompt = state.sessionHooks.get("prompt")
  assert.ok(prompt, "prompt hook wired")

  // Ordinary user text reaches chat.message and is left as typed.
  const plain = { sessionID: "ses_1", messageID: "msg_1", prompt: { text: "hello" }, delivery: "steer" }
  await prompt(plain)
  assert.equal(fake.calls.chatMessage.at(-1).input.sessionID, "ses_1")
  assert.equal(fake.calls.chatMessage.at(-1).input.messageID, "msg_1")
  assert.equal(fake.calls.command.length, 0)
  assert.equal(plain.prompt.text, "hello")

  // /goal text runs the v1 command handler, and its framed text with the plugin
  // marker is what the model and the transcript get.
  const command = { sessionID: "ses_1", messageID: "msg_2", prompt: { text: "/goal pause" }, delivery: "steer" }
  await prompt(command)
  assert.equal(fake.calls.command.length, 1)
  assert.equal(fake.calls.command.at(-1).input.command, "goal")
  assert.equal(fake.calls.command.at(-1).input.arguments, "pause")
  assert.equal(command.prompt.text, "framed reply")
  assert.deepEqual(command.metadata, { "opencode-goal-plugin": { kind: "command" } })
  const { input, output } = fake.calls.chatMessage.at(-1)
  assert.equal(input.messageID, "msg_2")
  assert.equal(output.parts.length, 1)
  assert.equal(output.parts[0].text, "framed reply")
  assert.equal(output.parts[0].messageID, "msg_2")
  assert.equal(output.parts[0].synthetic, true)

  // Another word that starts the same is not the command.
  await prompt({ sessionID: "ses_1", messageID: "msg_3", prompt: { text: "/goalkeeper stats" } })
  assert.equal(fake.calls.command.length, 1)

  await dispose()
})

test("v2CommandTextBridge: false disables the /goal text bridge", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  ctx.options = { v2CommandTextBridge: false }
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const prompt = state.sessionHooks.get("prompt")
  await prompt({ sessionID: "ses_1", messageID: "msg_3", prompt: { text: "/goal pause" } })
  assert.equal(fake.calls.command.length, 0)
  assert.equal(fake.calls.chatMessage.length, 1)

  await dispose()
})

test("compaction hook is bridged onto session.hook('compaction')", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const compaction = state.sessionHooks.get("compaction")
  assert.ok(compaction, "compaction wired")
  const input = { sessionID: "ses_1", system: [{ type: "text", text: "Summarize." }], messages: [] }
  await compaction(input)
  assert.deepEqual(input.system.map((block) => block.text), ["Summarize.", "goal summary context"])

  await dispose()
})

test("context hook splices the system array when the system transform fires", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const contextHook = state.sessionHooks.get("context")
  assert.ok(contextHook, "context wired")
  const system = [{ type: "text", text: "base prompt" }]
  await contextHook({ sessionID: "ses_1", system })
  assert.equal(system.length, 2)
  assert.equal(system[0].text, "base prompt")
  assert.equal(system[1].type, "text")
  assert.match(system[1].text, /<opencode_goal_plugin id='g1'>/)

  await dispose()
})

test("agents get the v1 definition as a v2 system prompt and rules", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  assert.equal(state.agents.get("goal").system, "p")
  const verifier = state.agents.get("goal-verify")
  assert.equal(verifier.system, "verify")
  assert.equal(verifier.mode, "subagent")
  assert.equal(verifier.hidden, true)
  assert.deepEqual(verifier.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "write", resource: "*", effect: "deny" },
  ])

  await dispose()
})

const auditPrompt = { sessionID: "ses_child", agent: "goal-verify", parts: [{ type: "text", text: "check" }] }

test("the verifier's rules are restored when the host added the config's allow-all", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
  const { client } = fake.calls.factory[0].context

  state.agents.get("goal-verify").permissions.push({ action: "*", resource: "*", effect: "allow" })
  await client.session.promptAsync(auditPrompt)
  assert.equal(state.prompts.length, 1)
  assert.equal(state.agents.get("goal-verify").permissions.at(-1).effect, "deny")

  // A host where the rules cannot be restored gets no audit at all.
  state.agents.get("goal-verify").permissions.push({ action: "*", resource: "*", effect: "allow" })
  ctx.agent.transform = async () => {}
  await assert.rejects(client.session.promptAsync(auditPrompt), /cannot safely use unrestricted agent/)
  assert.equal(state.prompts.length, 1)

  await dispose()
})

test("a user's own agent under the verifier's name is kept and never audits", async () => {
  for (const when of ["before the plugin", "after the plugin"]) {
    const fake = fakeV1Factory()
    const { ctx, state } = createFakeContext()
    const own = { id: "goal-verify", system: "mine", permissions: [] }
    if (when === "before the plugin") state.agents.set("goal-verify", own)
    const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
    if (when === "after the plugin") state.agents.set("goal-verify", own)

    const { client } = fake.calls.factory[0].context
    await assert.rejects(client.session.promptAsync(auditPrompt), /cannot safely use existing agent/, when)
    assert.deepEqual(state.agents.get("goal-verify"), { id: "goal-verify", system: "mine", permissions: [] })
    await dispose()
  }
})

test("the goal command sends /goal text and takes its name back from the config", async () => {
  const events = eventQueue()
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext({ events })
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  const own = state.commands.get("goal")
  await own.execute({ sessionID: "ses_1", prompt: { text: "ship it" }, delivery: "steer" })
  assert.deepEqual(state.prompts, [{ sessionID: "ses_1", text: "/goal ship it", delivery: "steer" }])

  state.commands.set("goal", { name: "goal", description: "from the config" })
  events.push({ id: "evt_1", type: "plugin.updated", location: { directory: "/tmp/fake-project" }, data: {} })
  await waitFor(() => state.commands.get("goal").description === own.description, "the command to be registered again")

  await dispose()
})

test("a finished v2 run reaches the v1 event handler as session.idle", async () => {
  const events = eventQueue()
  const fake = fakeV1Factory()
  const { ctx } = createFakeContext({ events })
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  events.push(run("session.execution.started"))
  events.push(run("session.execution.succeeded"))
  await waitFor(() => fake.calls.events.length === 2, "event dispatch")
  const payload = fake.calls.events.at(-1)
  assert.equal(payload.directory, "/tmp/fake-project")
  assert.equal(payload.event.type, "session.idle")
  assert.equal(payload.event.properties.sessionID, "ses_1")

  await dispose()
})

test("events of another directory's sessions are ignored", async () => {
  const events = eventQueue()
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext({ events })
  state.directories = { ses_other: "/tmp/other-project" }
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  events.push({ id: "evt_1", type: "session.execution.succeeded", data: { sessionID: "ses_other" } })
  events.push(run("session.execution.succeeded"))
  await waitFor(() => fake.calls.events.length > 0, "event dispatch")
  assert.deepEqual(fake.calls.events.map(({ event }) => event.properties.sessionID), ["ses_1"])

  await dispose()
})

test("an idle waits for the session's previous idle pass; other events do not", async () => {
  const events = eventQueue()
  const fake = fakeV1Factory()
  const seen = []
  const releases = []
  fake.hooks.event = async ({ event }) => {
    seen.push(event.type)
    if (event.type === "session.idle") await new Promise((resolve) => releases.push(resolve))
  }
  const { ctx } = createFakeContext({ events })
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)

  events.push(run("session.execution.succeeded", {}, "evt_1"))
  events.push(run("session.execution.started", {}, "evt_2"))
  events.push(run("session.execution.succeeded", {}, "evt_3"))
  await waitFor(() => seen.length === 2, "the first idle and the next start")
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(seen, ["session.idle", "session.status"])
  releases.shift()()
  await waitFor(() => seen.length === 3, "the second idle")
  assert.equal(seen[2], "session.idle")
  releases.shift()()

  await dispose()
})

test("dispose aborts the event stream, disposes the v1 runtime once, and is idempotent", async () => {
  const fake = fakeV1Factory()
  const { ctx, state } = createFakeContext()
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
  assert.equal(state.signals.length, 1)
  assert.equal(state.signals[0].aborted, false)

  await dispose()
  assert.equal(state.signals[0].aborted, true)
  assert.equal(fake.calls.dispose, 1)

  await dispose()
  assert.equal(fake.calls.dispose, 1)
})

test("setup mis-routed with a v1 PluginInput still lands on the v1 factory", async () => {
  const fake = fakeV1Factory()
  const setup = createV2Setup({ GoalPlugin: fake.GoalPlugin })
  const v1Input = { client: { session: {} }, directory: "/tmp/proj" }
  const hooks = await setup(v1Input, { persistState: false })
  assert.equal(hooks, fake.hooks)
  assert.deepEqual(fake.calls.factory.at(-1).context, v1Input)
  assert.deepEqual(fake.calls.factory.at(-1).options, { persistState: false })
})

test("setup degrades quietly when ctx surfaces are missing", async () => {
  const fake = fakeV1Factory()
  const ctx = { location: { directory: "/tmp/proj" }, options: {} }
  const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
  assert.equal(typeof dispose, "function")
  await dispose()
  assert.equal(fake.calls.dispose, 1)
})

// ---------------------------------------------------------------------------
// setup(ctx) against the REAL plugin factory (registration smoke, no host I/O)
// ---------------------------------------------------------------------------

test("the todo mirror is off on v2, whatever the options say", async () => {
  for (const options of [undefined, { mirrorTodos: "plan", maxTurns: 7 }]) {
    const fake = fakeV1Factory()
    const { ctx } = createFakeContext()
    ctx.options = options
    const dispose = await createV2Setup({ GoalPlugin: fake.GoalPlugin })(ctx)
    assert.deepEqual(fake.calls.factory[0].options, { ...options, mirrorTodos: "off" })
    await dispose()
  }
})

test("real GoalPlugin loads under a fake v2 context and registers its tools", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-v2-adapter-"))
  const { ctx, state } = createFakeContext({ directory })
  ctx.options = { persistState: false }
  const dispose = await createV2Setup({ GoalPlugin })(ctx)

  const expectedTools = [
    "goal_status",
    "goal_set",
    "goal_resume",
    "goal_plan_get",
    "goal_plan_set",
    "set_goal",
    "update_goal",
    "clear_goal",
  ]
  for (const name of expectedTools) {
    assert.ok(state.addedTools.has(name), `${name} registered`)
    assert.equal(state.addedTools.get(name).input.type, "object")
  }
  // Pausing is user-only (/goal halt), so no pause tool is registered.
  assert.equal(state.addedTools.has("goal_pause"), false)
  assert.ok(state.toolHooks.has("execute.before"))
  assert.ok(state.toolHooks.has("execute.after"))
  assert.ok(state.sessionHooks.has("prompt"))
  assert.ok(state.sessionHooks.has("compaction"))
  assert.ok(state.sessionHooks.has("context"))
  assert.ok(state.agents.has("goal"))
  assert.ok(state.commands.has("goal"))

  await dispose()
})

test("session.summarize asks v2 to compact, from either shape", async () => {
  const fetchMock = mockFetchRouter([{ method: "POST", path: "/api/session/ses_A/compact", body: { data: { id: "msg_1" } } }])
  try {
    const { session } = injectedServiceClient()
    const model = { providerID: "anthropic", modelID: "claude-x" }
    await session.summarize({ sessionID: "ses_A", ...model })
    await session.summarize({ path: { id: "ses_A" }, body: model })
    assert.equal(fetchMock.calls.length, 2)
    // v2 compacts with the session's model and rejects unknown keys.
    for (const call of fetchMock.calls) assert.deepEqual(call.body, {})
    assert.throws(() => session.summarize({ ...model }), /requires a sessionID/)
  } finally {
    fetchMock.restore()
  }
  const compacted = []
  await createV2ServiceClient({ session: { compact: async (input) => compacted.push(input) } }).session.summarize({ sessionID: "ses_A" })
  assert.deepEqual(compacted, [{ sessionID: "ses_A" }])
})
