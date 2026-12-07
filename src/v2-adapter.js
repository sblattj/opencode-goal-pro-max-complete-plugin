// v2 host adapter (opencode >= 2.0) for the goal plugin.
//
// The plugin keeps ONE entry module for both host generations: v1 hosts call
// `default.server(input, options)`, v2 hosts call `default.setup(ctx)` and
// ignore `server`. This file owns the v2 side of that pair:
//
//   * a client that stands in for v1's injected SDK client (the v2 setup
//     context carries none). It calls the in-process `ctx.session.*` methods
//     and falls back to the host's HTTP API, found through service.json, for
//     any method a host does not expose. In-process comes first because a
//     private server (`opencode --standalone`, plain `opencode serve`) writes
//     no service.json, and the file may belong to another server.
//   * v2 -> v1 translation of messages and events (v2-translate.js).
//   * zod → JSON-Schema tool registration through `ctx.tool.transform`.
//   * per-hook bridges for every mappable v1 hook kind, each registered
//     quietly so an unsupported surface degrades instead of failing the load.
//
// Deliberately NOT used: `@opencode-ai/sdk` (not a dependency of this package,
// and its v2 error interceptor turns non-JSON 404/405 responses into silent
// `data: undefined` fake successes).
//
// v1 surfaces with no v2 counterpart fail soft inside the plugin body by its
// own design: `session.todo`, `session.deleteMessage`, `config.providers`,
// `client.tui.showToast`, `client.app.log`. The adapter must not invent methods
// that fake success for them.

import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import {
  PLUGIN_METADATA_KEY,
  applyV1AgentDefinition,
  createEventTranslator,
  isLimitedToDefinition,
  toolContentText,
  v1Messages,
  v1UserTextPart,
} from "./v2-translate.js"

const SERVICE_FILE_RETRY_DELAYS_MS = [250, 500, 1000, 2000]

// ---------------------------------------------------------------------------
// Host sniffing. The primary discriminator is structural: which method the
// host calls. Each method additionally asserts its argument shape so a
// mis-routed call still lands on the right factory.
// ---------------------------------------------------------------------------

export function isV2SetupContext(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !value.client &&
      (typeof value.tool?.transform === "function" ||
        typeof value.session?.hook === "function"),
  )
}

export function isV1PluginInput(value) {
  return Boolean(value && typeof value === "object" && value.client && !value.tool)
}

// ---------------------------------------------------------------------------
// Service endpoint discovery.
//
// v2 hosts publish { url, password } in service.json under the opencode state
// directory. When XDG_STATE_HOME is redirected the server may still write the
// real default path, so BOTH candidates are read and whichever parses wins.
// ---------------------------------------------------------------------------

function serviceFilePaths() {
  const paths = []
  if (process.env.XDG_STATE_HOME) {
    paths.push(join(process.env.XDG_STATE_HOME, "opencode", "service.json"))
  }
  paths.push(join(homedir(), ".local", "state", "opencode", "service.json"))
  return [...new Set(paths)]
}

export async function readServiceEndpointOnce() {
  for (const filePath of serviceFilePaths()) {
    try {
      const parsed = JSON.parse(await fs.readFile(filePath, "utf8"))
      if (typeof parsed?.url === "string" && parsed.url) return parsed
    } catch {}
  }
  return undefined
}

async function readServiceEndpoint() {
  for (let attempt = 0; ; attempt++) {
    const service = await readServiceEndpointOnce()
    if (service) return service
    if (attempt >= SERVICE_FILE_RETRY_DELAYS_MS.length) return undefined
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, SERVICE_FILE_RETRY_DELAYS_MS[attempt])
      timer.unref?.()
    })
  }
}

// ---------------------------------------------------------------------------
// HTTP client shim (replaces v1's injected SDK client).
// ---------------------------------------------------------------------------

function baseUrlFrom(service) {
  return `${service.url.replace(/\/+$/, "")}/api`
}

