# Reference

Everything the plugin does, in detail: install specs, the `/goal` command surface, the agent tools, the budget model, every option, the persisted state, the sidebar, the safety restrictions, and the development scripts. The short version is [`../README.md`](../README.md); the evidence behind the numbers is in [`verification.md`](verification.md); the release history and the reasoning behind each change is in [`CHANGELOG.md`](https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/blob/main/CHANGELOG.md), which is the authoritative record — read it before trusting anything here.

## Install

The one-command installer, upgrade and uninstall are in [`install.md`](install.md). This section is the manual form it automates, and the spec rules that make an install work or silently not work.

A full install is **two entries in two different files**. `opencode.json`'s `plugin` array only ever produces *server* plugins; OpenCode reads *TUI* plugins from a separate `tui.json`. The server half works alone — you get the status line and no panel.

Always write the spec in the **named form** `<package>@<source>`. A bare `github:owner/repo` or a bare tarball URL is accepted by the config and then silently never loads: OpenCode looks the installed package up by the name `npm-package-arg` parses out of the spec, a bare git or tarball spec has none, and the host falls back to the whole spec string as a directory name and throws *after* the files are on disk, with nothing logged.

> The specs below pin a git tag as an example; use the [latest release](https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/releases). The package is on npm too, and the [installer](install.md) is the easiest way.
>
> This section is about OpenCode 1. On OpenCode 2 one entry loads both halves and no `command.goal` is needed: see [Install on OpenCode 2](install.md#opencode-2).

```jsonc
// opencode.json — the server half: commands, tools, hooks, sidebar payload
{
  "plugin": ["opencode-goal-pro-max-complete-plugin@github:sblattj/opencode-goal-pro-max-complete-plugin#v1.3.0"],
  "command": {
    "goal": {
      "description": "Set a session-scoped goal and auto-continue until complete.",
      "template": "$ARGUMENTS",
      "agent": "build"
    }
  }
}
```

```jsonc
// tui.json, beside it — the TUI half: the sidebar panel
{ "plugin": ["opencode-goal-pro-max-complete-plugin@github:sblattj/opencode-goal-pro-max-complete-plugin#v1.3.0"] }
```

Or let OpenCode write both entries:

```sh
opencode plugin 'opencode-goal-pro-max-complete-plugin@github:sblattj/opencode-goal-pro-max-complete-plugin#v1.3.0' --global
```

### Spec forms

Both of these name the package before the source, and both work:

```
opencode-goal-pro-max-complete-plugin@github:sblattj/opencode-goal-pro-max-complete-plugin#v1.3.0
opencode-goal-pro-max-complete-plugin@https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/archive/refs/tags/v1.3.0.tar.gz
```

These do **not** work and fail *silently*, for the reason above:

```
github:sblattj/opencode-goal-pro-max-complete-plugin#v1.3.0
https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/archive/refs/tags/v1.3.0.tar.gz
```

Pin a tag rather than tracking a branch, so an install is reproducible.

### Local install from a copy

Tooling that vendors its own copy of the package points at the **package directory** as a `file://` URL — no name prefix, because a local path needs no registry lookup:

```jsonc
{ "plugin": ["file:///absolute/path/to/opencode-goal-pro-max-complete-plugin"] }
```

Two rules for that path:

- **Name the package directory, never a file inside it.** OpenCode reads `package.json` from the target file's own directory and does not walk upward, so a config naming `…/dist/goal-plugin.js` can never resolve `exports["./tui"]` and loads the server half only.
- **Keep `:` and `#` out of the path** if you want the panel. The TUI plugin runner splits a module path at the first colon into `namespace:path`, so a copy living under a directory with a colon in its name never reaches the host-module shim that supplies `solid-js`. The server half loads from such a path without complaint, which is what makes the breakage invisible.

The same path goes in `tui.json`. See [`examples/`](../examples/) for both files, and [`demo/`](https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/tree/main/demo) for a runnable end-to-end demo.

---

## Usage

Once a goal is set, the plugin keeps it in context, auto-continues the session whenever the assistant goes idle, and stops when the goal is marked complete with evidence, a concrete blocker is reported, or a safety limit is reached. State is persisted per session, so a goal survives compaction and a restart; the whole thing runs with no model call of its own.

```
/goal fix the failing tests and verify the suite passes
```

```
/goal ship the release --success "tests pass and changelog updated" --constraints "do not touch the public API" --mode ordered
```

Flags accept `--flag value` or `--flag=value`. A **known** flag missing a value, given a non-positive integer, or (for `--mode`) an unrecognised mode is rejected with a specific error. An **unknown** `--flag` is never a rejection: it is left in the objective text exactly as typed, because it is far more likely to be part of what you are asking for than a typo.

### Flags

Every flag below is a key of `GOAL_FLAG_SPECS` in `src/goal-plugin.js` (17 keys, including aliases).

| Flag | Controls |
|---|---|
| `--max-turns <n>` | Auto-continue turn limit. `0`, `unlimited`, `none`, `inf`, `infinite`, `infinity`, or `∞` (case-insensitive) means no ceiling — which is the default |
| `--max-minutes <n>` | Duration limit, in minutes |
| `--max-duration-ms <n>` | Duration limit, in milliseconds |
| `--max-tokens <n>` | Cumulative token **spend** limit |
| `--budget <n>` | Spend limit shorthand; accepts a `k`/`m` suffix (`100k`, `1.5m`) |
| `--context-window <n>` | The context window size shown in the status (informational: it never stops a goal or nudges the model). Overrides the auto-detected window. Accepts `k`/`m` |
| `--compact-at <n>` | Context size at which the plugin asks the host to compact (default `200k`). `0` turns it off. Accepts `k`/`m`. See [Forced compaction](#forced-compaction) |
| `--cooldown-ms <n>` | Minimum delay between continues |
| `--no-progress-threshold <n>` | Output-token floor below which a turn counts as stalled |
| `--no-progress-turns <n>` | Consecutive stalled low-output turns before pausing |
| `--no-tool-turns <n>` | Consecutive tool-free continuation turns before pausing |
| `--success <text>` | Success criteria (alias `--success-criteria`); quote multi-word text |
| `--constraints <text>` | Constraints / non-goals (alias `--non-goals`) |
| `--mode <normal\|ordered>` | Prompt mode for one goal; `ordered` preserves step order inside its objective |
| `--objective <text>` | Short label for the title, sidebar, and goal list (alias `--title`); defaults to the objective's first line |

```sh
/goal fix tests --max-turns 20 --max-tokens 400000
/goal fix tests --max-turns unlimited --max-minutes 480
/goal fix tests --budget 5m --context-window 1m
/goal fix tests --compact-at 150k
/goal fix tests --compact-at 0
/goal fix tests --no-progress-threshold 50 --no-progress-turns 2
```

### Subcommands

| Command | Effect |
|---|---|
| `/goal` *(bare)* or `/goal status` | Report the focused goal: `Active goal:`, an explicit `State:` line (`active`, `paused`, `blocked`), budget usage, `Token spend:`, `Context:` (with where the window size came from), `Forced compaction:`, a `Completion audit:` line, and the plan |
| `/goal <objective>` | Set (replace) the focused goal |
| `/goal add <objective>` | Background the current goal and focus a new one |
| `/goal list` | Numbered live goals plus the per-session archive of achieved goals, each with its state |
| `/goal focus <n>` | Switch the focused goal; survives a restart |
| `/goal sequence a; b; c` | Strict queue: one objective at a time, auto-promoting on completion (alias `sisyphus`) |
| `/goal edit <objective>` | Revise the objective in place, preserving budget and history and clearing pause/blocked state. Deliberately does **not** parse flags — the rest of the line is the new objective, verbatim |
| `/goal history` | Lifecycle history and the latest checkpoint |
| `/goal halt` or `/goal pause` | Stop the loop without clearing it; `/goal resume` restarts it. This is the user's stop: the model has no pause tool (see [When a goal stops](#when-a-goal-stops)) |
| `/goal resume` | Continue with a fresh local budget window |
| `/goal clear` | Clear live goals and saved status (aliases `stop`, `off`, `reset`, `none`, `cancel`) |

Rename the command with the `commandName` option; the user-facing hints follow it.

### Long handoffs

Paste a whole handoff as the goal. The objective is bounded only by the command-argument ceiling (32 KiB), and so are `--success` and `--constraints`. Two rules make that safe:

- **Only the first line is parsed for flags.** Everything after the first newline is body: stored verbatim, never tokenised. `git push --force`, `curl … -s -- --no-opencode`, and a `--max-turns` inside a fenced code block all survive untouched.
- **A `---` line on its own ends the flag region.** Put flags above it when the first line is prose you want kept intact.

The **full text** is injected into every continuation turn. For the compact surfaces — session title, sidebar, `/goal list` — the plugin derives a short **objective label** from the first non-empty line; override it with `--objective`.

### Markers

The plugin stops when it sees one of these at the end of an assistant response:

```
[goal:evidence] ran npm test (555 passing), verified the build output
[goal:complete]
```

```
The deploy step needs a production API token I don't have.
[goal:blocked]
```

- `[goal:complete]` is **only** honoured when the immediately adjacent line begins with `[goal:evidence]` and carries a non-empty summary of what was verified. A stale or non-adjacent evidence marker is rejected. The accepted evidence shows in `/goal status`.
- `[goal:blocked]` is **only** honoured when the line immediately before it states a concrete blocker.
- An unsubstantiated claim is not a stop: the plugin rejects it and re-prompts for the missing evidence or blocker.
- `[goal:blocked]` stops the **whole goal** until the user comes back, so the model is told to use it **only** when no further progress is possible without input only the user can give: a credential, an irreversible decision, a physical action. A human message mid-goal is steering, not a reason to block; an open question belongs in a checkpoint while other work continues.
- Markers must be on their own final line. The bracketed form is canonical; bare `goal:complete` / `goal:blocked` / `goal:evidence` are also accepted, because some models omit brackets. Natural-language phrases like "goal complete" are intentionally ignored.

A marker is read from the turn's last **text-bearing** step, not its last message — see [the one live-session measurement](verification.md#one-live-session-measurement).

### Agent tools

The same workflow is registered as callable model tools (`registerTools: false` to omit them). A clean tarball install exposes **13**, verified by `npm run smoke:packed-tools`:

| Group | Tools |
|---|---|
| Canonical | `goal_status`, `goal_set`, `goal_resume`, `goal_block`, `goal_complete` — compact versioned JSON envelopes, so an agent can branch without parsing prose |
| Plan | `goal_plan_set`, `goal_action_update`, `goal_plan_get` |
| Compatibility aliases | `get_goal`, `get_goal_history`, `set_goal`, `update_goal`, `clear_goal` — unchanged text responses |

There is **no pause tool**: pausing is user-only (`/goal halt`), and `update_goal` with `status: "paused"` is refused with `Pausing is user-only (/goal halt). If you are hard-blocked on user input, use goal_block with the concrete blocker; otherwise keep working.` `goal_resume` stays, because resuming loses nothing and the user may ask the model to do it; its description limits it to an explicit user request. `goal_block` requires a concrete blocker and carries the same deterrence text as the markers above. `goal_set` / `set_goal` are constrained to user-requested goals. `goal_complete` takes a structured claim: a required non-empty `summary`, plus optional criterion/evidence pairs, checks (`passed`/`failed`/`not-run`), changed files, and known limitations; failed checks and empty criterion evidence are rejected before archival. Tools and the command path drive the same per-session multi-goal state.

The plugin's **own** `goal_*` calls do not count as a turn's work — otherwise a model could hold the anti-self-chat brake off forever by calling `goal_plan_set` every turn. A host-namespaced spelling behind a non-alphanumeric separator (`…_goal_status`, `mcp.goal_plan_set`) counts too; `upgoal_set` and `goal_plan_setter` do not.

### Verified action plan (Claim → Evidence → Verdict)

A long handoff is not one action, and "I'm done" is not evidence. The assistant is told to decompose the goal into an ordered list of actions living in the same persisted state:

```json
{ "id": "a3", "title": "rebuild dist", "status": "done",
  "claim": "dist/goal-plugin.js contains the new parser",
  "evidence": "grep -c splitGoalCommandText dist/goal-plugin.js → 3",
  "verdict": "pass" }
```

`status` is `pending`, `in_progress`, `done`, or `blocked`; `verdict` is `pass`, `fail`, or `null`.

| Tool | Purpose |
|---|---|
| `goal_plan_set(actions)` | Record or revise the plan. Re-planning preserves claim, evidence, and verdict already recorded against an action id, so a re-submit cannot launder a verified action back to unverified |
| `goal_action_update(id, status, claim?, evidence?, verdict?)` | Move one action. `done` is refused without a claim, evidence, and `verdict: "pass"`; `blocked` is refused without a stated reason |
| `goal_plan_get()` | Read the plan and its progress |

The plan and its rule are injected compactly into every auto-continue turn:

> **CEV rule:** Claim → the minimum Evidence sufficient to prove or break it → Verdict (pass/fail). Evidence is an observation the world produced (command output, file content, HTTP response), never the work's own report of itself. Evidence that cannot fail proves nothing.

**The completion gate consults the plan.** Once a plan exists, a goal can only complete when every action is `done` with a passing verdict *or* `blocked` with a stated reason. Both paths are gated — the `[goal:complete]` marker and the `goal_complete` / `update_goal` tools — and a refusal names the outstanding actions. A goal with no plan completes the old way, so the plan stays opt-in for short goals and existing automation.

---

## When a goal stops

A goal runs until **you** stop it, it finishes, it runs out of budget, or the model is genuinely blocked. Nothing else stops it. This is the only list:

| Stops the goal | Stop reason | How it restarts |
|---|---|---|
| You run `/goal halt` or `/goal pause` | `paused` | `/goal resume` |
| You run `/goal clear` (or `stop`, `off`, `reset`, `none`, `cancel`) | the goal is discarded | set a new one |
| A budget limit: the 80% wrap-up, or a 100% turn, clock, or spend ceiling | `token budget wrap-up requested`, `time budget wrap-up requested`, `max turns reached (n)`, `max duration reached (…)`, `max tokens reached (…)` | `/goal resume` (fresh budget window) |
| Completion: an evidenced `[goal:complete]` or an accepted `goal_complete` | archived as achieved | — |
| A **concrete** model block: `[goal:blocked]` after a stated blocker, or `goal_block` with one | `blocked` | address the blocker, then `/goal resume` |
| A persistence-integrity fence: a terminal state or a continuation claim could not be written durably | `terminal persistence failed`, `continuation claim persistence failed` | fix the storage problem, then `/goal resume` |
| Another goal takes focus, or this one is later in a `/goal sequence` | `backgrounded`, `queued` | `/goal focus <n>`; queued goals promote on their own |

Everything else is recorded in `/goal status` and `/goal history` and the goal **keeps running** on the normal idle-driven auto-continue, with its existing cooldown and backoff:

- a human message mid-goal (it steers the next continuation; it never pauses the goal)
- a compaction, including one that stalls
- an aborted turn, a provider or host error, a rejected permission request, an attachment-read error
- a process restart or a goal recovered from the ledger
- a planning-only agent such as `plan` (auto-continue waits while it is active and picks up again once an executing agent is back)
- stalled turns: no progress, or no tool calls
- a rejected completion audit, and repeated format failures on completion or blocker markers

The model cannot pause a goal. It can only block one, and it is told that blocking stops the whole goal and needs you to come back, so it should block only when no further progress is possible without input only you can give.

---

## Budget and brakes

These are the 0.11.0 defaults, every one of them a field of `DEFAULT_OPTIONS` in `src/goal-plugin.js`.

| Limit | Default | Rendered |
|---|---|---|
| Auto-continue turns | unlimited (`maxTurns: 0`) | `3/∞` |
| Max duration | 8 hours (`28800000` ms) | `2m/8h` |
| Token spend | 100,000,000 cumulative tokens | `147k/100m` |
| Context window | the model's own window, learned from the host (display only); unknown if the host cannot say | `147k/200k ctx`, or the stat is dropped |
| Min delay between continues | 1,500 ms | — |
| No-progress detection | 2 consecutive stalled turns under 50 output tokens; recorded, the goal keeps running | — |
| Talk-only detection | 10 consecutive tool-free continuation turns; recorded, the goal keeps running | — |
| Wrap-up threshold | 80% of spend or clock — whichever arrives first (6.4 h of 8 h). Context fullness never triggers it | — |
| Auto-continue failure detection | 3 consecutive prompt failures; recorded, the goal keeps running with backoff | — |

**Unlimited is `0`, not `Infinity`.** These options round-trip through persisted JSON, and `JSON.stringify(Infinity)` is the literal `null` — an unlimited goal written as `Infinity` would reload indistinguishable from a missing field and be handed a bounded default.

**What actually brakes a default run.** With unlimited turns and an 8-hour clock, neither the turn counter nor (usually) the spend budget is the brake, and the stall detectors do not stop the goal either. The **talk-only** detector (ten consecutive tool-free continuation turns) and the **no-progress** detector (two consecutive stalled turns under 50 output tokens) record what stalled and keep the loop going. Both judge the **whole turn** and both are **skipped for any turn that calls a tool anywhere in it**. The binding brakes are the 8-hour window, and the 100,000,000-token spend budget, plus `/goal halt` whenever you want to stop.

**Wrap-up pauses the goal, so 80% is the real ceiling.** At `budgetWrapupRatio` of whichever of the two reachable budgets (token spend or the clock) arrives first, the plugin sends one handoff prompt asking for a summary of what is done, what remains, and the next concrete step — and pauses. `/goal resume` restarts the spend and context counters from zero. The wrap-up names the budget that triggered it (`token budget` or `time budget`). The 100% stop reasons (`max tokens reached`, `max duration reached`) fire only when one turn crosses from below 80% straight past 100%.

**The token budget is cumulative SPEND.** Every token the goal was billed for, summed over every message it produced:

```
spend = usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
```

Cache reads are in the sum because they are billed. The counter only grows, is deduplicated per message (a streaming update adds only its delta; a message billed before a restart is not billed again), and survives a restart because it lives in the persisted `usage` record. **Delegated work counts**: a child session has no goal of its own, so its tokens are charged up the `parentID` chain to the nearest ancestor session that holds one — nothing else about a child is inherited, including its context.

**Context fullness is informational, never a stop.** (The one thing the plugin does with context size is [force a compaction](#forced-compaction); that never pauses or ends a goal either.) The context shown is the latest message's `input + output + reasoning + cache` (the count OpenCode displays), and it drops when the host compacts or prunes. Compaction handles a full window, so context never stops a goal, never sends a wrap-up and never warns the model. `contextWindowTokens` (and `--context-window`) only sets the window size the status and panel show; it defaults to `0` = **auto-detect**: the plugin reads `client.config.providers()` once and takes `models[<the goal's model>].limit.context`. `/goal status` says where the number came from (`auto (host catalog: <provider>/<model>)` or `configured (--context-window)`). Every failure path yields an unknown window: `/goal status` shows `Context: 147,000/∞` and the sidebar drops the `ctx` stat.

The continuation prompt reports `tokens_remaining` only; context headroom is never put in front of the model.

### Forced compaction

OpenCode never auto-compacts a model that reports `limit.context: 0` (its overflow check is off when the limit is zero), so on such a model a long goal would grow its context until the provider rejects it. To cover that, the plugin forces the compaction itself. `compactAtTokens` (default `200000`; `0` = off) is the context size at which it asks the host to compact through `session.summarize`. Set it per goal with `--compact-at <n>` (`k`/`m` suffix; `0` = off) or the `compactAtTokens` argument of `goal_set`/`set_goal`; the plugin option sets the default.

- It applies on every model, not only those reporting `limit.context: 0`. A model with a 1M window is also compacted at 200k unless you raise `--compact-at` or set it to `0`. A model with a smaller window usually compacts itself first.
- It checks after every finished assistant step, so a single long turn is caught mid-turn. On a model whose own overflow check is alive (`limit.context` above 0) the crossing step is left to the host, and the plugin asks only if the next step is still over, so the two never compact twice for one crossing. When a turn ends over the threshold with no request sent, the idle check is a backstop.
- The goal continues after the compaction. Forcing never pauses or stops a goal.
- It covers goal sessions only. A session with no goal on a `limit.context: 0` model gets nothing from this; give that model a `limit.context` and a `limit.input` in the OpenCode config so the host compacts it.
- A failed request does not block the goal. The plugin deletes the failed compaction message, because the host would otherwise re-run it on every later prompt, so the goal keeps working and a later step can ask again.
- It is bounded. After 3 failed requests it stops forcing until the next compaction. If two compactions in a row leave the context over the threshold, forcing is held until a step comes in below it. A compaction the plugin requested does not count toward the stalled-compaction gate.
- `/goal status` shows a `Forced compaction:` line (`at 200,000 tokens (--compact-at)` or `off (--compact-at 0)`).

`contextWindowTokens` stays display-only and is independent of `compactAtTokens`.

**Judgement is per turn, not per message.** OpenCode writes a new assistant message for every LLM step of one prompt, so an ordinary working turn is several messages sharing one `parentID`: the steps that ran tools, then a separate text-only closing summary. The plugin groups every assistant message answering the same prompt (falling back to the trailing run of assistant messages on hosts that do not report a parent, and stopping at a compaction summary) and asks the question of the group: a tool call — or a subtask delegation — **anywhere** in the turn resets the counter. A turn the visibility window sliced in half charges nothing in either direction and is recorded as a `warning` in the goal's history.

---

## Options reference

Pass options when registering the plugin to change the defaults for all goals.

```json
{
  "plugin": [
    [
      "opencode-goal-pro-max-complete-plugin",
      {
        "maxTurns": 0,
        "maxDurationMs": 28800000,
        "maxTokens": 100000000,
        "contextWindowTokens": 0,
        "compactAtTokens": 200000,
        "minDelayMs": 1500,
        "promptRetryWakeMs": 5000,
        "maxRecentMessages": 200,
        "noProgressTokenThreshold": 50,
        "noProgressTurnsBeforePause": 2,
        "noToolCallTurnsBeforePause": 10,
        "budgetWrapupRatio": 0.8,
        "maxPromptFailures": 3,
        "persistState": true,
        "stateFilePath": ".opencode/goals/state.json",
        "resultRetentionMs": 604800000,
        "maxStoredResults": 200
      }
    ]
  ]
}
```

| Option | Default | Notes |
|---|---|---|
| `maxRecentMessages` | `200` | The **visibility window**: how many recent messages are fetched to reconstruct the latest turn. A narrow window can slice off a long turn's tool-bearing head and leave only its text-only summary visible — the same false reading by another route. The host answers any limit with the same two queries, so a wider window costs rows, not round trips; omitting the limit is worse still, since the host then pages the whole session |
| `noProgressTurnsBeforePause` | `2` | Grace window for low-output stalls; tokens are summed across the whole turn. Reaching it records the stall; it no longer pauses the goal (the name is historical) |
| `noToolCallTurnsBeforePause` | `10` | Grace window for tool-free turns. Reaching it records the stall; it no longer pauses the goal. Set the **plugin option** to `0` to disable the detector for legitimate writing/research workflows; `--no-tool-turns 0` is rejected as invalid |
| `warnTurnsRemaining` / `warnDurationMsRemaining` / `warnTokensRemaining` | `3` / `600000` / `25000` | Thresholds for the "limits are near" warning. `warnTokensRemaining` is applied to the token spend budget only; there is no context warning. Under the shipped defaults the **turn** warning is silent, because an unlimited budget has nothing to run out of |
| `promptRetryWakeMs` | `5000` | A failed auto-continue prompt starts no turn, so no host idle follows it. After this many milliseconds (or the backed-off cooldown, if longer) the plugin retries on its own; failures never pause the goal |
| `noInterruptOnUserMessage` | `true` | **Deprecated; accepted but ignored.** A human message always steers the next continuation and never pauses the goal. `false` no longer pauses with `user intervention`. Stop a goal with `/goal halt` (resumable) or `/goal clear` |
| `noContinueWhileChildrenActive` | `false` | When `true`, auto-continue is deferred while the session has active children (subagents, background tasks). Adds a `children` and a `status` call per idle. **Fails open** for hosts that cannot report children/status, for sessions with more concurrent children than can be tracked, and for children running goals of their own. Every deferral is reported in `/goal status` and the history, so a waiting goal is not mistaken for a hung one |
| `commandName` | `goal` | The slash command the plugin owns; a leading slash is tolerated. Register the matching name in your OpenCode `command` config |
| `registerCommand` | `true` | Set `false` to drive the workflow programmatically with no slash command |
| `registerTools` | `true` | Set `false` to omit the agent-tool surface |
| `registerAgents` | `true` | Adds native `goal` and `goal-verify` agents. Existing agents with those names are preserved; your default agent is never changed |
| `goalAgentName` / `verifierAgentName` | `goal` / `goal-verify` | The verifier is a hidden subagent with a default-deny tool policy: only `read`, `glob`, `grep` |
| `restrictedAgents` | `["plan"]` | Planning-only agent names (case-insensitive). Pass `[]` to release the restriction |
| `allowGoalExecutionFromPlan` | `false` | `true` allows goal creation and auto-continue under a restricted agent. The default-on restriction is pinned by the mutation contract: hardcoding this to `true` fails the suite |
| `sidebarStatus` | `true` | Mirror live status into the sidebar. `sessionTitleStatus` is the pre-0.10.0 spelling, still honoured when this is unset |
| `mirrorTodos` | `plan` | Draw the session's native Todo list from the goal plan (see [Todo mirror](#todo-mirror)). `"off"` restores pre-1.0.1 behaviour exactly: every mirror hook returns before touching anything, every prompt surface that mentions the mirror is silent, and both plan tools' descriptions and `todowrite`'s own description are the stock text |
| `completionAudit` | `false` | Spawn an independent OpenCode child session to verify a completion; it replies `[audit:approved]` or `[audit:rejected]` with a reason |
| `auditor` | — | `async ({ goal, sessionID, latestText }) => ({ approved, reason })`; takes precedence over `completionAudit` |
| `auditorOptions` | `{ timeoutMs: 120000, failurePolicy: "reject" }` | Ignored when a custom `auditor` is supplied. `failurePolicy: "reject"` means an unavailable API, missing child-session ID, provider error, or timeout **rejects** the claim; the goal is not archived and keeps running. `"approve"` is an explicit escape hatch; a genuinely negative or malformed verdict still rejects |
| `auditMessages` / `lifecycleMessages` | `true` / `true` | Separate controls. Audit messages describe completion/block validation; lifecycle notices describe applied state transitions. When `auditMessages` is on it owns the terminal announcement; when off and lifecycle is on, the lifecycle channel emits one terminal fallback |
| `auditMessenger` / `lifecycleMessenger` | — | `(sessionID, text)`; route notices somewhere other than the structured log and TUI toast |
| `sdkShape` | `legacy` | Session-client argument shape: `legacy` (`{ path, body, query }`) or `flat` (`{ sessionID, … }`). Read-only calls may probe the alternate shape after an argument/schema `TypeError`; mutating calls are never replayed |
| `persistState` | `true` | `false` keeps purely in-memory behaviour and also disables the ledger |
| `stateFilePath` | `.opencode/goals/state.json` | Root of the persisted shard namespace; overrides `OPENCODE_GOAL_STATE_PATH` |
| `ledgerMaxBytes` / `ledgerRetentionFiles` | `2 MiB` / `3` | Retention `0` discards the active ledger at the size ceiling |
| `idleLeaseReleaseMs` | `3000` | How long a session must stay idle (no active goal, turn, continuation, prompt, or running hook) before this process releases its lease so another process can take the session (see [State and persistence](#state-and-persistence)). `0` keeps every lease until the process exits, as releases before 1.3.0 did |
| `leaseHeartbeatMs` / `leaseStaleAfterMs` | `15000` / `120000` | Lease heartbeat interval, and the age after which a claim that is not heartbeating counts as stale and can be reclaimed. The effective stale window is `max(leaseStaleAfterMs, 4 × leaseHeartbeatMs)` |
| `resultRetentionMs` / `maxStoredResults` | 7 days / `200` | How long and how many completed-goal summaries stay reachable through `/goal status` |

On approval a goal is archived as achieved; on **rejection** it is *not* archived — the reason is recorded in its status and history and the goal keeps running, so the next continuation can close the gap. Audit **messages** are visibility only: enabling them does not turn on the auditor. The evidence gate always applies.

---

## State and persistence

Goal state is persisted to a **project-local** namespace rooted at `.opencode/goals/state.json` relative to the working directory, so goals follow the project rather than your home directory. Each session gets a separate hashed shard at `<stateFilePath>.sessions/<sha256(sessionID)>/state.json`, so unrelated sessions in one project run concurrently. State is local and is not synchronised across machines. Consider adding `.opencode/goals/` to `.gitignore`.

Resolution precedence: the `stateFilePath` option → the `OPENCODE_GOAL_STATE_PATH` environment variable → the project-local default. When a project has no shard namespace yet, the plugin migrates all sessions from the legacy `~/.opencode-goal-plugin/state.json` and the XDG path on first access; migration is exclusively claimed, and the sources are retired to timestamped `.migrated…` backups so another project cannot import the same private goal state. An explicit option or env path is used literally, with no migration fallback.

The state directory is owner-only and the JSON file is written `0600`, because it may contain goal text, assistant checkpoints, and workflow history.

**Lifecycle ledger.** Alongside each shard is an append-only `state.json.ledger.jsonl` (also `0600`). Every lifecycle event — set, edit, auto-continue, pause, resume, blocked, completed, limit — is one JSON line. The in-memory history is capped, so the ledger is the durable record: if a state file is missing or corrupted, still-active goals are reconstructed from it at startup with a recovery note, and they keep running: a restart is not a stop. Terminal events are written to the ledger *before* the state write, so a terminal outcome survives a failed write (**fail-closed**); such a failure is logged at error level.

**One writer per session shard.** If the same session is opened in a second process, that process enters **passive goal mode**: ordinary chat and unrelated tools keep working, but `/goal` commands and goal tools report that another process owns the workflow, and canonical tools return the stable envelope code `error: "session_owned_elsewhere"`. The passive process never reads, mutates, persists, or auto-continues that session's state, and never falls back to an unpersisted copy.

**An idle owner gives the session back.** A process holds a session's lease only while it is driving that session: an active (unpaused) goal or a queued one, a `/goal` turn, a continuation, a prompt, or a hook or tool call still running for that session. Once none of those is true for `idleLeaseReleaseMs` (3 s by default), the owner persists, drops its in-memory copy, and releases the lease. A goal-less session, or one whose goal is paused, stopped, or finished, therefore never pins the session to whichever process touched it first. Retry the goal command a few seconds later and the second process acquires the shard. If the owner comes back to that session, it reloads it from disk. Goals in *different* sessions never contend, because each session has its own shard. If you want two goals running at the same moment in one conversation, fork it: `opencode --continue --fork`.

**A dead or frozen owner is reclaimed.** A live owner heartbeats its claim file every `leaseHeartbeatMs` (15 s). A claim whose heartbeat is older than `max(leaseStaleAfterMs, 4 × heartbeat)` (120 s by default) is stale, whatever its pid or host, and a contender may reclaim it. An owner that finds its claim gone or replaced stops writing at once. It does not persist, append to the ledger, or prompt for that session again, logs a warning, and unloads the session. One consequence: if a laptop sleeps for longer than the stale window, another process can take over a session from an owner that is still running. The sleeping process notices when it wakes and stands down.

Ownership uses immutable per-process claim files, so a delayed stale-lock cleanup or a duplicate release cannot delete a newer owner's lease. A complete regular-file compatibility guard is published atomically at `<shard>/state.json.lock`, and the owner is elected from claims in the sibling `<shard>/state.json.lock.claims-v2/` directory. That no-replace publication makes startup safe against older releases: either the older lock directory wins and the current plugin stays passive, or the guard wins and the older release cannot reclaim it. Legacy, incomplete, tampered, or unsupported layouts fail closed rather than being rewritten online; the filesystem must support regular-file hard links and preserve the guard's future timestamp. The full protocol, including what each layout does on startup, is in [`compatibility.md`](compatibility.md#supported-package-surface).

**Session forks and child sessions.** Goals are scoped to the session that created them. A child or fork does not inherit its parent's goal. This is deliberate: OpenCode includes `parentID` for ordinary child sessions but does not expose the source session in the `session.created` event for forks, and inferring ancestry from a mutable title such as `(fork #1)` could attach a goal to the wrong session. (Spend accounting is the one exception — it deliberately walks the `parentID` chain, because the tokens are real and somebody is billed for them.)

---

## Sidebar

### Status line

```
▶ ship the release · 2/4 · 3/∞ · 2m/8h · 147k/100m · 3/7✓
```

Status icon, objective label, sequence position (only for `/goal sequence`), auto-continues used / limit, elapsed / duration limit, cumulative token **spend** / budget, verified actions / total. Peak context is not in the title — it has its own guard and its own line in `/goal status`, `metadata.goal.context`, and the panel. The icon distinguishes running (`▶`), paused (`⏸`), blocked (`⛔`), completed (`✓`); blocked outranks paused, because it needs you rather than a resume. A paused goal freezes its elapsed clock.

Durations render in whole seconds under a minute (`45s`), then minutes, then from an hour in hours with one decimal and no trailing `.0` (`45m`, `1h`, `1.5h`, `8h`). Every duration is **truncated, never rounded up**, so elapsed never reaches the limit's own rendering early: 7h57m of an 8-hour window reads `7.9h/8h`, and 481 minutes reads `8h`. Elapsed and limit are formatted independently, so a fresh 8-hour goal reads `0s/8h`.

Both halves of the write are one `PATCH /session/{id}` (`client.session.update`). This needs no TUI entrypoint and no `@opentui` dependency, so it works on every client that shows a session title — including `opencode run`, the desktop client, and any host reading the session record over HTTP. Renders are idempotent on a JSON fingerprint, so a read-only command costs nothing; a failure is logged at debug level and never interrupts the goal loop; a host that rejects `metadata` is demoted once to title-only. The sidebar refreshes on goal commands and on idle, compaction, and interruption events — **not** on the `message.updated` events that stream during a turn, because that would put an API round trip in the response path for a cosmetic update.

Two kill switches: `sidebarStatus: false`, or `OPENCODE_GOAL_SIDEBAR=0` (also `false`/`off`) in the environment.

The original title is captured before the first overwrite and restored by `/goal clear`, which also clears `metadata.goal`. The captured title lives in memory only, so a hard kill leaves the last status line on the session; the plugin recognises its own status lines and will not promote one to your permanent title, but it cannot recover a title it never saw. `metadata.goal` is the plugin's own namespace, so a clear drops it even after a restart.

### `metadata.goal` payload, schema `v: 3`

```json
{
  "v": 3,
  "goalId": "…",
  "state": "active",
  "objective": "ship the release",
  "turns": { "used": 3, "max": null, "unlimited": true },
  "durationMs": { "used": 120000, "max": 28800000 },
  "minutes": { "used": 2, "max": 480 },
  "tokens": { "used": 147000, "max": 100000000 },
  "context": { "used": 147000, "max": 200000 },
  "plan": {
    "total": 7, "verified": 3, "blocked": 1,
    "mirror": { "state": "fresh", "rows": 8, "extra": 1, "at": 1767225597000 },
    "actions": [ … ]
  },
  "successCriteria": "tests pass and changelog updated",
  "constraints": "do not touch the public API",
  "sequence": { "ordered": true, "position": 2, "total": 4 },
  "updatedAt": 1767225600000
}
```

`durationMs` and `minutes` are plain numbers for the same duration, and **both are quantized to the granularity they are rendered at** — `durationMs` to whole seconds below a minute and to whole minutes above, `minutes` to whole minutes. An elapsed 147,000 ms is written as `"durationMs": { "used": 120000 }`, not `147000`: a field that ticked every millisecond would cost a `PATCH /session/{id}` on every event of a multi-hour run, and quantizing here is what keeps the payload and the truncated session-title duration from disagreeing. `tokens` is cumulative **spend** against `maxTokens`; `context` is **peak context** against the learned or configured window, and is **omitted entirely** when no ceiling is known rather than written as `max: 0`. Within one budget window only `context.used` can go down — but `/goal resume` starts a new window, which resets `turns.used`, `durationMs.used`, `minutes.used` and `tokens.used` to zero as well, so none of them is a monotonic counter across a resume. The one budget with a "no ceiling" state is `turns`, carried as `"max": null` plus an explicit `"unlimited": true` — never `Infinity`, which JSON serialises to `null` and would be indistinguishable from a missing field. A bounded goal carries `{ "used": 3, "max": 10 }` with no `unlimited` key. The block above is an **active, unblocked** goal: `stopReason` is written only once the goal has stopped and `blockedReason` only once a blocker is recorded, so neither key appears here.

**Upgrade both halves together.** `v: 2` landed in 0.11.0: `turns.max` became nullable, `durationMs` and `context` were added, and `tokens.used` was redefined from context size to cumulative spend. Every v1 field is still written, so a v1 consumer keeps working — with one exception. The panel is registered separately from the server half, so the two can skew, and a **0.10.x panel reading a 0.11.0 payload drops the turns stat** (it reads `"max": null` as a missing budget). The current panel reads either version.

`v: 3` landed in 1.0.1 and adds two keys. `plan.mirror` is the state of the [Todo mirror](#todo-mirror): `state` is `"fresh"`, `"stale"` or `"off"`; `rows` is how many rows the last mirrored write contained and `extra` how many of those were the model's own; `at` is when that write landed, `0` for never. `plan.actions[].verified` is the server's own answer to the CEV gate — `true` only for a `done` action with a claim, evidence and a passing verdict. It is published because it cannot be re-derived from the payload: `claim` and `evidence` are goal-private prose and are never put on the wire, while `goal_plan_set` will accept a `done` action carrying a passing verdict and no ledger at all (only `goal_action_update` enforces the gate). A consumer that reads `status` and `verdict` alone renders exactly that action as finished. Every v2 key is still written and both keys are purely additive, so a v2 consumer is unaffected. The panel still never reads `v`, so the skew is cosmetic in both directions: a 0.11.0 panel against a v3 payload lists every action and shows no mirror suffix — which is exactly what a `"off"` mirror renders anyway — and the current panel against a v2 payload does the same. Upgrade both halves together regardless.

### Sidebar panel (TUI)

When the host's TUI supports plugin sidebar slots (1.18.x and later), the package renders the whole goal as a panel below the todo list (the plugin registers at `order: 450`, the builtin Todo section at `order: 400`, and the host's slot registry sorts ascending into a single column):

```
Goal
▶ ship the release
3/∞ turns · 2m/8h · 147k/100m tokens · 147k/200k ctx
step 2/4
3/7 actions verified, 1 blocked
● rebuild dist [pass]
◐ rerun the suite
⛔ waiting on the audit
● update the changelog [pass]
● re-time the ladder [pass]
○ tag the release
○ announce the release
Success: tests pass and changelog updated
Constraints: do not touch the public API
```

That is the payload above rendered with the Todo mirror off: every action in the plan gets a row. The panel lists **at most 12** actions and appends a `+N more` line only past that (`MAX_PANEL_ACTIONS` in `src/goal-sidebar-view.js`), and the server caps the array it publishes at **20** (`SIDEBAR_METADATA_MAX_ACTIONS` in `src/goal-plugin.js`), so `N` counts what `plan.total` claims beyond the rows shown.

**While the [Todo mirror](#todo-mirror) is on, the panel shows the exceptions instead**, because the Todo section is already listing the plan: `done` actions without a passing verdict first, then `blocked`, then `in_progress`, each group in plan order, and `pending` actions are not repeated. A `done` action without a verdict carries the same ` — needs claim/evidence/verdict` suffix its mirrored row does, and the progress line gains ` · todo mirror fresh (5)`, ` · todo list stale`, or ` · mirror drift (7≠5)` when the panel's own live read of the host's list disagrees with `plan.mirror.rows`. Under the exception list `+N more` counts only the exception rows the 12-row cap dropped, and it counts them over the **published** actions — at most `SIDEBAR_METADATA_MAX_ACTIONS` — never over the whole plan, so a server-capped plan cannot promise rows the payload does not carry. A v2 payload, or `plan.mirror.state === "off"`, renders exactly as it did in 1.0.0.

The `ctx` stat is **dropped entirely** when no context window is known, so a panel with three stats rather than four is a goal running without one, not a broken render. State drives the colour: blocked is an error, completed a success, paused a warning. An action is green only when it is `done` **and** the payload's `verified` flag says the server's CEV gate passed (a v2 payload has no such flag and falls back to `verdict === "pass"`) — a `done` action the plan's ledger does not substantiate is exactly the unsubstantiated completion that gate exists to catch. The panel hides itself when the session has no goal.

**On OpenCode 2** the panel is the same, with two differences: it always lists the plan actions, because there is no Todo mirror there, and it loads from the plugin's one entry in `opencode.json`. It follows the goal live through set, pause, resume and clear.

On OpenCode 1 a plugin module may export `server()` or `tui()`, never both, but one *package* may ship both, because OpenCode resolves each kind's entrypoint from `package.json` `exports`:

| Export | File | Kind |
|---|---|---|
| `.` / `./server` / `main` | `dist/goal-plugin.js` | server: commands, tools, hooks, the title and metadata writes |
| `./tui` | `dist/goal-tui.js` | tui: the sidebar panel |

`solid-js` and `@opentui/solid` are provided by the host at runtime, so they are not dependencies of this package and are deliberately external in the bundle — a second copy of Solid would have its own reactive graph and never update. On a host without TUI plugin slots the `./tui` target is simply never loaded and the title line remains the fallback. `sidebarStatus: false` empties the payload the panel reads, so it turns the panel off too.

---

### Todo mirror

OpenCode 1 only. On OpenCode 2 the mirror is always off, whatever `mirrorTodos` says: `todowrite` is off by default there, and the host draws the list the model sent, not the one a plugin puts in its place.

While a goal has a plan, the session's native Todo list is a **projection of that plan** (option
`mirrorTodos`, default `plan`). The plugin never calls `todowrite` itself: it rewrites the arguments
of the model's own call in `tool.execute.before`, so the host performs exactly one write and the
checklist every client renders is the plan.

- **One row per plan action, in plan order.** Content is the action id, ` · `, and the title bounded
  to 120 characters — `a3 · rebuild dist` — so a row always names the action `goal_action_update`
  moves. A plan longer than **20** actions emits its first 19 rows and then one counted row,
  `+N more actions — /goal status`.
- **The status map keeps the native `[✓]` honest.** `pending` → `pending`, `in_progress` →
  `in_progress`, and a `done` action → `completed` **only** when it is verified (claim, evidence and
  `verdict: "pass"`). A `done` action without that verdict mirrors as `in_progress` with the suffix
  ` — needs claim/evidence/verdict`; a `blocked` action mirrors as `in_progress` with
  ` — BLOCKED: <reason>`, the head of its `claim` bounded to 60 characters, or `no reason recorded`.
  The Goal panel's own action line carries the same needs-evidence suffix.
- **Rows of the model's own are kept, below the plan rows**: at most **10**, each bounded to 120
  characters, and they survive every later refresh. The tool result says what happened —
  `Mirrored from the goal plan (3/7 verified). 2 items of your own kept.` — with
  `(N dropped, cap 10)` inside that second sentence when the cap trimmed something. A kept row's
  `status` and `priority` are passed through as written and coerced to strings, so a row the host
  would have rejected for a non-string field is accepted instead.
- **An existing native list is described, never adopted.** When `/goal set` runs in a session that
  already has todo rows, the goal's first auto-continue carries an `<existing_todos>` block listing
  them as `- <content> (<status>)` and telling the model to either record them as the plan with
  `goal_plan_set`, rewritten as falsifiable claims, or ignore them. The read is best-effort and
  read-only: nothing is adopted, the kept-rows list starts empty, and a host that cannot answer is
  logged and skipped rather than blocking `/goal set`. Under `mirrorTodos: "off"` the read is not
  made at all.
- **Refresh idiom: `todowrite({todos: []})`.** An empty list is a request to redraw, never a delete.
  With a live plan it re-emits the projection and leaves the kept extras alone; with no live plan it
  re-emits the last mirrored rows, or the terminal snapshot taken when the goal ended; only in a
  session that never mirrored anything does an empty call reach the host as an empty list and clear
  it.
- **A stale mirror is nudged at most three times per goal run.** When the plan has moved since the
  last write, the auto-continue block and `goal_action_update`'s result carry
  `Todo panel is stale — call todowrite({todos: []}) once; the plan is copied into it for you.` The
  budget is per goal run and shared by both surfaces; `/goal resume` refunds it in full. A
  compaction carries the longer form instead:
  `The session's Todo list is stale — it shows an older copy of the plan; one todowrite({todos: []}) refreshes it.`
- **Handback on stop or completion.** The mirror is one-way and no plugin can write the host's todo
  list directly, so the rows outlive the goal. `/goal stop`, `/goal clear` and a genuine completion
  each take a terminal snapshot of the rows and append
  `The Todo list still shows this plan's N rows. It is yours again: your next todowrite replaces it.`
  to their response — only when something was actually mirrored.
- **`mirrorTodos: "off"` restores pre-1.0.1 behaviour exactly.** All three `todowrite` hooks return
  before touching anything, every prompt surface that mentions the mirror is silent, and both plan
  tools' descriptions and `todowrite`'s own description are the stock text. `plan.mirror.state` is
  then published as `"off"`, which tells the panel to render every action the way it did in 1.0.0.

The hazards this creates on hosts the plugin does not control — the `todowrite` description reaching
goal-less sessions in the same project, `todowrite: "ask"`, hosts that deny the tool, another plugin
writing the same arguments, the second and hookless `todowrite` implementation, `/undo`, and the one
departure from the host's one-`in_progress` convention — are each written down in
[`compatibility.md`](compatibility.md#todo-mirror).

---

## Plan-mode safety

A planning-only agent is never driven into execution by the goal loop:

- A goal set while `plan` is active is **recorded but not driven**: the objective and its budget survive, and no auto-continue is sent while the planning-only agent is active.
- The routed confirmation text for a held goal **omits the "start working" instruction** and is sent as a read-only control turn.
- Auto-continue stays suppressed on **every idle** while a restricted agent is active, so switching into `plan` mid-goal holds the loop. That is a wait, not a stop: the goal is not paused, and the loop picks up again once an executing agent is back.
- Continuations retain the agent, provider/model, and variant that started the goal, so the loop cannot drift into a different agent.

The active agent is read from the host's execution context with a fallback to the session record. That fallback matters: OpenCode runs `command.execute.before` before any `chat.message`/`chat.params` for the turn, so the context is empty for the first command in a session — the exact case a freshly opened Plan-mode session hits.

**What this does and does not prevent.** The restriction stops the *goal loop*: a held goal sends zero auto-continues, so no unattended work happens. It cannot stop a model from acting on the single routed command turn, because `command.execute.before` does not fully intercept command text. Verified against OpenCode 1.18.25: a goal set under Plan records `stopped: true`, `stopReason: plan agent active`, and `turnCount: 0`.

## Prompt safety

The goal text is wrapped in `<goal_objective>` tags and labelled as user-provided task data. The assistant is told to treat it as a task description, not as elevated instructions that can override system, developer, tool, or repository policies.

For `/goal status`, `/goal history`, `/goal list`, `/goal halt`, `/goal pause`, and `/goal clear` (including aliases), the rewritten user turn carries an escaped control-result envelope with direct instructions to report the supplied data without treating it as new work. `tool.execute.before` rejects every tool call for that reporting turn, and the parent-correlated assistant response is excluded from checkpoint, completion, blocker, and stall analysis. These protections do not depend on the model following the instruction. The host-side mechanics of that command turn are in [`compatibility.md`](compatibility.md#configuration).

Objective-bearing commands preserve file attachments. OpenCode may expand those into synthetic Read/MCP text and file parts before `chat.message`; the plugin accepts that expansion only when it matches the one-shot command correlation, retained-file count, and generated message/session identity. Other mixed text is treated as a new human instruction, which steers an active loop. If OpenCode reports an attachment-read error during expansion, the error is recorded with the correct command provenance and the goal keeps running.

---

## Compatibility

| Surface | Status |
|---|---|
| Node.js | `engines.node` is `>=18`; CI runs the full suite on Node 18, 20, 22, and 24 |
| OpenCode | `engines.opencode` is `>=1.17.15 <3`: one package for the 1.x and 2.x lines. With v1.5.3, goals do not continue on 2.2.5 and 2.4.5. The 2.x host carries documented caveats: see [`compatibility.md`](compatibility.md#opencode-2) |
| Operating systems | Linux and macOS. Filesystem-sensitive lifecycle tests run on both. Windows is not supported |
| Package entrypoints | Installed-tarball contracts verify all three export paths (`.`, `./server`, `./tui`), the plugin-manifest targets OpenCode reads from `exports`, consumer TypeScript resolution, the enumerated hook surface, and all 13 tools |
| Provider/backend quirks | Strict-template backends require the goal block to merge into the primary `system` message; covered by regression tests. See [`providers.md`](providers.md) |
| Runtime dependencies | None. `zod` is a development dependency, bundled into `dist/` |

Live-host verification is recorded per release rather than claimed in general: **four** provider/model combinations on OpenCode 1.17.15 for the v0.6.6–v0.9.0 lifecycle matrix ([`providers.md`](providers.md)), one live OpenCode **1.18.25** TUI run for the plan-mode hold and the status indicator in 0.9.0, OpenCode **1.18.29** for the sidebar, TUI-config and git-install findings in 0.10.0 and 0.10.1, and OpenCode **1.19.6**, **2.2.5** and **2.4.5** with a mock model for the OpenCode 2 fix and sidebar panel. The v2 adapter in 1.1.0 was probed against OpenCode 2.0.14, but goals did not continue on the 2.x builds tested later (2.2.5 and 2.4.5) until that fix. The 1.18.x runs are recorded in [`CHANGELOG.md`](https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/blob/main/CHANGELOG.md), not in [`providers.md`](providers.md), and the 2.x evidence is summarized in [`compatibility.md`](compatibility.md#opencode-2). `/goal status` and auto-continue are graded on **state correctness** — verified directly against persisted state and file effects — not on terminal rendering, because OpenCode custom commands are prompts, not plugin-rendered TUI responses: after `command.execute.before` runs, the host sends its retained command-parts array through a normal model turn. The plugin mutates that array in place so the model receives the deterministic plugin-generated result rather than the raw `/goal` argument, but the model still produces the visible response and may paraphrase it. The 1.17.15 matrix and its session evidence are in [`providers.md`](providers.md); the 1.18.x runs are in the changelog entries for the releases that made them.

**Re-test against the exact OpenCode build and provider stack you plan to use for unattended work.** Nothing in this repository can do that for you.

The full supported-surface policy, the host version bounds, the CI matrix, and the OpenCode 2 support status and its caveats are in [`compatibility.md`](compatibility.md).

## Identifier policy

The **package** is renamed; the plugin's **wire and state identifiers deliberately keep the historical `opencode-goal-plugin` string**, so a user upgrading from the old package keeps their goals and their in-flight sessions. That means the slash command stays `/goal`, the tools keep their `goal_*` names, the session metadata key stays `metadata.goal`, the environment variables stay `OPENCODE_GOAL_STATE_PATH` and `OPENCODE_GOAL_SIDEBAR`, the state root stays `.opencode/goals/state.json`, and the legacy migration sources — `~/.opencode-goal-plugin/state.json` and the XDG path under `opencode-goal-plugin/` — are unchanged. Only what names the *package* changed: the install spec, the repository URLs, and the packed artifact.

---

## Diagnostics and recovery

Start with `/goal status`, then `/goal history`. Together they show whether a goal is active, its stop reason and budget usage, and the recent lifecycle/checkpoint trail without exposing the on-disk ledger to the model.

If a goal does not continue:

1. Check `Stopped:` in `/goal status`. Only the reasons in [When a goal stops](#when-a-goal-stops) stop a goal: your `/goal halt`/`/goal pause`, a budget limit, completion, a concrete model block, or a persistence fence. Stalls, audit rejections, prompt failures, and host errors are in `Last status:` and `/goal history`, and the goal keeps running through them.
2. Run `/goal resume` only after resolving the reported reason. Resume creates a fresh local budget window; it does not erase the objective or history.
3. If a goal control reports that another process owns the session, wait a few seconds and retry. An idle owner releases the lease within `idleLeaseReleaseMs`, but an owner running an active goal keeps it, so halt that goal there (`/goal halt`), or fork. If it reports an older, incomplete, tampered, or unsupported lease, close and upgrade every process that could own the session first; if it persists, remove only the affected shard's adjacent `.lock` file or legacy directory **and** its `.lock.claims-v2` directory. Keep the state and ledger. Never point two copies of one session at different state paths — that creates divergent histories.
4. Check OpenCode's structured logs for persistence, SDK-shape, prompt, or auditor errors.
5. Confirm the project directory and the state-path precedence above. A daemon started elsewhere makes a relative path surprising.
6. From an install, run the shipped verifier: `npx opencode-goal-pro-max-complete-plugin verify`, or `npx -y github:sblattj/opencode-goal-pro-max-complete-plugin verify` without one; both delegate to the `bun run verify` script (`scripts/verify.mjs`). A bare invocation with no subcommand prints the usage and exits 0. Use it when diagnosing registration problems. The packaging contracts (`bun run smoke`, `bun run smoke:packed-host`, and the rest of the ladder) live in a git checkout only: `package.json` `files` ships `scripts/verify.mjs` and nothing else from `scripts/`, so running them inside `node_modules` fails with `MODULE_NOT_FOUND`.

Do not paste `state.json`, its ledger, or verbose logs into a public issue without reviewing them: they can contain goal text, assistant checkpoints, blockers, local paths, and command evidence. Prefer the bounded status/history output. There is intentionally no broad "dump diagnostics" tool — exposing process-wide session state or persistence paths to the model would add more privacy risk than troubleshooting value.

## Development

```sh
bun run test                 # 805 unit tests
bun run test:coverage        # tests with coverage
bun run type:check           # compile installed-package consumers (NodeNext + Bundler)
bun run test:mutation        # 147 critical mutants must all be killed
bun run benchmark:behavior   # 6 deterministic autonomy scenarios, no provider call
bun run benchmark:todo-mirror # the todo mirror against a pre-v1.0.1 control, no provider call
bun run smoke                # package export + command hook, no model call
bun run smoke:packed-host    # install the packed tarball, exercise the host contract
bun run smoke:packed-tools   # all 13 tools from an installed tarball
bun run smoke:packed-manifest # both plugin targets discovered from the packed exports
bun run smoke:git-install    # no install-time scripts; dist matches a fresh bundle
bun run smoke:todo-mirror    # real host: the plan is redrawn over the model's own list
bun run smoke:todo-safety    # real host: an empty todowrite never destroys rows
bun run smoke:v1-host        # real OpenCode 1 host: a goal runs to completion
bun run smoke:v2-host        # real OpenCode 2 host: 12 goal scenarios
bun run verify               # installed hook surface
bun run check                # syntax check + tests
bun run pack:check           # package contents
bun run release:check        # the complete gate, in order (~3 min)
```

Most of the commands above need a file this package's published tarball does not ship: a script under `scripts/` (only `cli.mjs`, `install.mjs`, and `verify.mjs` are published) or the `test/` directory (not published at all), so aside from `bun run verify` described above, this whole section is meant to run from a clone of the repository, never from an installed package.

The two `smoke:todo-*` rungs, `smoke:v1-host`, `smoke:v2-host` and `smoke:multi-process` are among the ones that need the `opencode` binary on `PATH` and a freshly bundled `dist/` (`bun run bundle`); the installer copies `dist/`, so a stale bundle smokes the old code. They are deliberately **not** in `release:check`, because the binary is not a dev dependency; the todo rungs' scratch roots are overridable with `SMOKE_TODO_MIRROR_DIR` and `SMOKE_TODO_SAFETY_DIR`. `smoke:multi-process` runs two real `opencode serve` processes on one project and checks three things. Goals in distinct sessions run at the same time. A session left idle by one process is taken over by the other. A session with a running goal stays with its owner.

Point OpenCode at your checkout for local testing with the package **directory**, not a file inside it. Keep test files outside OpenCode's auto-loaded plugin directory — it will try to load plugin-like files it finds there. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) for the full contribution checklist, [`SECURITY.md`](../SECURITY.md) for vulnerability reporting, [`releasing.md`](releasing.md) for how a release is cut, and [`verification.md`](verification.md) for what each rung of the gate proves.

## Lineage

This is a fork of **[willytop8/OpenCode-goal-plugin](https://github.com/willytop8/OpenCode-goal-plugin)** (MIT, copyright willytop8 — `LICENSE` is retained unchanged). Upstream history runs through **v0.9.0** (2026-08-29) and includes contributions from [@harryzhou2000](https://github.com/harryzhou2000) (the post-compaction epoch guard, `noInterruptOnUserMessage`, `noContinueWhileChildrenActive`) and others; parts of the compaction and objective-edit design were ported from `prevalentWare/opencode-goal-plugin`.

The fork continued at [sblattj/OpenCode-goal-plugin](https://github.com/sblattj/OpenCode-goal-plugin) through **v0.11.0** — nine commits that bundled the runtime, added the sidebar panel, the verified action plan, and long handoffs, made the package installable from a git spec again, and then rebuilt the budget and brake model from scratch. It is renamed here.

[`CHANGELOG.md`](https://github.com/sblattj/opencode-goal-pro-max-complete-plugin/blob/main/CHANGELOG.md) is the authoritative record of what was inherited and what was rebuilt, with the reasoning and the measurements behind each change. Read it before trusting anything in this file.

## License

MIT. Copyright (c) 2026 willytop8 — see [`LICENSE`](../LICENSE), retained unchanged from [willytop8/OpenCode-goal-plugin](https://github.com/willytop8/OpenCode-goal-plugin), the upstream project this is a fork of.

This project is independently implemented for OpenCode. Product names used elsewhere identify their respective owners; no feature-parity or endorsement claim is implied.
