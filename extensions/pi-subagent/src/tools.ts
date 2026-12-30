import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { discoverAgents, loadAgentPrompt } from "./agents.ts";
import { approveProjectAgents } from "./approval.ts";
import { resolveBuiltInAgentTools } from "./built-in-agents.ts";
import { type AgentManager, SUBAGENT_ROOT_DIR_ENV } from "./manager.ts";
import { type AgentToolDetails, BoundedText, renderAgentResult } from "./render.ts";
import { appendNoteLine, latestAgentLines, readSharedLines, sharedFilePath } from "./shared.ts";
import {
	type AgentDefinition,
	type AgentIsolation,
	type AgentMode,
	type AgentRecord,
	type AgentScope,
	readAgentContext,
	type StartResult,
} from "./types.ts";

const AgentScopeSchema = Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("both")]);
const AgentModeSchema = Type.Union([Type.Literal("foreground"), Type.Literal("background")]);
const IsolationSchema = Type.Union([Type.Literal("none"), Type.Literal("worktree")]);
const MetadataSchema = Type.Record(Type.String(), Type.String());
const BatchItem = Type.Object({
	agent: Type.String(),
	task: Type.String(),
	cwd: Type.Optional(Type.String()),
	isolation: Type.Optional(IsolationSchema),
	metadata: Type.Optional(MetadataSchema),
});
const StartParams = Type.Object({
	agent: Type.Optional(Type.String()),
	task: Type.Optional(Type.String()),
	tasks: Type.Optional(Type.Array(BatchItem, { maxItems: 8 })),
	mode: Type.Optional(AgentModeSchema),
	scope: Type.Optional(AgentScopeSchema),
	cwd: Type.Optional(Type.String()),
	isolation: Type.Optional(IsolationSchema),
	metadata: Type.Optional(MetadataSchema),
});
const AgentIdParams = Type.Object({ agentId: Type.String() });
const NoteParams = Type.Object({
	to: Type.String(),
	text: Type.String(),
});
const ConcurrencyParams = Type.Object({
	value: Type.Integer({ minimum: 1, description: "Maximum concurrent subagents for this session" }),
});
const ResumeParams = Type.Object({
	agentId: Type.String(),
	prompt: Type.String(),
	mode: Type.Optional(AgentModeSchema),
});

type ToolResult = AgentToolResult<AgentToolDetails> & { isError?: boolean };

function textResult(text: string, details: AgentToolDetails, isError = false): ToolResult {
	return { content: [{ type: "text", text }], details, isError };
}

function requireManager(getManager: () => AgentManager | undefined): AgentManager {
	const manager = getManager();
	if (!manager) throw new Error("Subagent manager is unavailable for this session");
	return manager;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (!signal?.aborted) return;
	const error = new Error("Subagent operation was aborted");
	error.name = "AbortError";
	throw error;
}

function validateDefinition(pi: ExtensionAPI, ctx: ExtensionContext, definition: AgentDefinition): void {
	const availableTools = new Set(pi.getAllTools().map((tool) => tool.name));
	const unknownTools = definition.tools?.filter((tool) => !availableTools.has(tool)) ?? [];
	if (unknownTools.length > 0)
		throw new Error(`Agent ${definition.name} configures unknown tools: ${unknownTools.join(", ")}`);
	if (!definition.model) return;
	const modelExists = ctx.modelRegistry
		.getAll()
		.some((model) => definition.model === model.id || definition.model === `${model.provider}/${model.id}`);
	if (!modelExists) throw new Error(`Agent ${definition.name} configures unknown model: ${definition.model}`);
}

function pointerText(record: AgentRecord, manager: AgentManager): string {
	// The one pointer agents need: the session's shared file. Everything else
	// (state, notes, session-file references) is a line inside it.
	const lines = [`Agent ${record.agentId}: ${record.status}`, `Shared: ${manager.sharedFilePath}`];
	if (record.childSessionPath) lines.push(`Session file: ${record.childSessionPath}`);
	return lines.join("\n");
}

