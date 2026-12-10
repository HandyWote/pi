import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	findSessionFile,
	isSessionFile,
	summarizeToolArguments,
	summarizeToolResult,
	type TranscriptItem,
	TranscriptReader,
} from "../src/transcript-view.ts";

const tempDirs: string[] = [];

function temporaryDirectory(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-transcript-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** One real-pi session entry (`type: "message"`), as written to the child session file. */
function sessionEntry(message: Record<string, unknown>, timestamp = 1000): string {
	return `${JSON.stringify({
		type: "message",
		id: `entry-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message,
	})}\n`;
}

function assistantEntry(content: unknown, timestamp = 1000): string {
	return sessionEntry({ role: "assistant", content, timestamp }, timestamp);
}

/** One provider-stream event, as the manager receives it on the child's stdout. */
function assistantEvent(content: unknown, timestamp = 1000): string {
	return `${JSON.stringify({
		type: "message_end",
		message: { role: "assistant", content, usage: { totalTokens: 1 }, timestamp },
	})}\n`;
}

describe("summarizeToolArguments", () => {
	it("summarizes bash by its first command line and flattens multi-line commands", () => {
		expect(summarizeToolArguments("bash", JSON.stringify({ command: "echo hello\nworld" }))).toBe("echo hello world");
	});

	it("summarizes read/write/edit by path", () => {
		expect(summarizeToolArguments("read", JSON.stringify({ path: "src/main.ts" }))).toBe("src/main.ts");
		expect(summarizeToolArguments("write", JSON.stringify({ file_path: "docs/api.md" }))).toBe("docs/api.md");
		expect(summarizeToolArguments("edit", JSON.stringify({ path: "lib/util.ts", edits: [] }))).toBe("lib/util.ts");
	});

	it("summarizes grep/rg by pattern", () => {
		expect(summarizeToolArguments("grep", JSON.stringify({ pattern: "TODO" }))).toBe("TODO");
		expect(summarizeToolArguments("rg", JSON.stringify({ query: "async" }))).toBe("async");
	});

	it("summarizes agent_start by the agent name or task count", () => {
		expect(summarizeToolArguments("agent_start", JSON.stringify({ agent: "worker" }))).toBe("worker");
		expect(summarizeToolArguments("agent_start", JSON.stringify({ tasks: [{ agent: "explore" }] }))).toBe("explore");
		expect(summarizeToolArguments("agent_start", JSON.stringify({ tasks: [{ agent: "a" }, { agent: "b" }] }))).toBe(
			"2 agents",
		);
	});

	it("falls back to compact JSON and truncates to ~80 visible chars", () => {
		const long = "x".repeat(200);
		const summary = summarizeToolArguments("custom", JSON.stringify({ value: long }));
		expect(summary.length).toBeLessThanOrEqual(80);
		expect(summary.endsWith("...")).toBe(true);
		expect(summary).toContain(long.slice(0, 40));
	});

	it("flattens string arguments before truncating", () => {
		expect(summarizeToolArguments("bash", JSON.stringify("raw string"))).toBe("raw string");
		expect(summarizeToolArguments("bash", JSON.stringify("x".repeat(200)))).toBe(`${"x".repeat(77)}...`);
	});
});

describe("summarizeToolResult", () => {
	it("flattens the first text block and truncates to ~100 chars", () => {
		const long = "y".repeat(250);
		const result = summarizeToolResult([{ type: "text", text: `line1\n${long}` }]);
		expect(result.summary.length).toBeLessThanOrEqual(100);
		expect(result.summary.startsWith("line1")).toBe(true);
		expect(result.summary.endsWith("...")).toBe(true);
		expect(result.isError).toBe(false);
	});

	it("carries the error flag through", () => {
		expect(summarizeToolResult("boom", true).isError).toBe(true);
		expect(summarizeToolResult("fine", false).isError).toBe(false);
	});

	it("handles string content and empty content", () => {
		expect(summarizeToolResult("plain text").summary).toBe("plain text");
		expect(summarizeToolResult([]).summary).toBe("");
	});
});

describe("isSessionFile", () => {
	it("accepts both real-pi and fixture session file names", () => {
		expect(isSessionFile("agent-1.jsonl", "agent-1")).toBe(true);
		expect(isSessionFile("2026-01-02T03-04-05_agent-1.jsonl", "agent-1")).toBe(true);
		expect(isSessionFile("agent-10.jsonl", "agent-1")).toBe(false);
		expect(isSessionFile("agent-1.json", "agent-1")).toBe(false);
	});
});

describe("findSessionFile", () => {
	it("prefers the exact <sessionId>.jsonl name", async () => {
		const dir = temporaryDirectory();
		fs.writeFileSync(path.join(dir, "2026-01-02T03-04-05_agent-1.jsonl"), "");
		fs.writeFileSync(path.join(dir, "agent-1.jsonl"), "");
		expect(await findSessionFile(dir, "agent-1")).toBe(path.join(dir, "agent-1.jsonl"));
	});

	it("finds the timestamped name when that is all real pi wrote", async () => {
		const dir = temporaryDirectory();
		fs.writeFileSync(path.join(dir, "2026-01-02T03-04-05_agent-1.jsonl"), "");
		expect(await findSessionFile(dir, "agent-1")).toBe(path.join(dir, "2026-01-02T03-04-05_agent-1.jsonl"));
	});

	it("returns undefined for missing directories and unrelated files", async () => {
		const dir = temporaryDirectory();
		fs.writeFileSync(path.join(dir, "other.jsonl"), "");
		expect(await findSessionFile(dir, "agent-1")).toBeUndefined();
		expect(await findSessionFile(path.join(dir, "missing"), "agent-1")).toBeUndefined();
	});
});

describe("TranscriptReader", () => {
	function write(dir: string, name: string, content: string): string {
		const filePath = path.join(dir, name);
		fs.writeFileSync(filePath, content);
		return filePath;
	}

	it("parses assistant text, tool calls, and tool results from session entries", () => {
		const dir = temporaryDirectory();
		const filePath = write(
			dir,
			"agent-1.jsonl",
			[
				`${JSON.stringify({ type: "session", version: 2, id: "agent-1", timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
				assistantEntry([{ type: "text", text: "Hello there" }], 111),
				assistantEntry(
					[
						{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
						{ type: "text", text: "Running tests" },
					],
					222,
				),
				sessionEntry(
					{
						role: "toolResult",
						content: [{ type: "text", text: "All tests passed" }],
						isError: false,
						timestamp: 333,
					},
					333,
				),
			].join(""),
		);
		expect(new TranscriptReader().read(filePath)).toEqual([
			{ kind: "text", text: "Hello there", timestamp: 111 },
			{ kind: "toolCall", name: "bash", summary: "npm test", argsJson: '{"command":"npm test"}', timestamp: 222 },
			{ kind: "text", text: "Running tests", timestamp: 222 },
			{ kind: "toolResult", summary: "All tests passed", isError: false, timestamp: 333 },
		]);
	});

	it("parses stdout-style message_end and tool_result_end events", () => {
		const dir = temporaryDirectory();
		const filePath = write(
			dir,
			"agent-1.jsonl",
			assistantEvent([{ type: "text", text: "streamed" }], 5) +
				`${JSON.stringify({
					type: "tool_result_end",
					message: {
						role: "toolResult",
						content: [{ type: "text", text: "Command failed" }],
						isError: true,
						timestamp: 55,
					},
				})}\n`,
		);
		expect(new TranscriptReader().read(filePath)).toEqual([
			{ kind: "text", text: "streamed", timestamp: 5 },
			{ kind: "toolResult", summary: "Command failed", isError: true, timestamp: 55 },
		]);
	});

	it("ignores noise entries: header, usage, agent_settled, non-assistant roles, malformed JSON", () => {
		const dir = temporaryDirectory();
		const filePath = write(
			dir,
			"agent-1.jsonl",
			JSON.stringify({ type: "session", id: "s1" }) +
				"\n" +
				JSON.stringify({ type: "usage", usage: {} }) +
				"\n" +
				JSON.stringify({ type: "agent_settled" }) +
				"\n" +
				sessionEntry({ role: "user", content: "a prompt", timestamp: 1 }) +
				sessionEntry({ role: "custom", content: "noise", timestamp: 2 }) +
				"this is not json\n" +
				assistantEntry([{ type: "text", text: "real" }], 3),
		);
		expect(new TranscriptReader().read(filePath)).toEqual([{ kind: "text", text: "real", timestamp: 3 }]);
	});

	it("parses incrementally as the session file grows", () => {
		const dir = temporaryDirectory();
		const filePath = write(dir, "agent-1.jsonl", assistantEntry([{ type: "text", text: "first" }], 10));
		const reader = new TranscriptReader();
		expect(reader.read(filePath)).toEqual([{ kind: "text", text: "first", timestamp: 10 }]);

		fs.appendFileSync(filePath, assistantEntry([{ type: "text", text: "second" }], 20));
		expect(reader.read(filePath)).toEqual([
			{ kind: "text", text: "first", timestamp: 10 },
			{ kind: "text", text: "second", timestamp: 20 },
		]);
	});

	it("serves a stable snapshot when no new bytes arrived", () => {
		const dir = temporaryDirectory();
		const filePath = write(dir, "agent-1.jsonl", assistantEntry([{ type: "text", text: "A" }], 1));
		const reader = new TranscriptReader();
		const first = reader.read(filePath);
		expect(first).toEqual([{ kind: "text", text: "A", timestamp: 1 }]);
		expect(reader.read(filePath)).toBe(first);
	});

	it("waits for a complete line before parsing it", () => {
		const dir = temporaryDirectory();
		const filePath = write(dir, "agent-1.jsonl", "");
		const reader = new TranscriptReader();
		const line = assistantEntry([{ type: "text", text: "eventually" }], 7);
		const cut = line.length - 10;
		fs.appendFileSync(filePath, line.slice(0, cut));

		expect(reader.read(filePath)).toEqual([]);
		fs.appendFileSync(filePath, line.slice(cut));
		expect(reader.read(filePath)).toEqual([{ kind: "text", text: "eventually", timestamp: 7 }]);
	});

	it("restarts when the file is truncated", () => {
		const dir = temporaryDirectory();
		const filePath = write(dir, "agent-1.jsonl", assistantEntry([{ type: "text", text: "old content" }], 1));
		const reader = new TranscriptReader();
		expect(reader.read(filePath)).toHaveLength(1);

		fs.writeFileSync(filePath, assistantEntry([{ type: "text", text: "n" }], 2));
		expect(reader.read(filePath)).toEqual([{ kind: "text", text: "n", timestamp: 2 }]);
	});

	it("keeps reading isolated per file and resets on demand", () => {
		const dir = temporaryDirectory();
		const first = write(dir, "agent-1.jsonl", assistantEntry([{ type: "text", text: "one" }], 1));
		const second = write(dir, "agent-2.jsonl", assistantEntry([{ type: "text", text: "two" }], 2));
		const reader = new TranscriptReader();

		expect(reader.read(first)).toEqual([{ kind: "text", text: "one", timestamp: 1 }]);
		expect(reader.read(second)).toEqual([{ kind: "text", text: "two", timestamp: 2 }]);

		reader.reset();
		expect(reader.read(first)).toEqual([{ kind: "text", text: "one", timestamp: 1 }]);
	});

	it("returns items unchanged for a missing file and parses it once it appears", () => {
		const dir = temporaryDirectory();
		const filePath = path.join(dir, "agent-1.jsonl");
		const reader = new TranscriptReader();
		const missing = reader.read(filePath);
		expect(missing).toEqual([]);

		fs.writeFileSync(filePath, assistantEntry([{ type: "text", text: "appeared" }], 9));
		expect(reader.read(filePath)).toEqual([{ kind: "text", text: "appeared", timestamp: 9 }]);
	});

	it("returns only text items for string assistant content", () => {
		const dir = temporaryDirectory();
		const filePath = write(dir, "agent-1.jsonl", assistantEntry("plain string", 4));
		const items: TranscriptItem[] = new TranscriptReader().read(filePath);
		expect(items).toEqual([{ kind: "text", text: "plain string", timestamp: 4 }]);
	});
});
