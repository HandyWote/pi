import * as path from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { registerAgentsCommand } from "./command.ts";
import { AgentManager, type AgentManagerOptions, readWorkerModels, SUBAGENT_ROOT_DIR_ENV } from "./manager.ts";
import { registerAgentPanel } from "./render.ts";
import { NOTE_CUSTOM_TYPE, type NoteLine, type SharedLine, SharedWatcher, sharedFilePath } from "./shared.ts";
import { SUPERVISOR_FD_ENV, startSupervisorWatchdog } from "./supervisor-watchdog.ts";
import { injectCoordinatorGuidance, registerSwarmCommand } from "./swarm.ts";
import { registerAgentTools } from "./tools.ts";
import { AGENT_PROTOCOL_CHANNEL, type AgentLifecycleEvent, type AgentRecord, readAgentContext } from "./types.ts";

const AGENT_STATUS_REQUEST_CHANNEL = "pi:agent:status-request";
const NOTIFICATION_DEBOUNCE_MS = 3000;

function isStatusRequest(data: unknown): data is { version: 2; parentSessionId: string } {
	return (
		typeof data === "object" &&
		data !== null &&
		"version" in data &&
		data.version === 2 &&
		"parentSessionId" in data &&
		typeof data.parentSessionId === "string"
	);
}

export interface PiSubagentExtensionOptions {
	createManager?: (options: AgentManagerOptions) => AgentManager;
	/** Window in milliseconds during which parent-side notes are merged into one injected message. */
	notificationDebounceMs?: number;
}

