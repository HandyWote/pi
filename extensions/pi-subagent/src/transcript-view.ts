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

/**
 * Whether `fileName` is a session file for `sessionId`. Real pi names session
 * files `<timestamp>_<sessionId>.jsonl`; fixtures use `<sessionId>.jsonl`.
 */
export function isSessionFile(fileName: string, sessionId: string): boolean {
	if (!fileName.endsWith(SESSION_FILE_SUFFIX)) return false;
	const stem = fileName.slice(0, -SESSION_FILE_SUFFIX.length);
	return stem === sessionId || stem.endsWith(`_${sessionId}`);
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
	const matches = entries.filter((name) => isSessionFile(name, sessionId)).sort();
	const exact = `${sessionId}${SESSION_FILE_SUFFIX}`;
	const name = matches.includes(exact) ? exact : matches.at(-1);
	return name === undefined ? undefined : path.join(sessionDir, name);
}

/**
 * Incremental reader over one session file. Each `read` parses only the bytes
 * appended since the previous call, so the detail view can poll cheaply.
 * Returned item lists are append-only snapshots; callers must not mutate them.
 */
export class TranscriptReader {
	private filePath: string | undefined;
	private offset = 0;
	private items: TranscriptItem[] = [];

	/** Drop the cursor and cached items (e.g. when the detail view closes). */
	reset(): void {
		this.filePath = undefined;
		this.offset = 0;
		this.items = [];
	}

	/** Items in `filePath`, including everything read on earlier calls. */
	read(filePath: string): TranscriptItem[] {
		if (filePath !== this.filePath) {
			this.reset();
			this.filePath = filePath;
		}
		let fd: number;
		try {
			fd = fs.openSync(filePath, "r");
		} catch {
			// The file may not exist yet; the caller retries on the next tick.
			return this.items;
		}
		try {
			const { size } = fs.fstatSync(fd);
			// A replace/truncate restarts the stream instead of leaving a stale cursor.
			if (size < this.offset) {
				this.offset = 0;
				this.items = [];
			}
			if (size === this.offset) return this.items;
			const buffer = Buffer.alloc(size - this.offset);
			const read = fs.readSync(fd, buffer, 0, buffer.length, this.offset);
			const newline = buffer.subarray(0, read).lastIndexOf(NEWLINE);
			// Only a partial line so far: keep the cursor and wait for the rest.
			if (newline < 0) return this.items;
			const complete = buffer.subarray(0, newline + 1);
			this.offset += complete.length;
			const parsed: TranscriptItem[] = [];
			for (const line of complete.toString("utf8").split("\n")) {
				const found = parseLine(line);
				if (found.length > 0) parsed.push(...found);
			}
			if (parsed.length > 0) this.items = this.items.concat(parsed);
			return this.items;
		} finally {
			fs.closeSync(fd);
		}
	}
}
