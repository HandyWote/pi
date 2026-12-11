import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentManager } from "../src/manager.ts";
import { AgentPanel, formatAgentRow, renderAgentResult } from "../src/render.ts";
import { sessionFileStats } from "../src/transcript-view.ts";
import type { AgentRecord, AgentStatus } from "../src/types.ts";

const theme = {
	fg: (_name: string, text: string) => text,
} as unknown as Theme;

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

function temporaryDirectory(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-render-"));
	tempDirs.push(dir);
	return dir;
}

function makeRecord(status: AgentStatus = "failed"): AgentRecord {
	const root = temporaryDirectory();
	const sessionDir = path.join(root, "sessions");
	fs.mkdirSync(sessionDir, { recursive: true });
	const now = new Date().toISOString();
	const terminal = status !== "running" && status !== "queued";
	return {
		agentId: "agent-render-width-test",
		runId: "run-render-width-test",
		parentSessionId: "parent-render",
		definition: {
			name: "worker-with-an-extremely-long-display-name",
			description: "Render worker",
			systemPrompt: "Render safely.",
			source: "user",
			filePath: path.join(root, "worker.md"),
			isolation: "none",
		},
		task: "a very long task that must remain inside the current terminal width without overlapping later UI",
		mode: "foreground",
		status,
		cwd: root,
		isolation: "none",
		metadata: {},
		createdAt: now,
		startedAt: now,
		endedAt: terminal ? now : undefined,
		updatedAt: now,
		childSessionId: "agent-render-width-test",
		childSessionDir: sessionDir,
		notified: false,
		lifecycleEventId: "event-render-width-test",
	};
}

