import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDefinition, AgentIsolation, AgentMode, AgentRecord, AgentSource, AgentStatus } from "./types.ts";

/**
 * The single shared file every agent of one parent session reads and appends
 * to: `shared/<parentSessionId>.jsonl`. Lines are appended-only JSON - one
 * line per event, never rewritten - so concurrent writers never need a lock.
 * Execution details stay in each child's own session file (a normal pi
 * session); this file holds state, messages, and references only.
 */

/** Custom message type used when a note line is injected into a session. */
export const NOTE_CUSTOM_TYPE = "pi-subagent-note";

export function sharedFilePath(rootDir: string, parentSessionId: string): string {
	return path.join(rootDir, "shared", `${parentSessionId}.jsonl`);
}

/**
 * Heuristic first line of every shared file. Models that open the file pay
 * these tokens; nobody else does. It states facts and affordances, never
 * obligations.
 */
export const SHARED_HELP_TEXT = [
	"This file is the single shared entry point for every agent in this session.",
	"Lines are appended-only JSON; the last line may still be incomplete.",
	"Your agentId is in the PI_AGENT_CONTEXT environment variable.",
	'An agent\'s current state is its latest "agent" line (see status).',
	"To see what an agent actually did, read the sessionFile on its latest line - that is its full session record.",
	"The session line records the main session's own transcript path.",
	'To send a message, append one line: {"type":"note","seq":N,"to":"...","from":"...","text":"...","timestamp":"..."}',
	"with seq = the largest note seq in this file + 1, to = the recipient's agentId, this file's parent session id, or \"all\".",
	"A running agent receives the note during its current turn; a queued agent receives it in its pending prompt; a note to a terminal agent with a durable child session wakes it in the background and uses the note as its new prompt.",
	"Notes are never replayed at child startup. Missed notes stay in this file, so any agent can read them directly; if delivery fails, the main session is told.",
	'To change the maximum concurrent subagents for this session, the main session can use the agent_concurrency tool, or append: {"type":"concurrency","value":N,"from":"<parentSessionId>"} with N a positive integer.',
	"Child sessions must not append concurrency lines; only lines from the main session are applied.",
].join(" ");

export interface HelpLine {
	type: "help";
	text: string;
}

/** Identity of the parent process that owns the shared file; the sweep fact-checks its liveness. */
export interface ParentProcessIdentity {
	pid: number;
	processStartToken: string;
}

export interface SessionLine {
	type: "session";
	parentSessionId: string;
	parentSessionFile?: string;
	parentProcess?: ParentProcessIdentity;
}

/**
 * One agent state snapshot. Every state change appends a new line; a reader
 * takes the latest line per agentId as the current truth. `sessionDir` is
 * fixed before spawn (real pi names session files `<timestamp>_<sessionId>.jsonl`),
 * `sessionFile` is backfilled at terminal teardown. The system prompt is
 * deliberately absent: it lives in the agent definition source and the child's
 * own session file, not in this index.
 */
export interface AgentLine {
	type: "agent";
	agentId: string;
	runId: string;
	task: string;
	mode: AgentMode;
	status: AgentStatus;
	cwd: string;
	name: string;
	source: AgentSource;
	filePath: string;
	isolation: AgentIsolation;
	description?: string;
	displayName?: string;
	color?: string;
	model?: string;
	tools?: string[];
	sessionDir: string;
	sessionFile?: string;
	metadata: Record<string, string>;
	createdAt: string;
	updatedAt: string;
	startedAt?: string;
	endedAt?: string;
	worktreePath?: string;
	worktreeBranch?: string;
	cleanupError?: string;
	pid?: number;
	processStartToken?: string;
	exitCode?: number;
	error?: string;
	notified: boolean;
	lifecycleEventId: string;
}

export interface NoteLine {
	type: "note";
	seq: number;
	to: string;
	from: string;
	text: string;
	timestamp: string;
}

export interface ConcurrencyLine {
	type: "concurrency";
	value: number;
	from: string;
}

export type SharedLine = HelpLine | SessionLine | AgentLine | NoteLine | ConcurrencyLine;

/** Caller-supplied half of a note: `seq` and `timestamp` are assigned on append. */
export interface NoteDraft {
	to: string;
	from: string;
	text: string;
	timestamp?: string;
}

