// Pure translations from opencode 2.x shapes to the v1 shapes the plugin body
// reads. Shapes marked "seen" were recorded on opencode 2.2.5; the rest come
// from the published v2 typings.

// Wire identifier shared with the v1 body (part-level continuation nonces).
export const PLUGIN_METADATA_KEY = "opencode-goal-plugin"

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const text = (value) => (typeof value === "string" ? value : "")

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * One v1 text part for a v2 user message. v2 keeps metadata on the message, v1
 * on the part, and a plugin-marked v1 part is always `synthetic`.
 */
export function v1UserTextPart({ sessionID, messageID, text: body, metadata, synthetic = false }) {
  const marked = isObject(metadata) && isObject(metadata[PLUGIN_METADATA_KEY])
  return {
    id: `${messageID}:text`,
    sessionID,
    messageID,
    type: "text",
    text: text(body),
    ...(marked || synthetic ? { synthetic: true } : {}),
    ...(isObject(metadata) ? { metadata } : {}),
  }
}

function v1Error(error) {
  if (!error) return undefined
  if (!isObject(error)) return { name: "UnknownError", message: String(error) }
  const name = text(error.name) || text(error.type) || "UnknownError"
  return { ...error, name, message: text(error.message), data: { message: text(error.message) } }
}

function v1AssistantParts(message, sessionID) {
  const parts = []
  for (const [index, content] of (Array.isArray(message.content) ? message.content : []).entries()) {
    if (!isObject(content)) continue
    const base = { id: `${message.id}:${index}`, sessionID, messageID: message.id }
    if (content.type === "tool") {
      const state = isObject(content.state) ? content.state : {}
      const output = toolContentText(state.content)
      parts.push({
        ...base,
        type: "tool",
        callID: content.id,
        tool: content.name,
        state: {
          ...state,
          ...(output ? { output } : {}),
          ...(isObject(state.error) ? { error: text(state.error.message) } : {}),
        },
      })
    } else {
      parts.push({ ...content, ...base })
    }
  }
  return parts
}

/** Text of a v2 tool result, whose content is a string or a list of parts. */
export function toolContentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((part) => text(part?.text)).filter(Boolean).join("\n")
}

/**
 * v2 messages (oldest first) to v1 `{info, parts}` envelopes (oldest first).
 * v2 assistants carry no parent link, so it is the user message before them.
 */
export function v1Messages(messages, sessionID) {
  const out = []
  let parentID
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message) || typeof message.id !== "string") continue
    // Already v1-shaped.
    if (isObject(message.info)) {
      if (message.info.role === "user") parentID = message.info.id
      out.push(message)
      continue
    }
    const base = { id: message.id, sessionID, time: message.time }
    if (message.type === "user" || message.type === "synthetic") {
      parentID = message.id
      out.push({
        info: { ...base, role: "user" },
        parts: [
          v1UserTextPart({
            sessionID,
            messageID: message.id,
            text: message.text,
            metadata: message.metadata,
            synthetic: message.type === "synthetic",
          }),
        ],
      })
    } else if (message.type === "compaction") {
      out.push({
        info: { ...base, role: "user" },
        parts: [
          {
            id: `${message.id}:compaction`,
            sessionID,
            messageID: message.id,
            type: "compaction",
            // `auto: false` means "a request the host may still re-run" to the
            // v1 body, which then deletes it. A v2 entry is only a record.
            auto: true,
          },
        ],
      })
    } else if (message.type === "assistant") {
      const error = v1Error(message.error)
      out.push({
        info: {
          ...base,
          role: "assistant",
          ...(parentID ? { parentID } : {}),
          agent: message.agent,
          modelID: message.model?.id,
          providerID: message.model?.providerID,
          ...(message.model?.variant ? { variant: message.model.variant } : {}),
          finish: message.finish,
          cost: message.cost,
          tokens: message.tokens,
          ...(error ? { error } : {}),
        },
        parts: v1AssistantParts(message, sessionID),
      })
    }
    // idle, system, skill, shell and the *-switched entries have no v1 message.
  }
  return out
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/**
 * Stateful v2 -> v1 event translator for one plugin instance.
 *
 * A v2 run ends with `session.execution.succeeded|failed|interrupted` (seen:
 * succeeded) and its payload sits under `data`; v1 ends with `session.idle` and
 * reads `properties`. `translate(event)` returns the v1 events to deliver, in
 * order.
 */
