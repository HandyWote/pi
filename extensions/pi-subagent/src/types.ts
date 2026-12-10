export const AGENT_PROTOCOL_CHANNEL = "pi:agent:lifecycle";
export const AGENT_PROTOCOL_VERSION = 2;

export type AgentScope = "user" | "project" | "both";
export type AgentSource = "built-in" | "user" | "project";
export type AgentIsolation = "none" | "worktree";
export type AgentMode = "foreground" | "background";
export type AgentStatus = "queued" | "running" | "completed" | "failed" | "stopped" | "interrupted";

export interface AgentDefinition {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
	isolation: AgentIsolation;
	displayName?: string;
	color?: string;
}

export interface AgentDiscoveryDiagnostic {
	filePath: string;
	message: string;
}

export interface AgentDiscoveryResult {
	agents: AgentDefinition[];
	diagnostics: AgentDiscoveryDiagnostic[];
	projectAgentsDir: string | null;
}

export interface AgentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface AgentActivity {
	type: "text" | "tool";
	text: string;
	timestamp: number;
}

export interface AgentRecord {
	version: 2;
	agentId: string;
	runId: string;
	parentSessionId: string;
	/** Absolute path of the main session's `.jsonl` transcript, when known. */
	parentSessionFile?: string;
	definition: AgentDefinition;
	task: string;
	mode: AgentMode;
	status: AgentStatus;
	cwd: string;
	isolation: AgentIsolation;
	metadata: Record<string, string>;
	createdAt: string;
	startedAt?: string;
	endedAt?: string;
	updatedAt: string;
	childSessionId: string;
	childSessionDir: string;
	childSessionPath?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	cleanupError?: string;
	pid?: number;
	processStartToken?: string;
	exitCode?: number;
	model?: string;
	usage: AgentUsage;
	toolCount: number;
	lastOutput: string;
	error?: string;
	activities: AgentActivity[];
	notified: boolean;
	lifecycleEventId: string;
}

export interface AgentLifecycleEvent {
	version: 2;
	eventId: string;
	runId: string;
	agentId: string;
	parentSessionId: string;
	status: AgentStatus;
	timestamp: string;
	metadata: Record<string, string>;
}

export type AgentTerminalStatus = Extract<AgentStatus, "completed" | "failed" | "stopped" | "interrupted">;

/**
 * Identity a spawned child pi receives through `PI_AGENT_CONTEXT`. Children use
 * it to address notes and to find their parent's registry.
 */
export interface AgentContext {
	version: number;
	agentId: string;
	runId: string;
	parentSessionId: string;
	metadata: Record<string, string>;
}

/** Parse `PI_AGENT_CONTEXT`; a missing or malformed envelope yields `undefined`. */
export function readAgentContext(raw = process.env.PI_AGENT_CONTEXT): AgentContext | undefined {
	if (!raw) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const value = parsed as Record<string, unknown>;
	if (typeof value.agentId !== "string" || !value.agentId) return undefined;
	if (typeof value.parentSessionId !== "string" || !value.parentSessionId) return undefined;
	if (typeof value.runId !== "string") return undefined;
	if (typeof value.version !== "number") return undefined;
	const metadata = value.metadata;
	if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined;
	for (const entry of Object.values(metadata)) {
		if (typeof entry !== "string") return undefined;
	}
	return {
		version: value.version,
		agentId: value.agentId,
		runId: value.runId,
		parentSessionId: value.parentSessionId,
		metadata: metadata as Record<string, string>,
	};
}

export interface AgentInvocation {
	agent: string;
	task: string;
	mode: AgentMode;
	scope: AgentScope;
	cwd?: string;
	isolation?: AgentIsolation;
	metadata: Record<string, string>;
}

export interface StartResult {
	record: AgentRecord;
	completion: Promise<AgentRecord>;
	detachAbort(): void;
}

export function emptyUsage(): AgentUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export function isTerminalStatus(status: AgentStatus): boolean {
	return status === "completed" || status === "failed" || status === "stopped" || status === "interrupted";
}