/** Slim in-memory agent identity rebuilt from a persisted agent line. */
function definitionFromLine(line: AgentLine, systemPrompt: string): AgentDefinition {
	return {
		name: line.name,
		description: line.description ?? "",
		tools: line.tools && line.tools.length > 0 ? [...line.tools] : undefined,
		model: line.model,
		systemPrompt,
		source: line.source,
		filePath: line.filePath,
		isolation: line.isolation,
		displayName: line.displayName,
		color: line.color,
	};
}

/** Flatten a record into its persisted agent line; cache fields are dropped by construction. */
export function agentLineFromRecord(record: AgentRecord): AgentLine {
	return {
		type: "agent",
		agentId: record.agentId,
		runId: record.runId,
		task: record.task,
		mode: record.mode,
		status: record.status,
		cwd: record.cwd,
		name: record.definition.name,
		source: record.definition.source,
		filePath: record.definition.filePath,
		isolation: record.definition.isolation,
		description: record.definition.description,
		displayName: record.definition.displayName,
		color: record.definition.color,
		model: record.model,
		tools: record.definition.tools,
		sessionDir: record.childSessionDir,
		sessionFile: record.childSessionPath,
		metadata: { ...record.metadata },
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		startedAt: record.startedAt,
		endedAt: record.endedAt,
		worktreePath: record.worktreePath,
		worktreeBranch: record.worktreeBranch,
		cleanupError: record.cleanupError,
		pid: record.pid,
		processStartToken: record.processStartToken,
		exitCode: record.exitCode,
		error: record.error,
		notified: record.notified,
		lifecycleEventId: record.lifecycleEventId,
	};
}

/**
 * Rebuild the in-memory record from its latest agent line. The system prompt
 * never lives in this file; the caller-supplied resolver reloads it from the
 * definition's source, so a deleted or changed agent file surfaces as a load
 * error instead of silently persisting a second copy.
 */
export async function recordFromAgentLine(
	line: AgentLine,
	parentSessionId: string,
	resolveDefinitionPrompt: (line: AgentLine) => Promise<string>,
): Promise<AgentRecord> {
	return {
		agentId: line.agentId,
		runId: line.runId,
		parentSessionId,
		definition: definitionFromLine(line, await resolveDefinitionPrompt(line)),
		task: line.task,
		mode: line.mode,
		status: line.status,
		cwd: line.cwd,
		isolation: line.isolation,
		metadata: { ...line.metadata },
		createdAt: line.createdAt,
		startedAt: line.startedAt,
		endedAt: line.endedAt,
		updatedAt: line.updatedAt,
		childSessionId: line.agentId,
		childSessionDir: line.sessionDir,
		childSessionPath: line.sessionFile,
		worktreePath: line.worktreePath,
		worktreeBranch: line.worktreeBranch,
		cleanupError: line.cleanupError,
		pid: line.pid,
		processStartToken: line.processStartToken,
		exitCode: line.exitCode,
		model: line.model,
		error: line.error,
		notified: line.notified,
		lifecycleEventId: line.lifecycleEventId,
	};
}

/** Round-trip check: a record must survive its own persistence format. */
function validatePersistable(record: AgentRecord): AgentLine {
	const line = agentLineFromRecord(record);
	const parsed = parseSharedLine(JSON.stringify(line));
	if (parsed?.type !== "agent" || parsed.agentId !== record.agentId) {
		throw new Error(`Invalid agent record: ${record.agentId}`);
	}
	return line;
}

export interface SharedStoreOptions {
	rootDir: string;
	parentSessionId: string;
	/** Absolute path of the parent session's own `.jsonl` transcript, when known. */
	parentSessionFile?: string;
	/** Reloads the system prompt for a persisted agent line; throws when unavailable. */
	resolveDefinitionPrompt: (line: AgentLine) => Promise<string>;
}

/**
 * In-memory agent state of one parent session, persisted as one appended agent
 * line per state change in the session's shared file. There is no rewrite and
 * no lock: every mutation is a single append. Readers that want history keep
 * reading the file; the store tracks only current truth (latest line per
 * agentId).
 */
export class SharedStore {
	readonly filePath: string;
	readonly parentSessionId: string;
	private readonly parentSessionFile: string | undefined;
	private readonly resolveDefinitionPrompt: (line: AgentLine) => Promise<string>;
	private records = new Map<string, AgentRecord>();
	/** Session identity for the preamble; held until the first write makes the file real. */
	private identity: ParentProcessIdentity | undefined;
	/** Lazy preamble: a session that never starts an agent must not leave a shared file behind. */
	private preamblePending = true;

