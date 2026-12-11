# pi-subagent

Persistent foreground and background subagents for pi.

This package is independent from task-list extensions. It does not import Todo code or interpret Todo fields. Integrations can pass opaque string metadata and observe the versioned lifecycle event protocol.

## Install

```bash
pi install npm:@handy_wote/pi-subagent
```

The extension registers `agent_start`, `agent_note`, `agent_stop`, and `agent_resume`, plus the `/agents` command and `--subagent-concurrency` flag. In TUI mode `/agents` opens an interactive management view (list, live status detail, stop with `x`, resume with `r`); non-TUI modes keep the select-menu flow. Concurrency defaults to 4 and is capped at 8. Failed agents are never retried automatically.

## Agent Definitions

The built-in `worker` and `explore` agents are available without configuration. `worker` handles implementation and investigation with the parent's available tools except orchestration (`agent_start`, `agent_stop`, `agent_resume`); `agent_note` stays available so workers can coordinate. `explore` is limited to available read-only tools and is not used for claimed Todo work. User agents live in `~/.pi/agent/agents/*.md`. Project agents live in the nearest `.pi/agents/*.md` directory.

```markdown
---
name: reviewer
description: Review a focused change
tools: read, grep
isolation: worktree
displayName: Reviewer
color: blue
---
Review the delegated change and report concrete findings.
```

`name` and `description` are required. `tools`, `model`, `isolation`, `displayName`, and `color` are optional. Isolation is `none` by default or `worktree`.

Definitions are resolved with `built-in < user < project` precedence. Project definitions require a trusted project; trusted projects skip the per-call confirmation prompt. Discovery reads only frontmatter; the prompt body is read after the trust check and its metadata is revalidated before launch. Built-in agents never require project approval.

## Operation

Foreground starts block until all requested agents finish. Background starts return stable IDs immediately; the result is never inlined. When a background agent reaches a terminal state the extension appends one completion note (a pointer to the agent ID, status, and the child session file) to the session's shared file. A batch may contain up to eight items and runs under the same concurrency limit. Tool guidance directs the model to use one background batch when two or more independent tasks have clear ownership boundaries.

`agent_note` writes one note line to the shared file: `to` is a known agent ID, the parent session ID, or `all`. Delivery is live-only: a running agent receives the note as an injected custom message during its current turn, and the sender never checks recipient status. A note to a queued or terminal agent is not replayed at startup (replay once raced the launch prompt and broke resume); instead the parent session is told as a dead-letter advisory and decides whether to resume that agent with the note folded into the resume prompt. Unknown recipients are rejected. Notes are pointers or instructions, never results: after a completion note the parent decides whether to read the child session file at all.

`agent_stop` preserves partial output. `agent_resume` reuses the stable agent ID and child session; it fails instead of silently starting fresh when the durable child session is missing or invalid. Resuming a project agent repeats the current trust check. Resume is session-scoped: follow-up work belongs to the current session, and the underlying state is removed when the session ends.

## State Lifecycle

State lives under the pi agent directory in `subagents/` and is scoped to the parent session. Per session there is exactly one shared file, `shared/<parentSessionId>.jsonl`: append-only JSONL with four line types — `help` (a first-line guide for any agent that opens the file), `session` (parent session id and transcript file plus the owning pi process identity), `agent` (one line per state change; an agent's current state is its latest line), and `note` (`{seq, to, from, text, timestamp}`). There is no lock: writers only append, and the help+session preamble appears lazily with the first agent line, so sessions that never start an agent leave no file behind. Child session files live in the parent's own session directory (real pi naming `<timestamp>_<sessionId>.jsonl`); they are the only execution record: the `/agents` detail view and the agent panel parse them directly, and any agent can read or grep them. Prompts and temporary worktrees complete the state. On `session_shutdown` children are terminated, then the shared file, prompts, and worktree branches are removed; child session files stay in pi's session store.

If the parent crashes, the next `initialize()` reads the leftover shared file, terminates any orphan children (queued children are located by their random `--session-id <agentId>` argument; running children by PID plus process start token, with `/proc` and a `ps` fallback on Unix and PowerShell on Windows), and then clears the leftover state instead of resuming it. Recovery stops with an explicit error when a live process cannot be identified safely.

On startup the manager also sweeps residue from other (foreign) sessions: a foreign shared file past a 7-day staleness window whose recorded parent process is dead is fully reclaimed (orphaned queued/running children terminated, prompts and clean worktrees removed; dirty worktrees retained with a notice), and a foreign session whose recorded parent process is still alive is never swept no matter how idle it is. Legacy `registries/`, `notes/`, `sessions/`, and `transcripts/` directories from earlier versions are reclaimed by the same staleness window.

## Worker Pool

`/swarm` configures the worker model pool (an ordered snapshot persisted to `worker-models.json`). Toggle models with space, reorder with Alt+Up/Alt+Down (order is priority), then activate the trailing `[ Save pool ]` row to save and close; Escape cancels. Saving an empty selection clears the pool, after which subagents use the main-session model. Worker model assignment: agent definition `model` > pool order > main-session model. The pool is shared configuration, not session state: it survives session shutdown and is picked up by future sessions. Each session that has a pool receives the coordinator behavior guidance exactly once — at session start when the pool already exists, otherwise at first save.

Worktree isolation uses the branch `pi-subagent/<agentId>`. The worktree directory is created by the agent, but its contents belong to the user and git: a worktree with uncommitted changes is never force-removed. At teardown and in the startup sweep it is retained with a stderr notice pointing at its path (uncommitted changes are yours to keep or discard), and its branch stays alive because the worktree still holds it checked out — so committed-but-unmerged work remains recoverable too. Clean worktrees are removed together with the rest of the session state on shutdown.

## Lifecycle Protocol

Lifecycle events are emitted on `pi:agent:lifecycle`:

```ts
interface AgentLifecycleEvent {
	version: 2;
	eventId: string;
	runId: string;
	agentId: string;
	parentSessionId: string;
	status: "queued" | "running" | "completed" | "failed" | "stopped" | "interrupted";
	timestamp: string;
	metadata: Record<string, string>;
}
```

The stable agent ID identifies the durable child session within the current session. A new run ID is generated for every start or resume and shared by that invocation's queued, running, and terminal events. Consumers may emit `{ version: 2, parentSessionId }` on `pi:agent:status-request` to request replay of active status. Replays retain the persisted event and run IDs. Metadata is transported unchanged and has no package-defined meaning.

Legacy state from registry-based versions is not migrated. Leftover `registries/` files are reclaimed by the startup staleness sweep; those old agents cannot be listed or resumed.
