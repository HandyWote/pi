import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentViewComponent } from "../src/agent-view.ts";
import type { AgentManager } from "../src/manager.ts";
import { type AgentRecord, emptyUsage } from "../src/types.ts";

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
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRecord(agentId: string, sessionDir: string, status: AgentRecord["status"] = "running"): AgentRecord {
	const now = new Date().toISOString();
	return {
		version: 2,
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
		usage: { ...emptyUsage(), input: 1000, output: 500 },
		toolCount: 3,
		lastOutput: "",
		activities: [],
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

/** One real-pi session entry (`type: "message"`) for the child session file. */
function sessionEntry(text: string, timestamp: number): string {
	return `${JSON.stringify({
		type: "message",
		id: `entry-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text }], timestamp },
	})}\n`;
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

	it("renders the detail header with live status and usage", async () => {
		const sessionDir = temporaryDirectory();
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		const joined = view.render(80).join("\n");
		expect(joined).toContain("running");
		expect(joined).toContain("Task: do the thing");
		expect(joined).toContain("1.5k tok");
	});

	it("renders session-file body lines from <sessionId>.jsonl", async () => {
		const sessionDir = temporaryDirectory();
		fs.writeFileSync(
			path.join(sessionDir, "agent-detail-test.jsonl"),
			`${JSON.stringify({ type: "session", id: "agent-detail-test" })}\n` +
				sessionEntry("first message", 1000) +
				sessionEntry("second message", 2000),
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
			sessionEntry("from the timestamped file", 1000),
		);
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		expect(view.render(80).join("\n")).toContain("from the timestamped file");
	});

	it("shows no body while the session file does not exist yet", async () => {
		const sessionDir = temporaryDirectory();
		const view = makeComponent([makeRecord("agent-detail-test", sessionDir)]);
		await openDetail(view, "agent-detail-test");
		const joined = view.render(80).join("\n");
		expect(joined).toContain("Task: do the thing");
		expect(joined).not.toContain("first message");
	});
});