	constructor(options: SharedStoreOptions) {
		if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(options.parentSessionId))
			throw new Error(`Invalid parent session ID: ${options.parentSessionId}`);
		this.filePath = sharedFilePath(options.rootDir, options.parentSessionId);
		this.parentSessionId = options.parentSessionId;
		this.parentSessionFile = options.parentSessionFile;
		this.resolveDefinitionPrompt = options.resolveDefinitionPrompt;
	}

	/**
	 * Remember the session identity for the preamble. The file itself is
	 * created lazily on the first agent or concurrency line: subagent sessions
	 * load this extension too, and eagerly creating a shared file for every one
	 * of them would seed `shared/` with two-line stubs that only the 7-day sweep
	 * would collect.
	 */
	initialize(identity?: ParentProcessIdentity): void {
		this.identity = identity;
		this.preamblePending = true;
	}

	/** Write help + session preamble if this store has not written anything yet. */
	private ensurePreamble(): void {
		if (!this.preamblePending) return;
		ensureSharedFile(this.filePath, {
			type: "session",
			parentSessionId: this.parentSessionId,
			parentSessionFile: this.parentSessionFile,
			parentProcess: this.identity,
		});
		this.preamblePending = false;
	}

	/** Persist a main-session concurrency line, creating the preamble on first write. */
	appendConcurrency(value: number, from: string): void {
		this.ensurePreamble();
		appendLine(this.filePath, { type: "concurrency", value, from });
	}

	/** Restore current records from the file: latest agent line per agentId. */
	async load(): Promise<void> {
		// An existing file already carries its preamble; a missing one keeps
		// waiting for the first agent line instead of being created here.
		this.preamblePending = !fs.existsSync(this.filePath);
		const latest = latestAgentLines(readSharedLines(this.filePath));
		const restored = new Map<string, AgentRecord>();
		for (const line of latest.values()) {
			restored.set(
				line.agentId,
				await recordFromAgentLine(line, this.parentSessionId, this.resolveDefinitionPrompt),
			);
		}
		this.records = restored;
	}

	list(): AgentRecord[] {
		return [...this.records.values()]
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
			.map((record) => structuredClone(record));
	}

	get(agentId: string): AgentRecord | undefined {
		const record = this.records.get(agentId);
		return record ? structuredClone(record) : undefined;
	}

	/** Append the record's current state as one new agent line. */
	save(record: AgentRecord): AgentRecord {
		const line = validatePersistable(record);
		this.ensurePreamble();
		appendLine(this.filePath, line);
		this.records.set(record.agentId, structuredClone(record));
		return structuredClone(record);
	}

	update(agentId: string, mutate: (record: AgentRecord) => AgentRecord): AgentRecord {
		const current = this.records.get(agentId);
		if (!current) throw new Error(`Unknown agent: ${agentId}`);
		const changed = mutate(structuredClone(current));
		if (changed.agentId !== current.agentId || changed.parentSessionId !== current.parentSessionId)
			throw new Error("Agent identity cannot be changed");
		return this.save(changed);
	}

	/** Drop all in-memory records (used after the shared file was deleted). */
	reset(): void {
		this.records = new Map();
		this.preamblePending = true;
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value);
}