function serviceHeaders(service) {
  const headers = { "content-type": "application/json" }
  if (typeof service.password === "string" && service.password) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`
  }
  return headers
}

// The plugin's session API feeds BOTH historical SDK argument shapes into
// `client.session.<op>`: flat `{ sessionID, ...body }` and legacy
// `{ path: { id }, body | query }`. Extract the parts the routes need.
export function sessionIDFrom(input) {
  const id = input?.sessionID ?? input?.path?.id ?? input?.path?.sessionID
  return typeof id === "string" && id ? id : undefined
}

export function bodyFrom(input) {
  if (!input || typeof input !== "object") return {}
  if (input.body !== undefined) {
    return input.body && typeof input.body === "object" ? input.body : {}
  }
  const body = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === "sessionID" || key === "path" || key === "query") continue
    body[key] = value
  }
  return body
}

function queryFrom(input) {
  return input && typeof input === "object" && input.query && typeof input.query === "object"
    ? input.query
    : undefined
}

// The only keys the v2 routes accept; they reject a body with any other.
// Enough for the turn that was just compacted; the plugin reads only recent ones.
const MAX_COMPACTED_MESSAGES = 200
const PROMPT_KEYS = ["id", "text", "files", "agents", "skills", "metadata", "delivery", "resume"]
const CREATE_KEYS = ["id", "parentID", "title", "agent", "model", "location", "metadata", "permissions"]
const UPDATE_KEYS = ["title", "metadata", "permissions", "archived"]

function pick(source, keys) {
  const out = {}
  for (const key of keys) if (source?.[key] !== undefined) out[key] = source[key]
  return out
}

function v2ModelRef(model, variant) {
  const id = model?.modelID ?? model?.id
  if (typeof id !== "string" || !id || typeof model?.providerID !== "string" || !model.providerID) return undefined
  const chosen = variant ?? model.variant
  return { id, providerID: model.providerID, ...(typeof chosen === "string" && chosen ? { variant: chosen } : {}) }
}

// Translate a v1 prompt body (parts[]-based) onto v2's text-based
// SessionPromptInput:
//   * `parts[]` → `text` (the plugin's prompts are single text parts)
//   * part-level `metadata["opencode-goal-plugin"]` (the continuation nonce)
//     is hoisted to message-level `metadata` so correlation can survive
//   * `messageID` → `id`
//   * `agent` and `model`/`variant` are returned separately: v2 sets them on the
//     session, not per prompt.
export function translatePromptBody(body) {
  const source = body && typeof body === "object" ? body : {}
  const translated = pick(source, PROMPT_KEYS)
  const parts = Array.isArray(source.parts) ? source.parts : []
  const texts = []
  const metadata = {}
  for (const part of parts) {
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
      texts.push(part.text)
    }
    const nonce = part?.metadata?.[PLUGIN_METADATA_KEY]
    if (nonce !== undefined) metadata[PLUGIN_METADATA_KEY] = nonce
  }
  if (texts.length > 0) translated.text = texts.join("\n")
  if (typeof source.messageID === "string" && source.messageID) translated.id = source.messageID
  if (Object.keys(metadata).length > 0) {
    translated.metadata = {
      ...(source.metadata && typeof source.metadata === "object" ? source.metadata : {}),
      ...metadata,
    }
  }
  return {
    body: translated,
    agent: typeof source.agent === "string" && source.agent ? source.agent : undefined,
    model: v2ModelRef(source.model, source.variant),
  }
}

/**
 * Build the v1-shaped `client` object handed to the plugin factory. The
 * session object ALWAYS exists (the factory throws at creation time without
 * it — that would fail the whole plugin under v2); when no service endpoint
 * can be read, every method rejects per-call and each plugin call site fails
 * soft individually.
 */
export function createV2ServiceClient(ctx = {}, options = {}) {
  const state = {
    service: options.service ?? null,
    baseUrl: options.service ? baseUrlFrom(options.service) : "",
  }

  const ensureService = async () => {
    if (state.service) return state.service
    const service = await readServiceEndpoint()
    if (!service) return null
    state.service = service
    state.baseUrl = baseUrlFrom(service)
    return service
  }

  const send = async (operation, method, path, body) => {
    if (!(await ensureService())) {
      throw new Error(`OpenCode v2 service endpoint unavailable (session.${operation})`)
    }
    const attempt = () => {
      const service = state.service
      return globalThis.fetch(`${state.baseUrl}${path}`, {
        method,
        headers: serviceHeaders(service),
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    }
    let response
    try {
      response = await attempt()
    } catch (error) {
      throw new Error(`OpenCode v2 service request failed (session.${operation}): ${String(error?.message || error)}`)
    }
    if (response.status === 401) {
      // Password rotation: lazily re-read service.json once before failing.
      try {
        const rotated = await readServiceEndpointOnce()
        if (rotated && rotated.password !== state.service.password) {
          state.service = rotated
          state.baseUrl = baseUrlFrom(rotated)
          response = await attempt()
        }
      } catch {}
    }
    if (!response.ok) {
      throw new Error(`OpenCode v2 service request failed (session.${operation}): HTTP ${response.status}`)
    }
    const text = await response.text().catch(() => "")
    if (!text) return { data: undefined }
    try {
      return JSON.parse(text)
    } catch {
      return { data: text }
    }
  }

  // Return the RAW parsed body: the plugin's session API unwraps the {data}
  // envelope itself (opencode-session-api.js `unwrapData`), so unwrapping
  // here would strip one level too many.
  const requireSessionID = (operation, input) => {
    const sessionID = sessionIDFrom(input)
    if (!sessionID) {
      throw new Error(`OpenCode v2 service call requires a sessionID (session.${operation})`)
    }
    return sessionID
  }

  const sessionPath = (sessionID, suffix = "") => `/session/${encodeURIComponent(sessionID)}${suffix}`
  // In-process method when the host has it, HTTP otherwise.
  const call = (operation, method, args, http) =>
    typeof ctx?.session?.[method] === "function" ? ctx.session[method](args) : send(operation, ...http)
  const unwrap = (value) =>
    value && typeof value === "object" && !Array.isArray(value) && "data" in value ? value.data : value

  const getSession = async (sessionID) =>
    unwrap(await call("get", "get", { sessionID }, ["GET", sessionPath(sessionID)]))

  const listMessages = async (sessionID) => {
    if (typeof ctx?.session?.context === "function") {
      const current = unwrap(await ctx.session.context({ sessionID }))
      // v2's context starts at the last compaction; v1 lists the whole session.
      // Without the messages before it, a turn that ended in `[goal:complete]`
      // and was compacted before the idle pass would be missed.
      const earlier = current?.[0]?.type === "compaction" ? (options.compactedMessages?.get(sessionID) ?? []) : []
      const seen = new Set(earlier.length ? current.map((message) => message.id) : [])
      return v1Messages([...earlier.filter((message) => !seen.has(message.id)), ...(current ?? [])], sessionID)
    }
    // The HTTP list is newest first; v1 callers read it oldest first.
    const listed = unwrap(await send("messages", "GET", sessionPath(sessionID, "/message?order=desc&limit=200")))
    return v1Messages(Array.isArray(listed) ? [...listed].reverse() : [], sessionID)
  }

  const promptSession = async (operation, input) => {
    const sessionID = requireSessionID(operation, input)
    const { body, agent, model } = translatePromptBody(bodyFrom(input))
    if (agent) await options.assertAgentUsable?.(agent)
    if (agent || model) {
      // Switching writes an entry into the transcript, so only do it on change.
      const session = await getSession(sessionID).catch(() => undefined)
      if (agent && session?.agent !== agent) {
        if (typeof ctx?.session?.switchAgent === "function") {
          await ctx.session.switchAgent({ sessionID, agent })
        } else if (operation === "prompt") {
          // Only audits use `prompt`, and an audit must never run under another
          // agent's permissions.
          throw new Error(`OpenCode v2 host cannot switch the session to agent ${JSON.stringify(agent)}`)
        }
      }
      const current = session?.model
      if (
        model &&
        current &&
        typeof ctx?.session?.switchModel === "function" &&
        (current.id !== model.id ||
          current.providerID !== model.providerID ||
          (model.variant !== undefined && current.variant !== model.variant))
      ) {
        await ctx.session.switchModel({ sessionID, model })
      }
    }
    return {
      sessionID,
      response: await call(operation, "prompt", { sessionID, ...body }, ["POST", sessionPath(sessionID, "/prompt"), body]),
    }
  }

  const session = {
    // A new v2 session has no title where v1 has a placeholder. v2 still reads
    // that placeholder as "untitled", so `/goal clear` can put it back.
    get: async (input) => {
      const info = await getSession(requireSessionID("get", input))
      const created = new Date(info?.time?.created ?? NaN)
      if (!info || info.title || Number.isNaN(created.getTime())) return { data: info }
      return { data: { ...info, title: `${info.parentID ? "Child" : "New"} session - ${created.toISOString()}` } }
    },
    messages: async (input) => {
      const messages = await listMessages(requireSessionID("messages", input))
      const limit = Number((queryFrom(input) ?? bodyFrom(input)).limit)
      return { data: limit > 0 ? messages.slice(-limit) : messages }
    },
    // v2 prompts return once queued, which is what v1's promptAsync does.
    promptAsync: async (input) => (await promptSession("promptAsync", input)).response,
    // v1's prompt resolves with the finished answer, so wait for the run.
    prompt: async (input) => {
      const { sessionID } = await promptSession("prompt", input)
      await call("wait", "wait", { sessionID }, ["POST", `/experimental${sessionPath(sessionID, "/wait")}`])
      const answer = (await listMessages(sessionID)).findLast((message) => message.info.role === "assistant")
      return { data: answer }
    },
    create: async (input) => {
      const source = bodyFrom(input)
      const body = pick(source, CREATE_KEYS)
      const model = v2ModelRef(source.model, source.variant)
      if (model) body.model = model
      if (!body.location && options.directory) body.location = { directory: options.directory }
      return { data: unwrap(await call("create", "create", body, ["POST", "/session", body])) }
    },
    update: (input) => {
      const sessionID = requireSessionID("update", input)
      const body = pick(bodyFrom(input), UPDATE_KEYS)
      return call("update", "update", { sessionID, ...body }, ["PATCH", sessionPath(sessionID), body])
    },
    // v1's summarize is v2's compact. It uses the session's own model.
    summarize: (input) => {
      const sessionID = requireSessionID("summarize", input)
      return call("summarize", "compact", { sessionID }, ["POST", sessionPath(sessionID, "/compact"), {}])
    },
    delete: (input) => {
      const sessionID = requireSessionID("delete", input)
      return call("delete", "remove", { sessionID }, ["DELETE", sessionPath(sessionID)])
    },
    abort: (input) => {
      const sessionID = requireSessionID("abort", input)
      return call("abort", "interrupt", { sessionID }, ["POST", sessionPath(sessionID, "/interrupt")])
    },
  }
  if (options.statuses && typeof ctx?.session?.list === "function") {
    session.children = async (input) => ({
      data: unwrap(await ctx.session.list({ parentID: requireSessionID("children", input) })),
    })
    session.status = async () => ({ data: options.statuses() })
  }
  return { session }
}

// ---------------------------------------------------------------------------
// Tool + hook bridges.
// ---------------------------------------------------------------------------

function toolInputSchema(args) {
  try {
    if (args && typeof args === "object" && typeof z.object === "function" && typeof z.toJSONSchema === "function") {
      return z.toJSONSchema(z.object(args), { target: "draft-2020-12" })
    }
  } catch {}
  return { type: "object" }
}

// v1 tool results are strings or {title, output, metadata}; v2 Tool.Results
// are {content, metadata?}.
function toolResultToV2(result) {
  if (typeof result === "string") return { content: result }
  const title = typeof result?.title === "string" ? result.title : ""
  const output = result?.output
  const outputText =
    typeof output === "string"
      ? output
      : output === undefined || output === null
        ? ""
        : (JSON.stringify(output, null, 2) ?? String(output))
  const adapted = { content: [title, outputText].filter(Boolean).join("\n") || "{}" }
  if (result?.metadata && typeof result.metadata === "object") adapted.metadata = result.metadata
  return adapted
}

// One unsupported surface must never kill the plugin load: the shipped v2
// typings lag the binary, so every registration is guarded and quiet.
function registerQuietly(register) {
  try {
    const pending = register()
    return pending && typeof pending.catch === "function" ? pending.catch(() => {}) : Promise.resolve()
  } catch {
    return Promise.resolve()
  }
}

function promptHookText(input) {
  const prompt = input?.prompt
  if (prompt && typeof prompt === "object" && typeof prompt.text === "string") return prompt.text
  const parts = Array.isArray(prompt?.parts) ? prompt.parts : []
  const texts = []
  for (const part of parts) {
    if (part && typeof part === "object" && typeof part.text === "string") texts.push(part.text)
  }
  return texts.length > 0 ? texts.join("\n") : undefined
}

// `update` creates a missing agent (seen on 2.2.5). As on v1, an agent the user
// already defined under the same name is left alone; returns false for that.
function registerAgentDefinition(draft, name, definition) {
  if (typeof draft?.update !== "function") return true
  if (typeof draft.get === "function" && draft.get(name)) return false
  draft.update(name, (agent) => {
    if (agent && typeof agent === "object") applyV1AgentDefinition(agent, definition ?? {})
  })
  return true
}

// ---------------------------------------------------------------------------
// setup(ctx) — the v2 entry.
// ---------------------------------------------------------------------------

/**
 * Build the `setup(ctx)` function for the dual-host default export.
 *
 * @param {object} args
 * @param {Function} args.GoalPlugin the v1 hook factory (same reference the
 *   default export's `server` key carries).
 * @param {string} [args.commandName] fallback /command name ("goal").
 * @param {boolean} [args.commandTextBridge] enable the v2 /goal text bridge
 *   (default true; `v2CommandTextBridge: false` in plugin options disables).
 */
export function createV2Setup({ GoalPlugin, commandName = "goal", commandTextBridge = true } = {}) {
  if (typeof GoalPlugin !== "function") {
    throw new TypeError("createV2Setup requires the GoalPlugin factory")
  }
  return async function goalPluginV2Setup(context, legacyOptions) {
    // Mis-route guard: a v1 host that somehow called `setup` with a
    // PluginInput still lands on the v1 factory.
    if (isV1PluginInput(context)) return GoalPlugin(context, legacyOptions)

    const ctx = context
    const directory =
      typeof ctx?.location?.directory === "string" && ctx.location.directory
        ? ctx.location.directory
        : process.cwd()
    const pluginOptions = ctx?.options ?? {}
    const bridgeEnabled = commandTextBridge && pluginOptions.v2CommandTextBridge !== false
    const effectiveCommandName =
      typeof pluginOptions.commandName === "string" && pluginOptions.commandName.trim()
        ? pluginOptions.commandName.trim()
        : commandName

    const translator = createEventTranslator()
    // v1 refuses an audit when the user already owns the verifier's name, since
    // that agent's permissions are unknown. v2 only shows its agents later, in
    // the agent transform, so the refusal happens at prompt time.
    const foreignVerifiers = new Set()
    const verifierDefinitions = new Map()
    const assertAgentUsable = async (name) => {
      const definition = verifierDefinitions.get(name)
      if (!definition) return
      const refuse = (why) => {
        throw new Error(
          `completionAudit cannot safely use ${why} agent ${JSON.stringify(name)}; choose an unused verifierAgentName`,
        )
      }
      if (foreignVerifiers.has(name)) refuse("existing")
      // 2.x adds the config's own rules to every agent after the plugins load,
      // so `permission: "allow"` ends up behind the verifier's deny rules and
      // wins. Register the rules again, now last, and check what the host holds.
      const current = async () => {
        const listed = await ctx.agent.list()
        return (Array.isArray(listed) ? listed : (listed?.data ?? [])).find((agent) => (agent?.id ?? agent?.name) === name)
      }
      let agent = await current()
      if (agent && agent.system !== definition.prompt) refuse("existing")
      if (!isLimitedToDefinition(agent, definition)) {
        await ctx.agent.transform((draft) => {
          draft.update(name, (entry) => applyV1AgentDefinition(entry, definition))
        })
        agent = await current()
      }
      if (!isLimitedToDefinition(agent, definition)) refuse("unrestricted")
    }
    // Session id -> the messages its last compaction took out of the context.
    const compactedMessages = new Map()
    const client = createV2ServiceClient(ctx, {
      directory,
      compactedMessages,
      statuses: translator.statuses,
      assertAgentUsable,
    })
    const sessionDirectories = new Map()
    // The todo mirror cannot work on 2.x. `todowrite` is off by default there, and
    // with it on, the Todo section draws the input the model sent, not the rows a
    // hook put in its place: the mirror's `todowrite({todos: []})` would blank it.
    const hooks = await GoalPlugin({ client, directory }, { ...pluginOptions, mirrorTodos: "off" })
    const pending = []

    // --- tools (+ best-effort tool.definition bridge) ---
    if (hooks?.tool && typeof ctx?.tool?.transform === "function") {
      const definitions = hooks.tool
      const toolDefinitionHook =
        typeof hooks["tool.definition"] === "function" ? hooks["tool.definition"] : null
      pending.push(
        registerQuietly(() =>
          ctx.tool.transform((registry) => {
            for (const [name, definition] of Object.entries(definitions)) {
              if (!definition || typeof definition.execute !== "function") continue
              try {
                registry.add({
                  name,
                  description: typeof definition.description === "string" ? definition.description : "",
                  input: toolInputSchema(definition.args),
                  // Without this, 2.x only offers a plugin's tools inside its
                  // `execute` (Code Mode) tool, and the goal prompts call them
                  // by name.
                  options: { codemode: false },
                  execute: async (args, toolCtx) =>
                    toolResultToV2(
                      await definition.execute(args, {
                        ...toolCtx,
                        directory,
                        abort: toolCtx?.signal,
                        callID: toolCtx?.id,
                      }),
                    ),
                })
              } catch {}
            }
            // tool.definition bridge: append the todo-mirror paragraph to the
            // host's todowrite description when the registry exposes reads.
            if (toolDefinitionHook && registry && typeof registry.get === "function") {
              try {
                const existing = registry.get("todowrite")
                if (existing && typeof existing.description === "string") {
                  const output = { description: existing.description }
                  Promise.resolve(toolDefinitionHook({ toolID: "todowrite", tool: existing }, output))
                    .then(() => {
                      if (
                        typeof output.description === "string" &&
                        output.description !== existing.description &&
                        typeof registry.update === "function"
                      ) {
                        registry.update("todowrite", (def) => {
                          if (def && typeof def === "object") def.description = output.description
                        })
                      }
                    })
                    .catch(() => {})
                }
              } catch {}
            }
          }),
        ),
      )
    }

    // --- tool.execute.before / after ---
    if (typeof hooks?.["tool.execute.before"] === "function" && typeof ctx?.tool?.hook === "function") {
      const handler = hooks["tool.execute.before"]
      // Errors deliberately propagate: throwing from execute.before is the
      // plugin's designed mechanism for blocking tool calls during a control
      // command turn.
      pending.push(
        registerQuietly(() =>
          ctx.tool.hook("execute.before", (input) =>
            handler(
              {
                tool: input?.tool,
                sessionID: input?.sessionID,
                messageID: input?.messageID,
                callID: input?.id,
              },
              // Passing the v2 payload's own `input` bag as `output.args`
              // means the todo mirror's property writes land on the mutable
              // field the host may read back.
              { args: input?.input },
            ),
          ),
        ),
      )
    }
    if (typeof hooks?.["tool.execute.after"] === "function" && typeof ctx?.tool?.hook === "function") {
      const handler = hooks["tool.execute.after"]
      pending.push(
        registerQuietly(() =>
          ctx.tool.hook("execute.after", (input) => {
            const result = input?.status === "error" ? undefined : input?.result
            return handler(
              {
                tool: input?.tool,
                sessionID: input?.sessionID,
                messageID: input?.messageID,
                callID: input?.id,
                args: input?.input,
              },
              {
                title: "",
                output: toolContentText(result?.content),
                metadata: result?.metadata && typeof result.metadata === "object" ? result.metadata : undefined,
              },
            )
          }),
        ),
      )
    }

    // --- session hooks: prompt (chat.message + /goal text bridge),
    //     compaction, context (system transform) ---
    const chatMessageHook = typeof hooks?.["chat.message"] === "function" ? hooks["chat.message"] : null
    const commandHook =
      typeof hooks?.["command.execute.before"] === "function" ? hooks["command.execute.before"] : null
    if ((chatMessageHook || (bridgeEnabled && commandHook)) && typeof ctx?.session?.hook === "function") {
      pending.push(
        registerQuietly(() =>
          ctx.session.hook("prompt", async (input) => {
            const sessionID = input?.sessionID
            if (!sessionID) return
            sessionDirectories.set(sessionID, directory)
            const messageID = input.messageID
            const prefix = `/${effectiveCommandName}`
            const promptText = promptHookText(input)
            if (
              bridgeEnabled &&
              commandHook &&
              typeof promptText === "string" &&
              input.prompt &&
              (promptText === prefix || (promptText.startsWith(prefix) && /^\s/.test(promptText.slice(prefix.length))))
            ) {
              // v2 has no hook that runs before a command, so run the v1
              // command handler here and send its framed text to the model in
              // place of the raw `/goal ...` text. The host stores both the
              // rewritten text and the metadata on the user message.
              const commandOutput = { parts: [] }
              await commandHook(
                { command: effectiveCommandName, sessionID, arguments: promptText.slice(prefix.length).trim() },
                commandOutput,
              )
              const framed = commandOutput.parts.find((part) => part?.type === "text" && typeof part.text === "string")
              if (framed) {
                input.prompt.text = framed.text
                if (framed.metadata) input.metadata = { ...input.metadata, ...framed.metadata }
              }
            }
            if (!chatMessageHook) return
            const part = v1UserTextPart({
              sessionID,
              messageID,
              text: promptHookText(input),
              metadata: input.metadata,
            })
            await chatMessageHook(
              { sessionID, messageID },
              { message: { id: messageID, role: "user", sessionID }, parts: [part] },
            )
            // The v1 hook may reframe a command's text in place.
            if (input.prompt && part.text !== promptHookText(input)) input.prompt.text = part.text
          }),
        ),
      )
    }

    if (typeof hooks?.["experimental.session.compacting"] === "function" && typeof ctx?.session?.hook === "function") {
      const handler = hooks["experimental.session.compacting"]
      pending.push(
        registerQuietly(() =>
          // v2 has no context list for this hook; the summarizer reads `system`.
          ctx.session.hook("compaction", async (input) => {
            const output = { context: [] }
            const sessionID = input?.sessionID ?? input?.session?.id
            if (sessionID && typeof ctx.session.context === "function") {
              const listed = await Promise.resolve(ctx.session.context({ sessionID })).catch(() => undefined)
              const messages = Array.isArray(listed) ? listed : listed?.data
              if (Array.isArray(messages)) compactedMessages.set(sessionID, messages.slice(-MAX_COMPACTED_MESSAGES))
            }
            await handler({ sessionID }, output)
            if (!Array.isArray(input?.system)) return
            for (const block of output.context) input.system.push({ type: "text", text: block })
          }),
        ),
      )
    }

    if (
      typeof hooks?.["experimental.chat.system.transform"] === "function" &&
      typeof ctx?.session?.hook === "function"
    ) {
      const handler = hooks["experimental.chat.system.transform"]
      pending.push(
        registerQuietly(() =>
          ctx.session.hook("context", async (input) => {
            if (input?.sessionID && typeof hooks["chat.params"] === "function") {
              await hooks["chat.params"]({ sessionID: input.sessionID, agent: input.agent, model: input.model })
            }
            const system = Array.isArray(input?.system) ? input.system : null
            if (!system) return
            const before = [...system]
            const output = { system: before }
            try {
              await handler(
                { sessionID: input?.sessionID, agent: input?.agent, model: input?.model },
                output,
              )
            } catch {
              return
            }
            // The v1 hook replaces output.system wholesale; splice the
            // result back into the context's own (mutable) array so the
            // host sees it, preserving unchanged blocks by identity.
            const after = Array.isArray(output.system) ? output.system : before
            const unchanged =
              after.length === before.length && after.every((block, index) => block === before[index])
            if (unchanged) return
            system.splice(
              0,
              system.length,
              ...after.map((block) => (typeof block === "string" ? { type: "text", text: block } : block)),
            )
          }),
        ),
      )
    }

    // --- config hook → agent registration ---
    if (typeof hooks?.config === "function" && typeof ctx?.agent?.transform === "function") {
      const configHook = hooks.config
      const syntheticConfig = { agent: {} }
      try {
        // Running the real hook (not a reimplementation) also flips the
        // plugin's internal verifierRegistrationReady flag.
        await configHook(syntheticConfig)
      } catch {}
      const agentDefs = syntheticConfig.agent
      if (agentDefs && typeof agentDefs === "object" && Object.keys(agentDefs).length > 0) {
        for (const [name, definition] of Object.entries(agentDefs)) {
          if (definition?.mode === "subagent") verifierDefinitions.set(name, definition)
        }
        pending.push(
          registerQuietly(() =>
            ctx.agent.transform((draft) => {
              for (const [name, definition] of Object.entries(agentDefs)) {
                const registered = registerAgentDefinition(draft, name, definition)
                if (definition?.mode !== "subagent") continue
                if (registered) foreignVerifiers.delete(name)
                else foreignVerifiers.add(name)
              }
            }),
          ),
        )
      }
    }

    // --- /goal in the command list. The prompt hook above does the work. ---
    const commandDescription = "Set, inspect or control the session goal"
    const registerCommand =
      bridgeEnabled &&
      commandHook &&
      typeof ctx?.command?.transform === "function" &&
      typeof ctx?.session?.prompt === "function"
        ? () =>
            registerQuietly(() =>
              ctx.command.transform((editor) => {
                editor.add({
                  name: effectiveCommandName,
                  description: commandDescription,
                  execute: async ({ sessionID, prompt, delivery }) => {
                    await ctx.session.prompt({
                      ...prompt,
                      sessionID,
                      text: `/${effectiveCommandName} ${prompt?.text ?? ""}`.trim(),
                      ...(delivery ? { delivery } : {}),
                    })
                  },
                })
              }),
            )
        : null
    if (registerCommand) pending.push(registerCommand())
    // v1 needs a `command.goal` entry in the config. 2.x loads the config's
    // commands after the plugins, and that entry sends its arguments as plain
    // text, so nothing would mark them as a goal. Once the host reports its
    // plugins loaded, take the name back; the last registration wins.
    const reclaimCommand = async () => {
      if (!registerCommand || typeof ctx.command.list !== "function") return
      try {
        const listed = await ctx.command.list()
        const commands = Array.isArray(listed) ? listed : (listed?.data ?? [])
        const current = commands.find((command) => command?.name === effectiveCommandName)
        if (current?.description !== commandDescription) await registerCommand()
      } catch {}
    }

    // A v2 server runs one plugin instance per directory but sends every
    // instance the events of all of them. Run events carry no location, so
    // remember each session's directory.
    const ownsSession = async (event) => {
      const sessionID = event?.data?.sessionID
      if (typeof sessionID !== "string") {
        const located = event?.location?.directory
        return typeof located !== "string" || located === directory
      }
      const located = event.data.location?.directory ?? event.location?.directory
      if (typeof located === "string") sessionDirectories.set(sessionID, located)
      if (!sessionDirectories.has(sessionID) && typeof ctx?.session?.get === "function") {
        try {
          const found = (await ctx.session.get({ sessionID }))?.location?.directory
          if (typeof found === "string") sessionDirectories.set(sessionID, found)
        } catch {
          return false
        }
      }
      const owner = sessionDirectories.get(sessionID)
      if (event.type === "session.deleted") {
        sessionDirectories.delete(sessionID)
        compactedMessages.delete(sessionID)
      }
      return owner === undefined || owner === directory
    }

    // --- event stream (fire-and-forget, aborted on dispose) ---
    let eventsAbort
    if (typeof hooks?.event === "function" && typeof ctx?.event?.subscribe === "function") {
      eventsAbort = new AbortController()
      const deliverNow = async (event) => {
        try {
          await hooks.event({ directory, event })
        } catch {}
      }
      // The handler ignores an idle that arrives while its previous idle pass
      // for that session is still finishing, and nothing would repeat it. A
      // fast turn can end inside that window, so idles wait for each other.
      const idlePasses = new Map()
      const deliver = (event) => {
        if (event.type !== "session.idle") return deliverNow(event)
        const { sessionID } = event.properties
        const pass = (idlePasses.get(sessionID) ?? Promise.resolve()).then(() => deliverNow(event))
        idlePasses.set(sessionID, pass)
        return pass.finally(() => {
          if (idlePasses.get(sessionID) === pass) idlePasses.delete(sessionID)
        })
      }
      const signal = eventsAbort.signal
      ;(async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal })) {
            if (!(await ownsSession(event))) continue
            if (event?.type === "plugin.updated") void reclaimCommand()
            const events = translator.translate(event)
            // Like the v1 host, do not wait for the handler: an idle pass can
            // sit in a cooldown that a later event has to cancel.
            void (async () => {
              for (const translated of events) await deliver(translated)
            })()
          }
        } catch {}
      })()
    }

    await Promise.all(pending)

    let disposed = false
    // v2 treats a truthy setup return as the dispose finalizer.
    return async () => {
      if (disposed) return
      disposed = true
      try {
        eventsAbort?.abort()
      } catch {}
      try {
        await hooks?.dispose?.()
      } catch {}
    }
  }
}

export const v2AdapterInternals = Object.freeze({
  isV2SetupContext,
  isV1PluginInput,
  readServiceEndpointOnce,
  serviceFilePaths,
  sessionIDFrom,
  bodyFrom,
  translatePromptBody,
  toolInputSchema,
  toolResultToV2,
  promptHookText,
  registerAgentDefinition,
})
