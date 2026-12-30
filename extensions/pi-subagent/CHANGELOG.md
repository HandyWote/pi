# Changelog

## [Unreleased]

### Added

- Added a `concurrency` shared-file line type so the main session can persist and change the session's maximum concurrent subagents at runtime. Only lines whose `from` matches the main session ID are applied; child-session lines are ignored. A persisted value overrides `--subagent-concurrency` on initialize.
- Added the main-session-only `agent_concurrency` tool to set the runtime concurrency limit and append the corresponding `concurrency` line; child sessions do not register the tool.

### Changed

- Removed the hard maximum of 8 concurrent subagents. `--subagent-concurrency` sets the initial limit, and the session limit can be raised or lowered at runtime; raising it immediately drains queued agents while lowering it leaves running agents alone.
- Renamed the `agent_start` tool to `agent_spawn` and removed the model-facing `agent_resume` tool. A note addressed to a terminal agent with a durable child session now wakes it in the background and uses the note as its new prompt; multiple pending notes are coalesced. Notes to queued agents merge into their pending launch prompt, while undeliverable notes fall back to a parent advisory. `agent_stop` now returns the standard agent pointer.

## [1.0.2] - 2026-12-28

### Fixed

- Kept each main session's shared record file and the shared directory across session cleanup, so completion-note watchers stay valid; stale shared files are now removed only after the corresponding main session transcript is gone ([#3](https://github.com/HandyWote/pi/issues/3)).

## [1.0.1] - 2026-12-11

### Fixed

- Intermittent test failures in CI: temporary directory cleanup now retries instead of aborting the run when a child process is still writing into the directory (`ENOTEMPTY`), and the forced-termination test waits for the child's first message to be durable rather than only for its session file to exist.

## [1.0.0] - 2026-12-11

### Breaking Changes