function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function isStringMap(value: unknown): value is Record<string, string> {
	return isObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isAgentStatus(value: unknown): value is AgentStatus {
	return ["queued", "running", "completed", "failed", "stopped", "interrupted"].includes(String(value));
}

function isParentProcess(value: unknown): value is ParentProcessIdentity {
	if (!isObject(value)) return false;
	return (
		typeof value.pid === "number" &&
		Number.isInteger(value.pid) &&
		value.pid > 0 &&
		typeof value.processStartToken === "string" &&
		value.processStartToken.length > 0
	);
}

function parseHelpLine(value: Record<string, unknown>): HelpLine | null {
	if (typeof value.text !== "string" || !value.text.trim()) return null;
	return { type: "help", text: value.text };
}

function parseSessionLine(value: Record<string, unknown>): SessionLine | null {
	if (!isIdentifier(value.parentSessionId)) return null;
	if (!isOptionalString(value.parentSessionFile)) return null;
	if (value.parentProcess !== undefined && !isParentProcess(value.parentProcess)) return null;
	return {
		type: "session",
		parentSessionId: value.parentSessionId,
		parentSessionFile: value.parentSessionFile,
		parentProcess: value.parentProcess,
	};
}

function parseAgentLine(value: Record<string, unknown>): AgentLine | null {
	if (!isIdentifier(value.agentId)) return null;
	if (!isIdentifier(value.runId)) return null;
	if (typeof value.task !== "string" || !value.task.trim()) return null;
	if (value.mode !== "foreground" && value.mode !== "background") return null;
	if (!isAgentStatus(value.status)) return null;
	if (typeof value.cwd !== "string" || !path.isAbsolute(value.cwd)) return null;
	if (typeof value.name !== "string" || !value.name.trim()) return null;
	if (value.source !== "built-in" && value.source !== "user" && value.source !== "project") return null;
	if (typeof value.filePath !== "string" || !value.filePath) return null;
	if (value.isolation !== "none" && value.isolation !== "worktree") return null;
	if (!isOptionalString(value.description) || !isOptionalString(value.displayName) || !isOptionalString(value.color))
		return null;
	if (!isOptionalString(value.model)) return null;
	if (
		value.tools !== undefined &&
		(!Array.isArray(value.tools) || !value.tools.every((tool) => typeof tool === "string"))
	)
		return null;
	if (typeof value.sessionDir !== "string" || !path.isAbsolute(value.sessionDir)) return null;
	if (!isOptionalString(value.sessionFile)) return null;
	if (!isStringMap(value.metadata)) return null;
	if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) return null;
	if (!isOptionalString(value.startedAt) || !isOptionalString(value.endedAt)) return null;
	if (!isOptionalString(value.worktreePath) || !isOptionalString(value.worktreeBranch)) return null;
	if (!isOptionalString(value.cleanupError) || !isOptionalString(value.error)) return null;
	if (value.pid !== undefined && (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0))
		return null;
	if (!isOptionalString(value.processStartToken)) return null;
	if ((value.pid === undefined) !== (value.processStartToken === undefined)) return null;
	if (value.exitCode !== undefined && (typeof value.exitCode !== "number" || !Number.isInteger(value.exitCode)))
		return null;
	if (typeof value.notified !== "boolean") return null;
	if (!isIdentifier(value.lifecycleEventId)) return null;
	return {
		type: "agent",
		agentId: value.agentId,
		runId: value.runId,
		task: value.task,
		mode: value.mode,
		status: value.status,
		cwd: value.cwd,
		name: value.name,
		source: value.source,
		filePath: value.filePath,
		isolation: value.isolation,
		description: value.description,
		displayName: value.displayName,
		color: value.color,
		model: value.model,
		tools: value.tools === undefined ? undefined : [...value.tools],
		sessionDir: value.sessionDir,
		sessionFile: value.sessionFile,
		metadata: { ...value.metadata },
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		startedAt: value.startedAt,
		endedAt: value.endedAt,
		worktreePath: value.worktreePath,
		worktreeBranch: value.worktreeBranch,
		cleanupError: value.cleanupError,
		pid: value.pid,
		processStartToken: value.processStartToken,
		exitCode: value.exitCode,
		error: value.error,
		notified: value.notified,
		lifecycleEventId: value.lifecycleEventId,
	};
}

function parseConcurrencyLine(value: Record<string, unknown>): ConcurrencyLine | null {
	const { value: limit, from } = value;
	if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) return null;
	if (typeof from !== "string" || !from.trim()) return null;
	return { type: "concurrency", value: limit, from };
}

function parseNoteLine(value: Record<string, unknown>): NoteLine | null {
	const { seq, to, from, text, timestamp } = value;
	if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
	if (typeof to !== "string" || !to.trim()) return null;
	if (typeof from !== "string" || !from.trim()) return null;
	if (typeof text !== "string") return null;
	if (!isTimestamp(timestamp)) return null;
	return { type: "note", seq, to, from, text, timestamp };
}

/** Parse one JSONL line; malformed and half-written lines yield null. */
export function parseSharedLine(line: string): SharedLine | null {
	if (line.trim() === "") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isObject(parsed)) return null;
	switch (parsed.type) {
		case "help":
			return parseHelpLine(parsed);
		case "session":
			return parseSessionLine(parsed);
		case "agent":
			return parseAgentLine(parsed);
		case "note":
			return parseNoteLine(parsed);
		case "concurrency":
			return parseConcurrencyLine(parsed);
		default:
			return null;
	}
}