/** Sender identity and shared file for the session this tool call runs in. */
interface NoteTarget {
	rootDir: string;
	parentSessionId: string;
	from: string;
}

function resolveNoteTarget(manager: AgentManager): NoteTarget {
	const context = readAgentContext();
	const rootDir = process.env[SUBAGENT_ROOT_DIR_ENV]?.trim() || manager.rootDir;
	if (context) return { rootDir, parentSessionId: context.parentSessionId, from: context.agentId };
	return { rootDir, parentSessionId: manager.parentSessionId, from: manager.parentSessionId };
}

/** Recipients a note may address: the parent session, `all`, and every known agent. */
function validNoteRecipients(manager: AgentManager, target: NoteTarget): Set<string> {
	const recipients = new Set<string>([target.parentSessionId, "all"]);
	if (target.parentSessionId === manager.parentSessionId) {
		for (const record of manager.list()) recipients.add(record.agentId);
		return recipients;
	}
	try {
		// A worker addressing another parent session's agents reads that
		// session's shared file directly: latest agent line per agentId.
		for (const line of latestAgentLines(
			readSharedLines(sharedFilePath(target.rootDir, target.parentSessionId)),
		).values())
			recipients.add(line.agentId);
	} catch {
		// Unreadable shared file: only the session itself and `all` remain addressable.
	}
	return recipients;
}

function availableAgentNames(definitions: readonly AgentDefinition[]): string {
	return definitions.length > 0 ? definitions.map((definition) => definition.name).join(", ") : "none";
}

function registerAgentConcurrencyTool(pi: ExtensionAPI, getManager: () => AgentManager | undefined): void {
	pi.registerTool({
		name: "agent_concurrency",
		label: "Agent Concurrency",
		description:
			"Set the maximum number of concurrent subagents for this session. Raising it immediately starts queued agents; lowering it leaves running agents alone. Main session only.",
		parameters: ConcurrencyParams,
		async execute(_toolCallId, params) {
			try {
				if (readAgentContext()) throw new Error("Only the main session can change subagent concurrency");
				const manager = requireManager(getManager);
				manager.setConcurrency(params.value);
				manager.store.appendConcurrency(params.value, manager.parentSessionId);
				const queued = manager.list().filter((record) => record.status === "queued").length;
				return textResult(
					`Subagent concurrency set to ${manager.getConcurrency()} (${manager.getActiveCount()} running, ${queued} queued)`,
					{ operation: "concurrency", records: [] },
				);
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				return textResult(message, { operation: "concurrency", records: [], error: message }, true);
			}
		},
	});
}