- Replaced the per-session registry and notes files with a single append-only shared JSONL file, `subagents/shared/<parentSessionId>.jsonl`, holding four line types: `help` (a first-line guide for any agent that opens the file), `session` (parent session id, transcript file, and owning process identity), `agent` (one line per state change; an agent's current state is its latest line), and `note` (`{seq, to, from, text, timestamp}` addressed per agent plus `all` and the parent session). There is no lock and no in-place rewrite: writers only append, and readers treat a trailing incomplete line as not-yet-written.
- Removed the `agent_output` and `agent_list` tools. `agent_start` and `agent_resume` now return pure pointers (agent ID, status, the shared file path; terminal states add the child session file path) in both foreground and background modes, with no inlined transcript or result text.
- Agent records no longer persist cached execution state (`usage`, `toolCount`, `lastOutput`, `activities`, `version`, `parentSessionFile`). The shared file carries only references; execution details exist in exactly one place, the child session `.jsonl`, which any agent can read with plain file tools. System prompts are never copied into persisted state: recovery reloads them from the definition source (built-in list or the original markdown file).
- Terminal notifications are no longer structured event messages with result summaries and action hints. A terminal agent's completion is one note line in the shared file, injected into the parent as a steer message with a 3-second debounce; child sessions inject immediately. Note delivery is live-only: child sessions start watching the shared file at its end, never replaying history, so a note that raced the launch prompt can no longer crash resume ("Agent is already processing"). A note addressed to a queued or terminal agent is surfaced to the parent as a dead-letter advisory (same debounce) instead of being replayed at that agent's next start; the parent decides whether to fold it into an `agent_resume` prompt. Delivery is event-driven (`fs.watch` on the directory plus a byte cursor that only advances on complete lines; no mtime polling); a watch error stops delivery and degrades to direct reads.
- Child sessions now share the parent's session directory, so their transcripts stay in pi's own session store and the shared file only points at them.

### Added

- Added the `agent_note` tool for writing one note line to the shared file. The sender identity is inferred from the session context (`PI_AGENT_CONTEXT` for children, the parent session ID otherwise) and never caller-supplied; unknown recipients are rejected with the list of valid ones. Note `seq` is derived from the file itself so concurrent writers stay monotonic without shared state.
- `PI_SUBAGENT_ROOT_DIR` in the child environment lets children locate the shared file; the `session` line records the owning pi process (pid plus process start token) so foreign sweeps can fact-check liveness.
- The agent panel and `/agents` detail view read statistics (tokens, tool count, latest text) directly from child session files with throttled incremental readers, instead of from cached record fields; `childSessionPath` is used when known, otherwise the session dir is scanned for real pi naming (`<timestamp>_<sessionId>.jsonl`), parsed incrementally so half-written lines are not shown.

### Changed

- The shared file's preamble is lazy: it appears with the first agent line, never on plain session start, so subagent sessions loading the extension leave no empty stub files behind.
- The startup sweep works at whole-file granularity: a foreign shared file past the 7-day window whose recorded parent process is dead is fully reclaimed (orphaned queued/running children terminated, prompts and clean worktrees removed, dirty worktrees retained with a notice); a live parent process is never swept no matter how idle. Legacy `registries/`, `notes/`, `sessions/`, and `transcripts/` directories from earlier versions are reclaimed by the same staleness window.
- Coordinator guidance now says completions arrive as pointer notes in the shared file and directs agents to read the shared file (and sibling session files it references) instead of calling removed tools; workers may collaborate through notes and are forbidden from spawning sub-subagents.

### Removed

- Removed the registry and notes modules and their on-disk files, the in-memory transcript buffer, its registry API (`appendTranscript`/`readTranscript`), terminal notification cards, and the notification dispatcher; the TUI reads child sessions from disk.

## [0.4.8] - 2026-09-30

### Fixed

- Declared `typebox` as a host-provided peer dependency (with a pinned dev dependency for local builds) instead of a regular dependency, so the extension reuses the host module instance instead of installing a duplicate copy.

## [0.4.7] - 2026-09-28

### Fixed

- Fixed background subagent completion notifications waiting for the next user prompt instead of waking the parent agent.

## [0.4.6] - 2026-09-24

### Fixed

- Fixed worker pool controls and model labels for official Pi.

## [0.4.5] - 2026-09-23

## [0.4.4] - 2026-09-18

### Breaking Changes

- Removed `transcriptPath` from `AgentRecord` and `AgentTerminalEventDetails`: subagent transcripts are no longer written to disk and now live in a bounded in-memory buffer (200KB per agent, oldest lines evicted first). Legacy persisted records that still carry the field load successfully and are migrated on the next save.

### Added

- Subagent children now watch a supervisor pipe for parent death: the parent spawns each child with an extra stdio pipe and injects `PI_SUBAGENT_SUPERVISOR_FD`; when the parent crashes, the child sees EOF and shuts down gracefully (session persisted, grandchildren terminated) within milliseconds instead of burning tokens as an orphan. Fully event-driven, no polling; behavior is unchanged when the env var is absent.

- On startup, the subagent manager now sweeps foreign session state past a 7-day staleness window: stale crashed-session registries are deleted after terminating their still-verifiable orphaned children and reclaiming session directories, prompts, worktrees, and branches, and unreferenced stale entries under `sessions/`, `prompts/`, `worktrees/`, `transcripts/`, and stale `registries/*.tmp` files are removed (largest win: legacy transcript directories). Fresh state from concurrent live sessions is never touched.

### Changed

- Registries now record the owning pi process (pid plus process start token) and the startup sweep uses it as a fact check: a foreign session whose recorded parent process is still alive is never swept, no matter how long it has been idle. Registries written by older versions (without the recorded identity) keep the previous mtime-only judgment.

- Dirty worktrees are never force-removed anymore: at agent teardown and in the startup sweep, a worktree with uncommitted changes is retained with a stderr notice pointing at its path instead of being destroyed. Clean worktrees are removed as before; the branch of a retained worktree stays alive because the worktree still holds it checked out. Worktree contents belong to the user and git, so the decision to keep or discard them is never made by the agent.

### Fixed

- Fixed extension load failure at child startup when a `PI_SUBAGENT_COMMAND` wrapper closes the supervisor fd: `net.Socket` threw `Unsupported fd type: UNKNOWN`, aborting the whole child instead of just skipping the watchdog. The watchdog now arms defensively (fd probed with `fstatSync`, socket construction guarded) and disarms silently when the fd is unusable; the startup sweep remains the orphan backstop in that case.

## [0.4.3] - 2026-08-28

## [0.4.3] - 2026-08-28

### Added

- The persistent agent panel now shows live status rows: each row displays the subagent's latest assistant text (falling back to the most recent activity, then the launch task) and terminal agents drop out of the panel immediately while their records stay in the registry for the whole session.
- The `/agents` detail view is now a live, scrollable transcript: assistant text renders through the main-session Markdown theme, tool calls render as compact rows, and running agents auto-follow the tail with line/page scrolling, `G`/`g` jump, and `Esc` back. Transcripts are parsed incrementally from the child transcript file and polled off the render path ([#8](https://github.com/HandyWote/pi/pull/8)).

## [0.4.2] - 2026-08-20

### Added

- Coordinator guidance to treat `REJECTED`-prefixed todo results as rejected operations and to call `todo_list` and confirm every task is completed before reporting a final conclusion ([#7](https://github.com/HandyWote/pi/pull/7)).

### Changed

- Terminal completion notifications no longer direct `agent_resume`; they show a neutral "Result available via agent_list" hint and summarize the task to its first line ([#7](https://github.com/HandyWote/pi/pull/7)).
- `agent_output` now returns a snapshot by default instead of blocking until completion, and warns against polling for terminal events.
- `agent_resume` on an already-completed agent states that it starts a new run with new instructions.

## [0.4.1] - 2026-08-18

### Fixed

- Fixed the `/swarm` worker pool being deleted on session shutdown: the pool snapshot is shared configuration and now survives exit, and sessions that start with an existing pool receive the coordinator guidance at session start ([#5](https://github.com/HandyWote/pi/pull/5)).

## [0.4.0] - 2026-08-18

### Added

- Added an interactive agent management view for `/agents` in TUI mode: active-first list with search, live status detail (task, usage, duration, recent activities), stop (`x`) and resume (`r`, with prompt input via `app.agent.resume`). Non-TUI modes keep the select-menu flow.

### Changed

- `/swarm` now saves the worker pool through the trailing `[ Save pool ]` list row instead of Ctrl+S, which browser-based terminals (e.g. VSCode web) swallow. Escape cancels without writing.
- Subagent state is now scoped to the parent session: on `session_shutdown` children are terminated and the session's records, transcripts, child sessions, prompts, and worktree branches are deleted; a leftover registry from a crash is terminated and cleared on the next start instead of being resumed as `interrupted` records. `agent_resume` remains available within the session.

### Fixed

- Fixed `/swarm` coordinator guidance being injected as a user message, which triggered an immediate model turn and could be misread as a plan execution request; the rules now ride along with the next real prompt as a hidden custom-role message.

## [0.3.0] - 2026-08-14

### Added

- Added TUI notification cards (`registerMessageRenderer`) and a persistent agent panel above the editor (`setWidget`) showing live status, tool counts, tokens, and duration.

### Changed

- Terminal notifications now use the core `event` lane: completion events are delivered at the next tool-round boundary (seconds) instead of after the current run settles (potentially hours). Notification payloads are structured (`AgentTerminalEventDetails` in `details`: status, task, result, usage, transcript path) with a three-line summary in `content`.
- Batched terminal notifications: background agent completions within a short window are merged into a single follow-up message instead of interrupting the parent once per agent.

### Fixed

- Fixed multi-line agent tasks breaking the agent panel's single-line row contract: newlines are now flattened in panel rows and notification cards, so rows stay single-line during incremental redraws.

## [0.2.0] - 2026-08-04

### Breaking Changes

- Upgraded lifecycle events and persisted agent records to version 2 with per-invocation run IDs; version 1 registry records are discarded rather than migrated.

### Added

- Added `/swarm`: interactive worker model pool configuration (candidates from the session model scope, ordered by priority, snapshot-persisted to `worker-models.json`) and coordinator behavior guidance. Worker model assignment: agent definition `model` > pool order > main-session model.
- Added built-in `worker` and read-only `explore` agents with user and project override support.

### Changed

- Added concrete guidance to batch independent delegated work in background mode.

### Fixed

- Terminated child processes after `agent_settled` so leaked extension handles cannot leave completed agents running indefinitely.

## [0.1.1] - 2026-07-31

### Added

- Added independent persistent foreground and background subagent orchestration.
- Added user and project agent discovery with project trust confirmation.
- Added durable lifecycle, output, stop, resume, notification, and `/agents` interfaces.
- Added stable worktree branches and crash-safe process recovery.

### Changed

- Marked terminal follow-ups as bounded historical snapshots and direct the parent to query current Agent and Todo state before acting.
