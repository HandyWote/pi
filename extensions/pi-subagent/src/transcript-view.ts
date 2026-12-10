import * as fs from "node:fs";
import * as path from "node:path";

/**
 * JSONL session-file parsing for the subagent detail view.
 *
 * The detail view reads the child session file directly instead of keeping an
 * in-memory copy. Real pi writes one entry per line (`type: "message"` with a
 * `message` field); the manager's stdout stream uses `message_end` /
 * `tool_result_end` for the same content, and both shapes are accepted here.
 * Only assistant and toolResult messages carry renderable content; every other
 * entry (session header, model changes, usage, `agent_settled`, malformed
 * JSON, ...) is ignored as noise.
 */

/** Maximum visible width of a rendered tool-call summary line. */
const MAX_ARG_SUMMARY = 80;
/** Maximum visible width of a rendered tool-result summary line. */
const MAX_RESULT_SUMMARY = 100;

export interface TranscriptTextItem {
	kind: "text";
	text: string;
	timestamp: number;
}

export interface TranscriptToolCallItem {
	kind: "toolCall";
	name: string;
	summary: string;
	argsJson: string;
	timestamp: number;
}

export interface TranscriptToolResultItem {
	kind: "toolResult";
	summary: string;
	isError: boolean;
	timestamp: number;
}

export type TranscriptItem = TranscriptTextItem | TranscriptToolCallItem | TranscriptToolResultItem;