export function registerAgentTools(pi: ExtensionAPI, getManager: () => AgentManager | undefined): void {
	const isChildSession = readAgentContext() !== undefined;
	pi.registerTool({
		name: "agent_start",
		label: "Agent",
		description:
			"Start one or more independent subagents and return a pointer to the session's shared file. Background mode returns stable agent IDs immediately; completion arrives as a note in that file.",
		promptSnippet: "Delegate independent implementation or investigation work to persistent subagents",
		promptGuidelines: [
			"When two or more ready tasks are independent and have clear file ownership, claim each Todo first, then launch them in one agent_start batch with mode=background and pass each claim's metadata unchanged.",
			"Delegate broad read-only investigation, independent verification, or context-heavy work; keep small edits, tightly ordered work, shared-file changes, and decisions requiring frequent coordination in the main session.",
			"Use built-in worker for implementation, verification, and claimed Todo work. Use built-in explore only for unbound read-only investigation.",
			"A background completion arrives as a note in the shared file pointing at the agent's session file; read that file or the shared file when you need details. Process completion does not imply Todo completion.",
			"Do not start a subagent for a simple answer or a single quick file read.",
		],
		parameters: StartParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			try {
				throwIfAborted(signal);
				const manager = requireManager(getManager);
				const hasSingle = Boolean(params.agent && params.task);
				const hasBatch = (params.tasks?.length ?? 0) > 0;
				if (Number(hasSingle) + Number(hasBatch) !== 1)
					throw new Error("Provide exactly one agent/task or a non-empty tasks array");
				const scope: AgentScope = params.scope ?? "user";
				if (scope !== "user" && !ctx.isProjectTrusted())
					throw new Error("Project-local agents are disabled because this project is not trusted");
				const discovery = discoverAgents(ctx.cwd, scope);
				throwIfAborted(signal);
				if (discovery.diagnostics.length > 0) {
					ctx.ui.notify(
						`Skipped invalid agent definitions:\n${discovery.diagnostics.map((item) => `${item.filePath}: ${item.message}`).join("\n")}`,
						"warning",
					);
				}
				const requests = hasBatch
					? (params.tasks ?? [])
					: [
							{
								agent: params.agent ?? "",
								task: params.task ?? "",
								cwd: params.cwd,
								isolation: params.isolation,
								metadata: params.metadata,
							},
						];
				const resolved = requests.map((request) => {
					const definition = discovery.agents.find((agent) => agent.name === request.agent);
					if (!definition)
						throw new Error(
							`Unknown agent: ${request.agent}. Available agents: ${availableAgentNames(discovery.agents)}`,
						);
					return { request, definition };
				});
				await approveProjectAgents(
					resolved.map((item) => item.definition),
					ctx,
				);
				throwIfAborted(signal);
				for (const item of resolved) {
					item.definition = loadAgentPrompt(item.definition);
					item.definition = resolveBuiltInAgentTools(
						item.definition,
						pi.getAllTools().map((tool) => tool.name),
					);
					validateDefinition(pi, ctx, item.definition);
				}
				const mode: AgentMode = params.mode ?? "foreground";
				const tracked = new Set<string>();
				const unsubscribe = manager.subscribe((event) => {
					if (!tracked.has(event.agentId)) return;
					const records = [...tracked]
						.map((agentId) => manager.get(agentId))
						.filter((record): record is AgentRecord => Boolean(record));
					onUpdate?.({
						content: [
							{
								type: "text",
								text: `${records.filter((record) => isTerminal(record)).length}/${records.length} agents finished`,
							},
						],
						details: { operation: "start", records },
					});
				});
				const starts: StartResult[] = [];
				try {
					for (const { request, definition } of resolved) {
						throwIfAborted(signal);
						const started = await manager.start(definition, {
							task: request.task,
							mode,
							cwd: request.cwd,
							isolation: request.isolation as AgentIsolation | undefined,
							metadata: request.metadata,
							signal,
						});
						tracked.add(started.record.agentId);
						starts.push(started);
						throwIfAborted(signal);
					}
					if (mode === "background") {
						for (const start of starts) start.detachAbort();
						const records = starts.map((start) => start.record);
						return textResult(records.map((record) => pointerText(record, manager)).join("\n\n"), {
							operation: "start",
							records,
						});
					}
					const records = await Promise.all(starts.map((start) => start.completion));
					const failed = records.some((record) => record.status !== "completed");
					return textResult(
						records.map((record) => pointerText(record, manager)).join("\n\n"),
						{ operation: "start", records },
						failed,
					);
				} finally {
					unsubscribe();
				}
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				return textResult(message, { operation: "start", records: [], error: message }, true);
			}
		},
		renderCall(args, theme) {
			const count = args.tasks?.length ?? 1;
			const label = count > 1 ? `${count} agents` : (args.agent ?? "agent");
			return new BoundedText(
				`${theme.fg("toolTitle", theme.bold("Agent"))} ${theme.fg("accent", label)} ${theme.fg("muted", args.mode ?? "foreground")}`,
			);
		},
		renderResult(result, options, theme) {
			return renderAgentResult(result.details as AgentToolDetails | undefined, options, theme);
		},
	});

	pi.registerTool({
		name: "agent_note",
		label: "Agent Note",
		description:
			"Write one note line to the session's shared file: a message to another agent, to the parent session, or to all agents. " +
			"Delivery is live-only: a running agent receives the note during its current turn; a note to a queued, completed, failed, stopped or interrupted agent is not delivered to it - the main session is told instead and decides whether to resume that agent with your message in the resume prompt. " +
			"Every note stays in the shared file, so an agent that wants missed notes can read the file directly.",
		parameters: NoteParams,
		async execute(_toolCallId, params) {
			try {
				const text = params.text.trim();
				if (!text) throw new Error("Note text cannot be empty");
				const manager = requireManager(getManager);
				const target = resolveNoteTarget(manager);
				const recipient = params.to.trim();
				const valid = validNoteRecipients(manager, target);
				if (!valid.has(recipient)) {
					throw new Error(
						`Unknown note recipient: ${recipient}. Valid recipients: ${[...valid].sort().join(", ")}`,
					);
				}
				const note = appendNoteLine(sharedFilePath(target.rootDir, target.parentSessionId), {
					to: recipient,
					from: target.from,
					text,
				});
				return textResult(`Note ${note.seq} sent to ${note.to}`, { operation: "note", records: [] });
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				return textResult(message, { operation: "note", records: [], error: message }, true);
			}
		},
	});

	if (!isChildSession) registerAgentConcurrencyTool(pi, getManager);

	pi.registerTool({
		name: "agent_stop",
		label: "Agent Stop",
		description: "Stop one queued or running agent and preserve its partial output.",
		parameters: AgentIdParams,
		async execute(_toolCallId, params) {
			try {
				const record = await requireManager(getManager).stop(params.agentId);
				return textResult(`Stopped ${record.agentId}`, { operation: "stop", records: [record] });
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				return textResult(message, { operation: "stop", records: [], error: message }, true);
			}
		},
		renderResult(result, options, theme) {
			return renderAgentResult(result.details, options, theme);
		},
	});

	pi.registerTool({
		name: "agent_resume",
		label: "Agent Resume",
		description: "Explicitly resume a terminal agent with new instructions, keeping its stable ID and child session.",
		parameters: ResumeParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			try {
				throwIfAborted(signal);
				if (!params.prompt.trim()) throw new Error("Resume prompt cannot be empty");
				const manager = requireManager(getManager);
				const current = manager.get(params.agentId);
				if (!current) throw new Error(`Unknown agent: ${params.agentId}`);
				const alreadyCompleted = current.status === "completed";
				const completionNote = alreadyCompleted
					? `Agent ${params.agentId} is already completed. Resume starts a new run with new instructions - only call it if follow-up work is needed.\n`
					: "";
				await approveProjectAgents([current.definition], ctx);
				throwIfAborted(signal);
				const started = await manager.resume(params.agentId, params.prompt, params.mode, signal);
				throwIfAborted(signal);
				if ((params.mode ?? started.record.mode) === "background") {
					started.detachAbort();
					return textResult(`${completionNote}Resumed ${started.record.agentId} in background`, {
						operation: "resume",
						records: [started.record],
					});
				}
				const record = await started.completion;
				return textResult(
					completionNote + pointerText(record, manager),
					{ operation: "resume", records: [record] },
					record.status !== "completed",
				);
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				return textResult(message, { operation: "resume", records: [], error: message }, true);
			}
		},
		renderResult(result, options, theme) {
			return renderAgentResult(result.details as AgentToolDetails | undefined, options, theme);
		},
	});
}

function isTerminal(record: AgentRecord): boolean {
	return (
		record.status === "completed" ||
		record.status === "failed" ||
		record.status === "stopped" ||
		record.status === "interrupted"
	);
}