export function createEventTranslator() {
  // sessionID -> { parentID, idleFrom, steps: Map<assistantMessageID, info> }
  const sessions = new Map()
  const statuses = {}

  const sessionState = (sessionID) => {
    let state = sessions.get(sessionID)
    if (!state) sessions.set(sessionID, (state = { steps: new Map() }))
    return state
  }

  const translate = (event) => {
    if (!isObject(event) || typeof event.type !== "string") return []
    const properties = {}
    if (isObject(event.data)) {
      Object.assign(properties, event.data)
    } else {
      for (const [key, value] of Object.entries(event)) {
        if (key !== "type" && key !== "id") properties[key] = value
      }
    }
    const sessionID = text(properties.sessionID) || text(properties.info?.sessionID)
    const v1 = (type, props = properties, suffix = "") => ({
      ...(typeof event.id === "string" ? { id: `${event.id}${suffix}` } : {}),
      type,
      properties: props,
    })
    if (!sessionID) return [v1(event.type)]

    if (event.type === "message.updated" && isObject(properties.info)) {
      return [v1(event.type, { messageID: properties.info.id, ...properties, sessionID })]
    }
    if (event.type === "session.deleted") {
      sessions.delete(sessionID)
      delete statuses[sessionID]
      return [v1(event.type)]
    }

    const state = sessionState(sessionID)
    const busy = () => {
      state.idleFrom = undefined
      statuses[sessionID] = { type: "busy" }
    }
    // A host may publish both the run's end and session.idle. Only the first
    // of such a pair ends the turn.
    const idle = (source) => {
      const duplicate = state.idleFrom !== undefined && state.idleFrom !== source
      state.idleFrom = source
      statuses[sessionID] = { type: "idle" }
      state.steps.clear()
      return duplicate ? [] : [v1("session.idle", { sessionID })]
    }
    const failed = (error) => [v1("session.error", { sessionID, error }, ":error"), ...idle("execution")]

    switch (event.type) {
      case "session.created":
      case "session.agent.selected":
      case "session.model.selected":
        return [
          v1("session.updated", {
            sessionID,
            info: {
              id: sessionID,
              ...(properties.parentID ? { parentID: properties.parentID } : {}),
              ...(properties.agent ? { agent: properties.agent } : {}),
              ...(properties.model ? { model: properties.model } : {}),
            },
          }),
        ]
      case "session.inbox.delivered":
        state.parentID = text(properties.inboxID) || state.parentID
        return []
      case "session.execution.started":
        busy()
        return [v1("session.status", { sessionID, status: { type: "busy" } })]
      case "session.step.started":
        busy()
        state.steps.set(properties.assistantMessageID, {
          agent: properties.agent,
          modelID: properties.model?.id,
          providerID: properties.model?.providerID,
          time: { created: properties.started ?? event.created },
        })
        return []
      case "session.step.ended":
      case "session.step.failed": {
        const messageID = text(properties.assistantMessageID)
        if (!messageID) return []
        const step = state.steps.get(messageID)
        // The error itself is reported once, by the execution event.
        return [
          v1("message.updated", {
            sessionID,
            messageID,
            info: {
              ...step,
              id: messageID,
              sessionID,
              role: "assistant",
              ...(state.parentID ? { parentID: state.parentID } : {}),
              finish: properties.finish ?? (event.type === "session.step.failed" ? "error" : undefined),
              cost: properties.cost,
              tokens: properties.tokens,
              time: { ...step?.time, completed: event.created },
            },
          }),
        ]
      }
      case "session.execution.succeeded":
        return idle("execution")
      case "session.execution.failed":
        return failed(v1Error(properties.error) ?? { name: "UnknownError", message: "" })
      case "session.execution.interrupted": {
        const reason = text(properties.reason)
        // Another run already took over, or the host is going away: not idle.
        if (reason === "superseded" || reason === "shutdown") return []
        return failed(
          reason === "inactivity"
            ? { name: "InactivityError", message: "The run was stopped for inactivity." }
            : { name: "MessageAbortedError", message: "The run was interrupted." },
        )
      }
      case "session.compaction.ended":
        return [v1("session.compacted")]
      case "session.status":
        if (properties.status?.type === "idle") statuses[sessionID] = { type: "idle" }
        else busy()
        return [v1(event.type)]
      case "session.idle":
        return idle("idle")
      default:
        return [v1(event.type)]
    }
  }

  return { translate, statuses: () => ({ ...statuses }) }
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/**
 * Write a v1 agent definition onto a v2 agent record. v1's permission map and
 * disabled tools become an ordered rule list that replaces the host default
 * (which starts with "allow everything").
 */
export function applyV1AgentDefinition(agent, definition) {
  for (const key of ["description", "mode", "hidden"]) {
    if (definition[key] !== undefined) agent[key] = definition[key]
  }
  if (typeof definition.prompt === "string") agent.system = definition.prompt
  const rules = []
  for (const [action, effect] of Object.entries(definition.permission ?? {})) {
    if (typeof effect === "string") rules.push({ action, resource: "*", effect })
  }
  for (const [action, enabled] of Object.entries(definition.tools ?? {})) {
    if (enabled === false) rules.push({ action, resource: "*", effect: "deny" })
  }
  if (rules.length > 0) agent.permissions = rules
}

/**
 * Whether a v2 agent can do no more than its v1 definition allows. The last
 * matching rule wins, so after the final "deny everything" only the
 * definition's own allowed actions may be opened again.
 */
export function isLimitedToDefinition(agent, definition) {
  const rules = Array.isArray(agent?.permissions) ? agent.permissions : []
  const base = rules.findLastIndex((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny")
  if (base < 0) return false
  return rules.slice(base + 1).every((rule) => rule.effect === "deny" || definition.permission?.[rule.action] === "allow")
}