export interface ToolResultSummary {
	summary: string;
	isError: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** Flatten a multi-line value to a single line and cap its visible length. */
function flatten(value: string, limit: number): string {
	const singleLine = value.replace(/\s*\n\s*/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, Math.max(0, limit - 3))}...`;
}

function stringifyArguments(args: unknown): string {
	if (args === undefined || args === null) return "{}";
	if (typeof args === "string") return args;
	try {
		const json = JSON.stringify(args);
		return json === undefined ? "{}" : json;
	} catch {
		return "{}";
	}
}

/**
 * Short one-line summary of tool call arguments per well-known tool, falling
 * back to compact JSON. Length-capped to a single line (~80 visible chars).
 */
export function summarizeToolArguments(name: string, argsJson: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(argsJson);
	} catch {
		return flatten(argsJson, MAX_ARG_SUMMARY);
	}
	if (typeof parsed === "string") return flatten(parsed, MAX_ARG_SUMMARY);
	if (!isObject(parsed)) return flatten(argsJson, MAX_ARG_SUMMARY);
	const command = asString(parsed.command);
	if (name === "bash" && command) return flatten(command, MAX_ARG_SUMMARY);
	const filePath = asString(parsed.path) ?? asString(parsed.file_path);
	if ((name === "read" || name === "write" || name === "edit") && filePath) return flatten(filePath, MAX_ARG_SUMMARY);
	const pattern = asString(parsed.pattern) ?? asString(parsed.query);
	if ((name === "grep" || name === "rg") && pattern) return flatten(pattern, MAX_ARG_SUMMARY);
	if (name === "agent_start") {
		const tasks = parsed.tasks;
		if (Array.isArray(tasks)) {
			if (tasks.length === 1 && isObject(tasks[0])) {
				const agent = asString(tasks[0].agent);
				if (agent) return flatten(agent, MAX_ARG_SUMMARY);
			}
			if (tasks.length > 1) return `${tasks.length} agents`;
		} else {
			const agent = asString(parsed.agent);
			if (agent) return flatten(agent, MAX_ARG_SUMMARY);
		}
	}
	return flatten(argsJson, MAX_ARG_SUMMARY);
}

function firstTextBlock(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	for (const part of content) {
		if (isObject(part) && part.type === "text") {
			const text = asString(part.text);
			if (text?.trim()) return text;
		}
	}
	return "";
}

/**
 * Flatten the first text block of a tool result to a single line and cap its
 * visible length (~100 chars), carrying the error flag through.
 */
export function summarizeToolResult(content: unknown, isError = false): ToolResultSummary {
	return { summary: flatten(firstTextBlock(content), MAX_RESULT_SUMMARY), isError };
}

function parseMessage(message: unknown): TranscriptItem[] {
	if (!isObject(message)) return [];
	const role = message.role;
	if (role !== "assistant" && role !== "toolResult") return [];
	const timestamp = asNumber(message.timestamp) ?? Date.now();
	if (role === "toolResult") {
		const result = summarizeToolResult(message.content, message.isError === true);
		return [{ kind: "toolResult", summary: result.summary, isError: result.isError, timestamp }];
	}
	const items: TranscriptItem[] = [];
	const content = message.content;
	if (typeof content === "string") {
		if (content.trim()) items.push({ kind: "text", text: content, timestamp });
		return items;
	}
	if (!Array.isArray(content)) return items;
	for (const part of content) {
		if (!isObject(part)) continue;
		if (part.type === "text") {
			const text = asString(part.text);
			if (text?.trim()) items.push({ kind: "text", text, timestamp });
		} else if (part.type === "toolCall") {
			const name = asString(part.name);
			if (!name) continue;
			const argsJson = stringifyArguments(part.arguments);
			items.push({
				kind: "toolCall",
				name,
				summary: summarizeToolArguments(name, argsJson),
				argsJson,
				timestamp,
			});
		}
	}
	return items;
}

function parseToolResultEnd(message: unknown): TranscriptItem[] {
	if (!isObject(message)) return [];
	const timestamp = asNumber(message.timestamp) ?? Date.now();
	const result = summarizeToolResult(message.content, message.isError === true);
	return [{ kind: "toolResult", summary: result.summary, isError: result.isError, timestamp }];
}

function parseLine(line: string): TranscriptItem[] {
	const trimmed = line.trim();
	if (!trimmed) return [];
	let entry: unknown;
	try {
		entry = JSON.parse(trimmed);
	} catch {
		return [];
	}
	if (!isObject(entry)) return [];
	// Session files persist `type: "message"`; the child's stdout stream uses
	// `message_end`. Both carry the same `message` payload.
	if (entry.type === "message" || entry.type === "message_end") return parseMessage(entry.message);
	if (entry.type === "tool_result_end") return parseToolResultEnd(entry.message);
	return [];
}

const SESSION_FILE_SUFFIX = ".jsonl";
const NEWLINE = 0x0a;
/** Minimum wall time between cached statistics re-reads for one session file. */
const STATS_REFRESH_MS = 500;

/**
 * Whether `fileName` is a session file for `sessionId`. Real pi names session
 * files `<timestamp>_<sessionId>.jsonl`; fixtures use `<sessionId>.jsonl`.
 */
export function isSessionFile(fileName: string, sessionId: string): boolean {
	if (!fileName.endsWith(SESSION_FILE_SUFFIX)) return false;
	const stem = fileName.slice(0, -SESSION_FILE_SUFFIX.length);
	return stem === sessionId || stem.endsWith(`_${sessionId}`);
}

/** Newest session file name for `sessionId` among directory `entries`. */
function pickSessionFile(entries: readonly string[], sessionId: string): string | undefined {
	const matches = entries.filter((name) => isSessionFile(name, sessionId)).sort();
	const exact = `${sessionId}${SESSION_FILE_SUFFIX}`;
	return matches.includes(exact) ? exact : matches.at(-1);
}

/**
 * Locate the child session file inside its session directory: the exact
 * `<sessionId>.jsonl` when present, otherwise the newest timestamped match.
 * Missing or unreadable directories yield `undefined`.
 */
export async function findSessionFile(sessionDir: string, sessionId: string): Promise<string | undefined> {
	let entries: string[];
	try {
		entries = await fs.promises.readdir(sessionDir);
	} catch {
		return undefined;
	}
	const name = pickSessionFile(entries, sessionId);
	return name === undefined ? undefined : path.join(sessionDir, name);
}

/**
 * Synchronous `findSessionFile` for the render path: panel rows are recomputed
 * on every frame and cannot await a directory read.
 */
export function findSessionFileSync(sessionDir: string, sessionId: string): string | undefined {
	let entries: string[];
	try {
		entries = fs.readdirSync(sessionDir);
	} catch {
		return undefined;
	}
	const name = pickSessionFile(entries, sessionId);
	return name === undefined ? undefined : path.join(sessionDir, name);
}

interface CursorRead {
	lines: string[];
	/** Set when the previous stream no longer applies (new path or truncated file). */
	restarted: boolean;
}

/**
 * Byte cursor over a growing JSONL file. Each `read` yields only the complete
 * lines appended since the previous call, so pollers pay for new bytes only.
 * A partial trailing line stays buffered until its newline arrives.
 */
class LineCursor {
	private filePath: string | undefined;
	private offset = 0;

	reset(): void {
		this.filePath = undefined;
		this.offset = 0;
	}

	read(filePath: string): CursorRead {
		let restarted = false;
		if (filePath !== this.filePath) {
			this.reset();
			this.filePath = filePath;
			restarted = true;
		}
		let fd: number;
		try {
			fd = fs.openSync(filePath, "r");
		} catch {
			// The file may not exist yet; the caller retries on the next tick.
			return { lines: [], restarted };
		}
		try {
			const { size } = fs.fstatSync(fd);
			// A replace/truncate restarts the stream instead of leaving a stale cursor.
			if (size < this.offset) {
				this.offset = 0;
				restarted = true;
			}
			if (size === this.offset) return { lines: [], restarted };
			const buffer = Buffer.alloc(size - this.offset);
			const read = fs.readSync(fd, buffer, 0, buffer.length, this.offset);
			const newline = buffer.subarray(0, read).lastIndexOf(NEWLINE);
			// Only a partial line so far: keep the cursor and wait for the rest.
			if (newline < 0) return { lines: [], restarted };
			const complete = buffer.subarray(0, newline + 1);
			this.offset += complete.length;
			return { lines: complete.toString("utf8").split("\n"), restarted };
		} finally {
			fs.closeSync(fd);
		}
	}
}

/**
 * Incremental reader over one session file. Each `read` parses only the bytes
 * appended since the previous call, so the detail view can poll cheaply.
 * Returned item lists are append-only snapshots; callers must not mutate them.
 */
export class TranscriptReader {
	private cursor = new LineCursor();
	private items: TranscriptItem[] = [];

	/** Drop the cursor and cached items (e.g. when the detail view closes). */
	reset(): void {
		this.cursor.reset();
		this.items = [];
	}

	/** Items in `filePath`, including everything read on earlier calls. */
	read(filePath: string): TranscriptItem[] {
		const { lines, restarted } = this.cursor.read(filePath);
		if (restarted) this.items = [];
		const parsed: TranscriptItem[] = [];
		for (const line of lines) {
			const found = parseLine(line);
			if (found.length > 0) parsed.push(...found);
		}
		if (parsed.length > 0) this.items = this.items.concat(parsed);
		return this.items;
	}
}

/** Aggregate numbers the TUI shows for an agent, derived from its session file. */
export interface SessionStats {
	/** Sum of `usage.input + usage.output` across assistant messages. */
	tokens: number;
	/** Number of `toolCall` content parts across assistant messages. */
	toolCount: number;
	/** Text of the most recent non-empty assistant text block. */
	lastText: string;
}

export function emptySessionStats(): SessionStats {
	return { tokens: 0, toolCount: 0, lastText: "" };
}

/** Fold one session line into `stats`; non-assistant and malformed lines are noise. */
function addLineStats(stats: SessionStats, line: string): void {
	const trimmed = line.trim();
	if (!trimmed) return;
	let entry: unknown;
	try {
		entry = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!isObject(entry)) return;
	if (entry.type !== "message" && entry.type !== "message_end") return;
	const message = entry.message;
	if (!isObject(message) || message.role !== "assistant") return;
	const usage = message.usage;
	if (isObject(usage)) stats.tokens += (asNumber(usage.input) ?? 0) + (asNumber(usage.output) ?? 0);
	const content = message.content;
	if (typeof content === "string") {
		if (content.trim()) stats.lastText = content;
		return;
	}
	if (!Array.isArray(content)) return;
	let text = "";
	for (const part of content) {
		if (!isObject(part)) continue;
		if (part.type === "toolCall") stats.toolCount++;
		else if (part.type === "text") {
			const value = asString(part.text);
			if (value?.trim()) text = value;
		}
	}
	if (text) stats.lastText = text;
}

/**
 * Incremental statistics over one session file, sharing the `TranscriptReader`
 * cursor discipline: repeated reads cost only the appended bytes. Snapshots are
 * copy-on-change, so an unchanged read returns the identical object.
 */
export class SessionStatsReader {
	private cursor = new LineCursor();
	private stats: SessionStats = emptySessionStats();

	reset(): void {
		this.cursor.reset();
		this.stats = emptySessionStats();
	}

	read(filePath: string): SessionStats {
		const { lines, restarted } = this.cursor.read(filePath);
		if (restarted) this.stats = emptySessionStats();
		if (lines.length === 0) return this.stats;
		const next: SessionStats = { ...this.stats };
		for (const line of lines) addLineStats(next, line);
		this.stats = next;
		return next;
	}
}

interface StatsCacheEntry {
	reader: SessionStatsReader;
	stats: SessionStats;
	size: number;
	readAt: number;
}

// The panel re-reads statistics on every frame; one entry per session file keeps
// that cheap without holding more than the current run's files.
const statsCache = new Map<string, StatsCacheEntry>();

/**
 * Statistics for `filePath`, re-read at most every ~500ms and only when the file
 * size changed. `undefined` means no session file yet, which reads as all-zero
 * stats for the TUI. Safe to call from the render path.
 */
export function sessionFileStats(filePath: string | undefined, now = Date.now()): SessionStats {
	if (!filePath) return emptySessionStats();
	let size: number;
	try {
		size = fs.statSync(filePath).size;
	} catch {
		statsCache.delete(filePath);
		return emptySessionStats();
	}
	const cached = statsCache.get(filePath);
	if (cached && cached.size === size && now - cached.readAt < STATS_REFRESH_MS) return cached.stats;
	const reader = cached?.reader ?? new SessionStatsReader();
	const stats = reader.read(filePath);
	statsCache.set(filePath, { reader, stats, size, readAt: now });
	return stats;
}

/**
 * One-shot statistics read for callers that need current numbers (the `/agents`
 * command). `undefined` means the session file does not exist yet, so callers
 * can omit the derived lines instead of printing zeros.
 */
export function readSessionStats(filePath: string): SessionStats | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	return new SessionStatsReader().read(filePath);
}
