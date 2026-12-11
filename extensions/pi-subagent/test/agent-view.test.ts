import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentViewComponent } from "../src/agent-view.ts";
import type { AgentManager } from "../src/manager.ts";
import type { AgentRecord } from "../src/types.ts";

const theme = {
	fg: (_name: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as ConstructorParameters<typeof AgentViewComponent>[0]["theme"];

const keybindings = {
	matches: (_data: string, _binding: string) => false,
	getKeys: (_binding: string) => ["up"],
} as unknown as ConstructorParameters<typeof AgentViewComponent>[0]["keybindings"];

const tempDirs: string[] = [];

function temporaryDirectory(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-agent-view-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

function makeRecord(agentId: string, sessionDir: string, status: AgentRecord["status"] = "running"): AgentRecord {
	const now = new Date().toISOString();
	return {
		agentId,
		runId: "run-detail-test",
		parentSessionId: "parent-detail",
		definition: {
			name: "worker",
			description: "Detail worker",
			systemPrompt: "Work.",
			source: "user",
			filePath: "/tmp/pi-subagent/worker.md",
			isolation: "none",
		},
		task: "do the thing",
		mode: "background",
		status,
		cwd: "/tmp",
		isolation: "none",
		metadata: {},
		createdAt: now,
		startedAt: now,
		updatedAt: now,
		childSessionId: agentId,
		childSessionDir: sessionDir,
		notified: false,
		lifecycleEventId: "event-detail-test",
	};
}

function makeComponent(records: AgentRecord[], rows = 10): AgentViewComponent {
	const manager = {
		list: () => records,
		get: (id: string) => records.find((r) => r.agentId === id),
		stop: async (id: string) => records.find((r) => r.agentId === id),
		resume: async () => ({ record: records[0] }),
	} as unknown as AgentManager;
	const tui = {
		terminal: { rows, columns: 80 },
		requestRender: () => {},
	} as unknown as ConstructorParameters<typeof AgentViewComponent>[0]["tui"];
	return new AgentViewComponent({
		theme,
		keybindings,
		tui,
		manager,
		definitions: [],
		projectTrusted: true,
		prompt: async () => undefined,
		approve: async () => {},
		notify: () => {},
		done: () => {},
	});
}

/** One real-pi assistant session entry for the child session file. */
function assistantEntry(
	content: Array<Record<string, unknown>>,
	usage: { input: number; output: number },
	timestamp: number,
): string {
	return `${JSON.stringify({
		type: "message",
		id: `entry-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "assistant", content, usage: { ...usage, totalTokens: usage.input + usage.output }, timestamp },
	})}\n`;
}

/** One assistant text entry, the common case in these tests. */
function textEntry(text: string, timestamp: number): string {
	return assistantEntry([{ type: "text", text }], { input: 0, output: 0 }, timestamp);
}

async function openDetail(view: AgentViewComponent, agentId: string): Promise<void> {
	// @ts-expect-error tests reach into internals to force the detail layer
	view.openDetail(agentId);
	await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("AgentViewComponent detail layer", () => {
	it("renders the list layer by default", () => {
		const sessionDir = temporaryDirectory();
		const view = makeComponent([makeRecord("agent-a", sessionDir)]);
		const lines = view.render(80);
		expect(lines.some((line) => line.includes("Agents"))).toBe(true);
	});

	it("renders the detail header with live status and session-file statistics", async () => {
		const sessionDir = temporaryDirectory();
		fs.writeFileSync(
			path.join(sessionDir, "agent-detail-test.jsonl"),
			assistantEntry(
				[{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }],
				{ input: 500, output: 250 },
				1000,
			) +
				assistantEntry(
					[
						{ type: "toolCall", id: "t2", name: "read", arguments: { path: "src/render.ts" } },
						{ type: "toolCall", id: "t3", name: "grep", arguments: { pattern: "TODO" } },
					],
					{ input: 500, output: 250 },
					2000,
				),
		);
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		const joined = view.render(80).join("\n");
		expect(joined).toContain("running");
		expect(joined).toContain("Task: do the thing");
		expect(joined).toContain("3 tools");
		expect(joined).toContain("1.5k tok");
	});

	it("renders session-file body lines from <sessionId>.jsonl", async () => {
		const sessionDir = temporaryDirectory();
		fs.writeFileSync(
			path.join(sessionDir, "agent-detail-test.jsonl"),
			`${JSON.stringify({ type: "session", id: "agent-detail-test" })}\n` +
				textEntry("first message", 1000) +
				textEntry("second message", 2000),
		);
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		const joined = view.render(80).join("\n");
		expect(joined).toContain("first message");
		expect(joined).toContain("second message");
	});

	it("finds the timestamped session file real pi writes", async () => {
		const sessionDir = temporaryDirectory();
		fs.writeFileSync(
			path.join(sessionDir, "2026-01-02T03-04-05_agent-detail-test.jsonl"),
			textEntry("from the timestamped file", 1000),
		);
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		expect(view.render(80).join("\n")).toContain("from the timestamped file");
	});

	it("shows no body and zero statistics while the session file does not exist yet", async () => {
		const sessionDir = temporaryDirectory();
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		const joined = view.render(80).join("\n");
		expect(joined).toContain("Task: do the thing");
		expect(joined).toContain("0 tools");
		expect(joined).toContain("0 tok");
		expect(joined).not.toContain("first message");
	});
});