/** Read every valid line in file order; a missing file is an empty log. */
export function readSharedLines(filePath: string): SharedLine[] {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const lines: SharedLine[] = [];
	for (const line of content.split("\n")) {
		const parsed = parseSharedLine(line);
		if (parsed !== null) lines.push(parsed);
	}
	return lines;
}

/**
 * Current truth per agent: the latest `agent` line for each agentId. Earlier
 * lines are history and stay readable in the file.
 */
export function latestAgentLines(lines: readonly SharedLine[]): Map<string, AgentLine> {
	const latest = new Map<string, AgentLine>();
	for (const line of lines) {
		if (line.type === "agent") latest.set(line.agentId, line);
	}
	return latest;
}

/** Latest concurrency line appended by the given parent session, if any. */
export function latestConcurrency(lines: readonly SharedLine[], parentSessionId: string): ConcurrencyLine | undefined {
	let latest: ConcurrencyLine | undefined;
	for (const line of lines) {
		if (line.type === "concurrency" && line.from === parentSessionId) latest = line;
	}
	return latest;
}

/** All note lines, in file order. */
export function notesFromLines(lines: readonly SharedLine[]): NoteLine[] {
	return lines.filter((line): line is NoteLine => line.type === "note");
}

/** Largest note seq in the file, 0 when there are none. */
export function maxNoteSeq(lines: readonly SharedLine[]): number {
	let max = 0;
	for (const line of lines) {
		if (line.type === "note" && line.seq > max) max = line.seq;
	}
	return max;
}

/** Append one line as JSONL. Creates the directory on demand. */
export function appendLine(filePath: string, line: SharedLine): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, "utf8");
}

/**
 * Create the shared file with its permanent first lines (help, then session
 * identity) when it does not exist yet. Idempotent: an existing file is left
 * untouched, so reloads never duplicate the preamble.
 */
export function ensureSharedFile(filePath: string, session: SessionLine): void {
	if (fs.existsSync(filePath)) return;
	appendLine(filePath, { type: "help", text: SHARED_HELP_TEXT });
	appendLine(filePath, session);
}

/**
 * Append one note with the next seq derived from the file itself, so
 * concurrent writers keep seqs monotonic without shared state.
 */
export function appendNoteLine(filePath: string, draft: NoteDraft): NoteLine {
	const note: NoteLine = {
		type: "note",
		seq: maxNoteSeq(readSharedLines(filePath)) + 1,
		to: draft.to,
		from: draft.from,
		text: draft.text,
		timestamp: draft.timestamp ?? new Date().toISOString(),
	};
	appendLine(filePath, note);
	return note;
}

/** Minimal handle the watcher needs; keeps the watch source replaceable in tests. */
export interface SharedWatchHandle {
	on(event: "error", listener: (error: Error) => void): unknown;
	close(): void;
}

/**
 * Opens a watch source for `dirPath` and calls `onChange` whenever anything in
 * it may have changed. Watching the directory (not the file) is deliberate:
 * the shared file may not exist yet when the watcher starts, and its lines
 * are appended, never rewritten.
 */
export type SharedWatchFactory = (dirPath: string, onChange: () => void) => SharedWatchHandle;

export interface SharedWatcherOptions {
	/** Absolute path of the shared file. Missing files are treated as empty. */
	filePath: string;
	/**
	 * Receives every new valid line in file order. The return value is owned
	 * by the caller; the watcher ignores it.
	 */
	consume: (line: SharedLine) => boolean;
	/**
	 * Start the cursor after the last complete line instead of at byte zero.
	 * Notes are a live-only channel: reloads never replay old lines, and child
	 * sessions never replay notes written before their own launch.
	 */
	startAtEnd?: boolean;
	/**
	 * Called once when the watch source reports an error; the watcher then
	 * stops. There is no mtime-polling fallback by design: delivery degrades
	 * to "read the file yourself".
	 */
	onLost?: (error: Error) => void;
	/** Watch source override, for tests. Defaults to `fs.watch` on the directory. */
	watch?: SharedWatchFactory;
}

const NEWLINE = 0x0a;
const READ_CHUNK_BYTES = 64 * 1024;