/** One real-pi session entry as the child writes it into its session file. */
function assistantEntry(
	content: Array<Record<string, unknown>>,
	usage: { input: number; output: number },
	timestamp = 1000,
): string {
	return `${JSON.stringify({
		type: "message",
		id: `entry-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "assistant", content, usage: { ...usage, totalTokens: usage.input + usage.output }, timestamp },
	})}\n`;
}

function sessionFile(record: AgentRecord): string {
	return path.join(record.childSessionDir, `${record.childSessionId}.jsonl`);
}

function makeManager(records: AgentRecord[]): AgentManager {
	return { list: () => records } as unknown as AgentManager;
}

describe("renderAgentResult", () => {
	it.each([20, 120])("keeps every dynamic line within a %i-column viewport", (width) => {
		const record = makeRecord();
		record.error =
			"an error message with a long dynamic path /some/repository/location/that/cannot/fit/on/a/narrow/terminal";
		record.cleanupError = "worktree remove failed: /some/long/worktree/path/that/should/not/overflow/either";
		const component = renderAgentResult(
			{ operation: "start", records: [record] },
			{ expanded: true, isPartial: false },
			theme,
		);
		const lines = component.render(width);

		expect(lines.length).toBeGreaterThanOrEqual(3);
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
	});

	it("shows task, error and cleanupError when expanded and the failure hint when collapsed", () => {
		const record = makeRecord();
		record.error = "child exited with code 1";
		record.cleanupError = "worktree remove failed";
		const expanded = renderAgentResult(
			{ operation: "start", records: [record] },
			{ expanded: true, isPartial: false },
			theme,
		).render(120);
		expect(expanded.join("\n")).toContain("Task:");
		expect(expanded.join("\n")).toContain("child exited with code 1");
		expect(expanded.join("\n")).toContain("Worktree retained: worktree remove failed");

		const collapsed = renderAgentResult(
			{ operation: "start", records: [record] },
			{ expanded: false, isPartial: false },
			theme,
		).render(120);
		expect(collapsed.join("\n")).toContain("child exited with code 1");
		expect(collapsed.join("\n")).not.toContain("Worktree retained");
		expect(collapsed.join("\n")).toContain("(Ctrl+O to expand)");
	});

	it("omits the expand hint for records without failure detail", () => {
		const record = makeRecord("completed");
		const lines = renderAgentResult(
			{ operation: "start", records: [record] },
			{ expanded: false, isPartial: false },
			theme,
		).render(120);

		expect(lines.join("\n")).not.toContain("(Ctrl+O to expand)");
	});
});

describe("formatAgentRow", () => {
	it("reads tools and tokens from the child session file", () => {
		const record = makeRecord("completed");
		fs.writeFileSync(
			sessionFile(record),
			assistantEntry(
				[
					{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
					{ type: "toolCall", id: "t2", name: "read", arguments: { path: "src/render.ts" } },
				],
				{ input: 1000, output: 500 },
			),
		);
		const row = formatAgentRow(record, 200);

		expect(row).toContain("2 tools");
		expect(row).toContain("1.5k tokens");
		expect(row).toContain("model main");
	});

	it("shows zeroes while the child session file does not exist", () => {
		const record = makeRecord("queued");
		const row = formatAgentRow(record, 200);

		expect(row).toContain("0 tools");
		expect(row).toContain("0 tokens");
	});
});

describe("AgentPanel", () => {
	it("flattens multi-line tasks so each record renders as one line", () => {
		const multiLine = makeRecord("running");
		multiLine.task = "Step one: read /a/b/c\n1. read /home/handy/projects/pi/README.md\n2. run a command";
		const lines = new AgentPanel(makeManager([multiLine]), theme).render(120);

		expect(lines.length).toBe(2); // header + one record row
		expect(lines.some((line) => line.includes("Step one: read"))).toBe(true);
		expect(lines.every((line) => !line.includes("\n"))).toBe(true);
		expect(lines.every((line) => visibleWidth(line) <= 120)).toBe(true);
	});

	it("prefers the latest assistant text from the session file over the launch task", () => {
		const live = makeRecord("running");
		fs.writeFileSync(
			sessionFile(live),
			assistantEntry([{ type: "text", text: "Now patching\nthe render pipeline" }], { input: 10, output: 2 }, 1000),
		);
		const lines = new AgentPanel(makeManager([live]), theme).render(120);

		const row = lines[1] ?? "";
		expect(row).toContain("Now patching the render pipeline");
		expect(row).not.toContain("a very long task");
	});

	it("falls back to the launch task before the session file exists", () => {
		const starting = makeRecord("running");
		starting.task = "Original launch task";
		const lines = new AgentPanel(makeManager([starting]), theme).render(120);

		expect(lines.some((line) => line.includes("Original launch task"))).toBe(true);
	});

	it("shows tools and tokens from the session file", () => {
		const running = makeRecord("running");
		fs.writeFileSync(
			sessionFile(running),
			assistantEntry([{ type: "toolCall", id: "t1", name: "grep", arguments: { pattern: "TODO" } }], {
				input: 1000,
				output: 500,
			}),
		);
		const lines = new AgentPanel(makeManager([running]), theme).render(120);

		expect(lines[1]).toContain("1 tools");
		expect(lines[1]).toContain("1.5k tok");
	});

	it("shows only active records and reports only the active count", () => {
		const running = makeRecord("running");
		const terminal = makeRecord("completed");
		terminal.definition = { ...terminal.definition, name: "terminal-worker" };
		const lines = new AgentPanel(makeManager([terminal, running]), theme).render(120);

		expect(lines.some((line) => line.includes("terminal-worker"))).toBe(false);
		expect(lines[0]!.includes("1 active")).toBe(true);
		expect(lines[0]!.includes("total")).toBe(false);
	});

	it("renders nothing when no active records remain", () => {
		const terminal = makeRecord("completed");
		const lines = new AgentPanel(makeManager([terminal]), theme).render(120);

		expect(lines).toEqual([]);
	});
});

describe("panel statistics caching", () => {
	it("serves the same snapshot while the session file size is unchanged", () => {
		const record = makeRecord("running");
		const filePath = sessionFile(record);
		fs.writeFileSync(filePath, assistantEntry([{ type: "text", text: "working" }], { input: 10, output: 5 }));

		const first = sessionFileStats(filePath, 5_000);
		const second = sessionFileStats(filePath, 5_100);

		expect(first).toBe(second);
		expect(first.tokens).toBe(15);
	});

	it("picks up appended output on the next frame instead of re-reading the whole file", () => {
		const record = makeRecord("running");
		const filePath = sessionFile(record);
		fs.writeFileSync(
			filePath,
			assistantEntry([{ type: "text", text: "first step" }], { input: 10, output: 5 }, 1000),
		);
		const manager = makeManager([record]);

		expect(new AgentPanel(manager, theme).render(120)[1]).toContain("first step");

		fs.appendFileSync(
			filePath,
			assistantEntry(
				[{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }],
				{
					input: 1,
					output: 1,
				},
				2000,
			),
		);
		const after = new AgentPanel(manager, theme).render(120);

		expect(after[1]).toContain("first step");
		expect(after[1]).toContain("1 tools");
		expect(after[1]).toContain("17 tok");
	});
});