export function createPiSubagent(options: PiSubagentExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		let manager: AgentManager | undefined;
		let currentContext: ExtensionContext | undefined;
		let coordinatorGuidanceInjected = false;
		let stopSupervisorWatchdog: (() => void) | undefined;
		/** Parent side: watches the session's shared file and injects notes addressed to the parent. */
		let parentNotesWatcher: SharedWatcher | undefined;
		/** Child side: watches the parent session's shared file from the end for notes addressed to this agent. */
		let childNotesWatcher: SharedWatcher | undefined;
		const parentNoteBatch: string[] = [];
		let parentNoteTimer: ReturnType<typeof setTimeout> | undefined;
		const notificationDebounceMs = Math.max(0, options.notificationDebounceMs ?? NOTIFICATION_DEBOUNCE_MS);

		// The coordinator rules belong to the session: a session that starts with
		// an existing pool gets them at start, one that configures the pool later
		// gets them on the first save. Either way exactly once per session.
		const ensureCoordinatorGuidance = () => {
			if (coordinatorGuidanceInjected) return;
			coordinatorGuidanceInjected = true;
			injectCoordinatorGuidance(pi);
		};

		const updateStatus = () => {
			if (!currentContext) return;
			const active =
				manager?.list().filter((record) => record.status === "queued" || record.status === "running").length ?? 0;
			currentContext.ui.setStatus(
				"pi-subagent",
				active > 0 ? `${active} local agent${active === 1 ? "" : "s"}` : undefined,
			);
			registerAgentPanel(currentContext, manager);
		};

		const notifyTerminal = (record: AgentRecord) => {
			currentContext?.ui.notify(
				`${record.definition.name} ${record.status}: ${record.task}`,
				record.status === "completed" ? "info" : "warning",
			);
		};

		/**
		 * Inject one note as a custom message. Notes are pointers, never results:
		 * the model decides whether to read the files they name.
		 */
		const injectNotes = (text: string) => {
			try {
				pi.sendMessage(
					{ customType: NOTE_CUSTOM_TYPE, content: text, display: true },
					{ triggerTurn: true, deliverAs: "steer" },
				);
			} catch (error: unknown) {
				// Delivery is advisory; the note stays on disk and can be read directly.
				console.error(`[pi-subagent] cannot inject note: ${error instanceof Error ? error.message : error}`);
			}
		};

		const flushParentNotes = () => {
			parentNoteTimer = undefined;
			if (parentNoteBatch.length === 0) return;
			const text = parentNoteBatch.join("\n");
			parentNoteBatch.length = 0;
			injectNotes(text);
		};

		/** Debounce near-simultaneous notes (batch completions, dead letters) into one injection. */
		const scheduleParentNoteFlush = () => {
			if (parentNoteTimer !== undefined) clearTimeout(parentNoteTimer);
			parentNoteTimer = setTimeout(flushParentNotes, notificationDebounceMs);
		};

		const stopNotesWatchers = () => {
			parentNotesWatcher?.stop();
			parentNotesWatcher = undefined;
			childNotesWatcher?.stop();
			childNotesWatcher = undefined;
			if (parentNoteTimer !== undefined) {
				clearTimeout(parentNoteTimer);
				parentNoteTimer = undefined;
			}
			parentNoteBatch.length = 0;
		};

		/** Only note lines are injected; help/session/agent lines are read on demand, never delivered. */
		const noteOf = (line: SharedLine): NoteLine | undefined => (line.type === "note" ? line : undefined);

		const startParentNotes = (rootDir: string, parentSessionId: string) => {
			parentNotesWatcher?.stop();
			parentNotesWatcher = new SharedWatcher({
				filePath: sharedFilePath(rootDir, parentSessionId),
				// Notes already on disk belong to earlier turns of this session; only
				// notes appended from now on are injected, so an extension reload does
				// not replay old messages.
				startAtEnd: true,
				consume: (line) => {
					if (line.type === "concurrency") {
						if (line.from !== parentSessionId) return false;
						manager?.setConcurrency(line.value);
						return true;
					}
					const note = noteOf(line);
					if (!note) return false;
					if (note.from === parentSessionId) return false;
					if (note.to === parentSessionId || note.to === "all") {
						parentNoteBatch.push(note.text);
						scheduleParentNoteFlush();
						return true;
					}
					// Addressed to one of this session's agents. A running agent gets
					// the note from its own watcher, so the parent stays out of the way;
					// anything not running can never act on it, and notes are never
					// replayed at agent startup, so the parent is told instead and
					// decides (resume with the content, or ignore).
					const record = manager?.get(note.to);
					if (!record || record.status === "running") return false;
					parentNoteBatch.push(
						`Note ${note.seq} from ${note.from} is waiting for ${record.status} agent ${note.to}: ${note.text}`,
					);
					scheduleParentNoteFlush();
					return true;
				},
				onLost: (error) => {
					console.error(`[pi-subagent] notes delivery stopped: ${error.message}`);
				},
			});
			parentNotesWatcher.start();
		};

		/**
		 * Child sessions watch the parent session's shared file from the END:
		 * notes are a live-only channel between running processes, and replaying
		 * history at startup would re-deliver notes an earlier run already
		 * consumed and race the launch prompt (which once crashed resume with
		 * "Agent is already processing"). Anything written while this agent was
		 * not running stays in the file - readable on demand - and is surfaced
		 * to the parent as a dead-letter advisory instead. Injection is immediate
		 * here - child sessions are short-lived, so debouncing only adds latency.
		 */
		const startChildNotes = () => {
			const rootDir = process.env[SUBAGENT_ROOT_DIR_ENV]?.trim();
			const context = readAgentContext();
			if (!rootDir || !context) return;
			childNotesWatcher = new SharedWatcher({
				filePath: sharedFilePath(rootDir, context.parentSessionId),
				startAtEnd: true,
				consume: (line) => {
					const note = noteOf(line);
					if (!note) return false;
					if (note.from === context.agentId) return false;
					if (note.to !== context.agentId && note.to !== "all") return false;
					injectNotes(note.text);
					return true;
				},
				onLost: (error) => {
					console.error(`[pi-subagent] notes delivery stopped: ${error.message}`);
				},
			});
			childNotesWatcher.start();
		};

		// Parent-death watchdog wiring. Only child pi processes have
		// PI_SUBAGENT_SUPERVISOR_FD set (the parent injects it at spawn, pointing
		// at the read end of the supervisor pipe's fourth stdio slot); sessions
		// started directly by a user never see it, so behavior there is unchanged.
		// Graceful shutdown mechanism, chosen after auditing the ExtensionAPI and
		// the host's signal handling:
		// - ExtensionAPI itself exposes no abort/exit/shutdown; those live on the
		//   per-event ExtensionContext (ctx.abort()/ctx.shutdown()). session_start
		//   has not fired when the factory body runs, so ctx is not available here;
		//   and at parent death the captured ctx (if any) may already be stale.
		// - ctx.abort() only interrupts an in-flight turn; it never exits the
		//   process, so the orphaned child would keep burning tokens.
		// - SIGTERM (process.kill(process.pid, "SIGTERM")) reaches the host's own
		//   graceful path: print/json mode's handler runs runtimeHost.dispose()
		//   which emits `session_shutdown` and flushes the child session before
		//   exiting; interactive/rpc modes behave equivalently (their
		//   shutdownHandler defers to agent_settled, after which the queued
		//   shutdown runs). `session_shutdown` is exactly the hook whose
		//   semantics match the existing interrupted teardown: this extension's
		//   handler then SIGTERMs any grandchildren and the child session ends
		//   durably. No host handler exists only for unknown custom modes; the
		//   default Node disposition terminates the process, which is still safe
		//   (entries up to that point are already appended synchronously).
		// - process.exit() is deliberately NOT used: it skips `session_shutdown`,
		//   so grandchildren would be left orphaned and the child session would
		//   lose its final entries.
		const supervisorFdRaw = process.env[SUPERVISOR_FD_ENV];
		if (supervisorFdRaw !== undefined && supervisorFdRaw !== "") {
			const fd = Number(supervisorFdRaw);
			if (Number.isInteger(fd) && fd >= 0) {
				stopSupervisorWatchdog = startSupervisorWatchdog(fd, () => {
					// Drop our end first so a later dispose cannot see spurious EOF.
					stopSupervisorWatchdog?.();
					stopSupervisorWatchdog = undefined;
					// Self-SIGTERM reuses the host's graceful shutdown path
					// (session_shutdown -> manager teardown -> exit).
					process.kill(process.pid, "SIGTERM");
				});
			}
		}

		pi.on("session_start", async (_event, ctx) => {
			currentContext = ctx;
			const concurrencyFlag = pi.getFlag("subagent-concurrency");
			const concurrency = typeof concurrencyFlag === "string" ? Number(concurrencyFlag) : 4;
			const parentSessionFile = ctx.sessionManager.getSessionFile();
			// Children share the parent's pi session directory so their transcripts
			// stay in pi's own session store; the shared file only holds references.
			const parentSessionDir = ctx.sessionManager.getSessionDir() || undefined;
			const managerOptions: AgentManagerOptions = {
				rootDir: path.join(getAgentDir(), "subagents"),
				parentSessionId: ctx.sessionManager.getSessionId(),
				parentSessionFile,
				parentSessionDir,
				defaultCwd: ctx.cwd,
				concurrency: Number.isFinite(concurrency) ? concurrency : 4,
				// Spawn-time worker pool validation: a pool reference may only
				// launch a child while it still resolves in the global registry.
				availableModels: () =>
					new Set(currentContext?.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`)),
				onLifecycle: (event: AgentLifecycleEvent) => {
					pi.events.emit(AGENT_PROTOCOL_CHANNEL, event);
					updateStatus();
				},
				onTerminal: (record) => notifyTerminal(record),
			};
			const next = options.createManager?.(managerOptions) ?? new AgentManager(managerOptions);
			try {
				await next.initialize();
				manager = next;
				updateStatus();
				const pool = await readWorkerModels(manager.rootDir);
				const available = managerOptions.availableModels?.() ?? new Set<string>();
				if (pool.some((ref) => available.has(`${ref.provider}/${ref.id}`))) ensureCoordinatorGuidance();
			} catch (error: unknown) {
				manager = undefined;
				ctx.ui.notify(`Cannot restore subagents: ${error instanceof Error ? error.message : error}`, "error");
			}
			// Notes delivery is independent of manager restoration: a session whose
			// manager failed can still receive and read notes.
			const parentSessionId = manager?.parentSessionId ?? ctx.sessionManager.getSessionId();
			const rootDir = manager?.rootDir ?? managerOptions.rootDir;
			startParentNotes(rootDir, parentSessionId);
			startChildNotes();
		});

		pi.on("session_shutdown", async (event) => {
			stopSupervisorWatchdog?.();
			stopSupervisorWatchdog = undefined;
			stopNotesWatchers();
			// A reload replaces the runtime within the same parent session; keep the
			// durable state so the replacement manager restores the records.
			if (event.reason === "reload") await manager?.shutdown();
			else await manager?.destroy();
			manager = undefined;
			currentContext = undefined;
		});

		pi.events.on(AGENT_STATUS_REQUEST_CHANNEL, (data) => {
			if (!manager || !isStatusRequest(data) || data.parentSessionId !== manager.parentSessionId) return;
			manager.republishActive();
		});

		pi.registerFlag("subagent-concurrency", {
			description: "Initial maximum concurrent local subagents (default 4)",
			type: "string",
			default: "4",
		});
		registerAgentTools(pi, () => manager);
		registerAgentsCommand(pi, () => manager);
		registerSwarmCommand(pi, () => manager, ensureCoordinatorGuidance);
	};
}

export default createPiSubagent();

export type {
	AgentDefinition,
	AgentLifecycleEvent,
	AgentMode,
	AgentRecord,
	AgentStatus,
	AgentTerminalStatus,
} from "./types.ts";
export { AGENT_PROTOCOL_CHANNEL, AGENT_PROTOCOL_VERSION } from "./types.ts";
