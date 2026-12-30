# pi-subagent

```bash
pi install npm:@handy_wote/pi-subagent
```

Persistent foreground and background subagents for pi.

## Architecture

```mermaid
flowchart LR
  U[User] --> M[Main session]
  M -->|agent_spawn / agent_stop / agent_concurrency| A[Subagent processes]
  A --> C[Child session files]
  M -->|agent_note| S[(shared/parentSessionId.jsonl)]
  A -->|agent_note| S
  S -->|references| C
  S -. watcher injects notes .-> M
  S -. watcher injects notes .-> A
```

- Tools: `agent_spawn`, `agent_note`, `agent_concurrency` (main session only), `agent_stop`
- Command: `/agents`
- Command: `/swarm`
- Flag: `--subagent-concurrency` (initial session limit, default `4`)
- Built-in agents: `worker`, `explore`
- Failed agents are not retried automatically

## Agents

```mermaid
flowchart TD
  B[Built-in: worker, explore] --> R[Resolved definitions]
  U[~/.pi/agent/agents/*.md] --> R
  P[nearest .pi/agents/*.md] -->|trusted project| R
  R --> X[Precedence: built-in, then user, then project]
```

```markdown
---
name: reviewer
description: Review a focused change
tools: read, grep
model: provider/model
isolation: worktree
displayName: Reviewer
color: blue
---
Review the delegated change and report concrete findings.
```

- `name` and `description` are required
- `tools`, `model`, `isolation`, `displayName`, and `color` are optional
- `isolation`: `none` (default) or `worktree`
- Discovery reads frontmatter only
- Project definitions require trust; the prompt body is read and metadata revalidated before launch
- `worker`: inherited tools except orchestration tools (`agent_spawn`, `agent_stop`, `agent_concurrency`); `agent_note` remains available
- `explore`: read-only tools only; not used for claimed Todo work

## Execution and Notes

```mermaid
sequenceDiagram
  participant U as User
  participant M as Main session
  participant E as Extension
  participant A as Subagent
  participant S as Shared file
  U->>M: request
  M->>E: agent_spawn(mode=background)
  E->>S: append queued/running record
  E-->>M: agent ID + shared file path
  E->>A: spawn child pi
  A->>A: execute task
  E->>S: append terminal note
  S-->>M: watcher injects note
  M->>M: read child session or send a note
```

- Foreground starts block until all requested agents finish
- Background starts return stable agent IDs immediately
- A batch contains up to eight items
- Completion is a note with a pointer, not an inlined result
- `agent_stop` preserves partial output and returns the agent pointer
- `agent_note` continues an agent through its stable ID and child session
- A note to a terminal agent wakes it in the background; if its durable child session is missing or invalid, the main session gets an advisory

```mermaid
flowchart TD
  N[agent_note] --> S[(shared JSONL)]
  S -->|to running agent| A[Inject into agent turn]
  S -->|to parent session| P[Inject into parent turn]
  S -->|to queued agent| Q[Merge into pending prompt]
  S -->|to terminal agent| W[Wake in background]
  S -->|undeliverable| D[Advisory to parent]
  S --> R[Any agent can read directly]
```

- `to`: an agent ID, the parent session ID, or `all`
- `all` reaches running agents and the parent; it does not wake terminal agents
- Notes are not replayed at agent startup
- Unknown recipients are rejected by the tool; direct file notes fall back to a parent advisory

## Shared State

```mermaid
flowchart LR
  R[~/.pi/agent/subagents/] --> S[shared/parentSessionId.jsonl]
  R --> P[prompts/]
  R --> W[worktrees/]
  R --> M[worker-models.json]
  S --> T[Child session files in pi session store]
```

```mermaid
flowchart LR
  H[help] --> F[shared JSONL]
  SE[session] --> F
  AG[agent] --> F
  NO[note] --> F
  CO[concurrency] --> F
```

- `help`: first-line guide
- `session`: parent session ID, transcript path, and process identity
- `agent`: one append-only state line; latest line wins
- `note`: `{seq, to, from, text, timestamp}`
- `concurrency`: `{value, from}`; latest value from the main session sets the session limit
- No lock; append-only; trailing incomplete lines are ignored
- Preamble is created lazily with the first agent or concurrency line
- Child session files live in the parent's pi session directory

## Cleanup and Recovery

```mermaid
flowchart TD
  E[Event] --> N[Normal session shutdown]
  E --> C[Crash, next initialize]
  E --> F[Startup sweep of foreign sessions]
  N --> N1[Terminate children]
  N --> N2[Remove prompts, worktrees, branches]
  N --> N3[Keep shared file, shared directory, child sessions]
  C --> C1[Terminate orphaned children]
  C --> C2[Clear own leftover shared state and runtime residue]
  F --> F1{Stale older than 7 days and recorded parent dead?}
  F1 -->|no| K[Keep]
  F1 -->|yes| F2{Main-session transcript exists?}
  F2 -->|yes| K
  F2 -->|no| X[Terminate orphans, clean residue, delete shared file]
  X --> X1[Keep shared directory and child sessions]
```

- The shared directory is never removed
- A surviving main-session transcript protects its shared file regardless of age or process state
- A live parent process protects its shared file regardless of idle time
- Dirty worktrees are retained with a stderr notice; their branches stay alive
- Worker pool configuration survives session shutdown
- Legacy `registries/`, `notes/`, `sessions/`, and `transcripts/` directories are reclaimed by the same staleness window

## Concurrency

```mermaid
flowchart LR
  M[Main session calls agent_concurrency or appends line] --> S[(shared JSONL)]
  S --> W[Parent watcher]
  W -->|from matches main session| L[Update session limit]
  L --> D[Drain queued agents when limit rises]
  W -->|from child session| X[Ignore]
```

- Positive integer; no fixed maximum
- `--subagent-concurrency` sets the initial value
- Persisted in the shared file; an existing value overrides the flag on initialize
- Only lines whose `from` equals the main session ID are applied
- The `agent_concurrency` tool is not registered in child sessions; lines from child sessions are ignored
- Lowering the limit never stops running agents
- Raising the limit immediately starts queued agents

## Worker Pool

```mermaid
flowchart LR
  A[Agent definition model] --> R[Resolved worker model]
  B[/swarm pool order/] --> R
  C[Main-session model] --> R
```

- Precedence: agent model, then pool order, then main-session model
- Pool entries are revalidated against available models at spawn
- `/swarm`: space toggles, Alt+Up/Alt+Down reorders, `[ Save pool ]` saves, Escape cancels
- Saving an empty pool clears it
- Coordinator guidance is injected once per session when a pool exists

## Lifecycle Protocol

```mermaid
sequenceDiagram
  participant E as Extension
  participant B as pi:agent:lifecycle
  participant C as Consumer
  E->>B: AgentLifecycleEvent version 2
  C->>B: pi:agent:status-request {version:2, parentSessionId}
  B->>E: request
  E->>B: replay active status with persisted eventId and runId
```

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

- Metadata is passed through unchanged
- A new `runId` is created for every start or resume
- Legacy registry state is not migrated