function watchDirectory(dirPath: string, onChange: () => void): SharedWatchHandle {
	const watcher = fs.watch(dirPath, () => onChange());
	return {
		on(event, listener) {
			watcher.on(event, listener);
			return watcher;
		},
		close() {
			watcher.close();
		},
	};
}

/**
 * Event-driven tail of the shared file: delivers appended lines to `consume`.
 * The cursor always stops at the end of the last complete line, so a line a
 * writer has not finished yet is delivered once later, in full. When the
 * watch source errors, the watcher calls `onLost` and stops; it never falls
 * back to polling. Consumers keep working by reading the file directly.
 */
export class SharedWatcher {
	private readonly filePath: string;
	private readonly dirPath: string;
	private readonly consume: (line: SharedLine) => boolean;
	private readonly onLost: ((error: Error) => void) | undefined;
	private readonly startAtEnd: boolean;
	private readonly watch: SharedWatchFactory;
	private handle: SharedWatchHandle | null = null;
	private cursor = 0;
	private stopped = false;

	constructor(options: SharedWatcherOptions) {
		this.filePath = options.filePath;
		this.dirPath = path.dirname(options.filePath);
		this.consume = options.consume;
		this.onLost = options.onLost;
		this.startAtEnd = options.startAtEnd ?? false;
		this.watch = options.watch ?? watchDirectory;
	}

	/** Begin watching. Idempotent; a stopped watcher stays stopped. */
	start(): void {
		if (this.handle !== null || this.stopped) return;
		fs.mkdirSync(this.dirPath, { recursive: true });
		this.cursor = this.startAtEnd ? this.endOffset() : 0;
		const handle = this.watch(this.dirPath, () => this.drain());
		handle.on("error", (error) => this.lose(error));
		this.handle = handle;
		// Without startAtEnd the caller asked for the backlog as well, so deliver
		// what is already on disk instead of waiting for the next write event.
		if (!this.startAtEnd) this.drain();
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		const handle = this.handle;
		this.handle = null;
		handle?.close();
	}

	/** Cursor position for `startAtEnd`: just past the last complete line. */
	private endOffset(): number {
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		try {
			return readCompleteEnd(fd, fs.fstatSync(fd).size);
		} finally {
			fs.closeSync(fd);
		}
	}

	private lose(error: Error): void {
		if (this.stopped) return;
		this.stopped = true;
		const handle = this.handle;
		this.handle = null;
		handle?.close();
		this.onLost?.(error);
	}

	private drain(): void {
		if (this.stopped) return;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch (error) {
			// The directory is watched before the file exists; nothing to read yet.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		try {
			const { size } = fs.fstatSync(fd);
			// A replace/truncate restarts the stream instead of leaving a stale cursor.
			if (size < this.cursor) this.cursor = 0;
			if (size === this.cursor) return;
			const chunk = readRange(fd, this.cursor, size);
			const newline = chunk.lastIndexOf(NEWLINE);
			// Only a partial line so far: keep the cursor and wait for the rest.
			if (newline < 0) return;
			const complete = chunk.subarray(0, newline + 1);
			// Advance before delivering: `consume` may append lines itself, and a
			// re-entrant drain must not deliver the same bytes twice.
			this.cursor += complete.length;
			for (const text of complete.toString("utf8").split("\n")) {
				const line = parseSharedLine(text);
				if (line === null) continue;
				this.consume(line);
				if (this.stopped) return;
			}
		} finally {
			fs.closeSync(fd);
		}
	}
}

/** Offset of the last `\n` strictly before `before`, or -1. Scans backwards in chunks. */
function findLastNewline(fd: number, before: number): number {
	let end = before;
	while (end > 0) {
		const start = Math.max(0, end - READ_CHUNK_BYTES);
		const buffer = Buffer.alloc(end - start);
		const read = fs.readSync(fd, buffer, 0, buffer.length, start);
		const index = buffer.subarray(0, read).lastIndexOf(NEWLINE);
		if (index >= 0) return start + index;
		end = start;
	}
	return -1;
}

function readRange(fd: number, start: number, end: number): Buffer {
	const buffer = Buffer.alloc(end - start);
	const read = fs.readSync(fd, buffer, 0, buffer.length, start);
	return buffer.subarray(0, read);
}

/** Offset just past the last complete (newline-terminated) line, 0 when none. */
function readCompleteEnd(fd: number, size: number): number {
	const newline = findLastNewline(fd, size);
	return newline < 0 ? 0 : newline + 1;
}
