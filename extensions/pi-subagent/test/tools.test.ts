import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager } from "../src/manager.ts";
import { notesFromLines, readSharedLines, sharedFilePath } from "../src/shared.ts";
import { registerAgentTools } from "../src/tools.ts";
import type { AgentRecord } from "../src/types.ts";

const tempRoots: string[] = [];

function temporaryDirectory(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-tools-"));
	tempRoots.push(root);
	return root;
}

/**
 * Children share the parent's pi session directory; tests use a plain temp
 * directory instead of a real pi one.
 */
function createManager(options: { rootDir: string; parentSessionId: string; defaultCwd: string }): AgentManager {
	return new AgentManager({
		...options,
		parentSessionDir: path.join(options.rootDir, "sessions"),
		invocation: { command: process.execPath, prefixArgs: [] },
	});
}

/** A minimal live record; writing it persists one agent line into the shared file. */
function runningRecord(agentId: string, parentSessionId: string, sessionDir: string): AgentRecord {
	const now = new Date().toISOString();
	return {
		agentId,
		runId: `run-${agentId}`,
		parentSessionId,
		definition: {
			name: "worker",
			description: "Test worker",
			systemPrompt: "Work.",
			source: "built-in",
			filePath: "built-in:worker",
			isolation: "none",
		},
		task: "do the thing",
		mode: "background",
		status: "running",
		cwd: sessionDir,
		isolation: "none",
		metadata: {},
		createdAt: now,
		startedAt: now,
		updatedAt: now,
		childSessionId: agentId,
		childSessionDir: sessionDir,
		notified: false,
		lifecycleEventId: `event-${agentId}`,
	};
}

function registeredTools(getManager: () => AgentManager | undefined): ToolDefinition[] {
	const definitions: ToolDefinition[] = [];
	const pi = {
		registerTool: (definition: ToolDefinition) => definitions.push(definition),
	} as unknown as ExtensionAPI;
	registerAgentTools(pi, getManager);
	return definitions;
}

async function toolResult(tool: ToolDefinition, args: Record<string, unknown>) {
	const execute = tool.execute as unknown as (
		toolCallId: string,
		params: Record<string, unknown>,
	) => Promise<{ content: { text?: string }[]; isError?: boolean }>;
	return execute("test", args);
}

function noteToolFor(manager: AgentManager): ToolDefinition {
	const noteTool = registeredTools(() => manager).find((definition) => definition.name === "agent_note");
	if (!noteTool) throw new Error("agent_note was not registered");
	return noteTool;
}

afterEach(() => {
	delete process.env.PI_AGENT_CONTEXT;
	delete process.env.PI_SUBAGENT_ROOT_DIR;
	for (const root of tempRoots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("agent tools", () => {
	it("exposes concrete delegation guidance in the system prompt", () => {
		const definitions = registeredTools(() => undefined);

		const start = definitions.find((definition) => definition.name === "agent_spawn");
		expect(start?.promptSnippet).toContain("Delegate independent");
		expect(start?.promptGuidelines).toEqual(
			expect.arrayContaining([
				expect.stringContaining("one agent_spawn batch"),
				expect.stringContaining("built-in worker"),
				expect.stringContaining("Process completion does not imply Todo completion"),
			]),
		);
		expect(JSON.stringify(start?.promptGuidelines)).not.toContain("agent_list");
		expect(JSON.stringify(start?.promptGuidelines)).not.toContain("agent_output");
	});

	it("retires agent_list and agent_output and registers the note tool", () => {
		const names = registeredTools(() => undefined).map((definition) => definition.name);

		expect(names).toEqual(["agent_spawn", "agent_note", "agent_concurrency", "agent_stop"]);
	});

	it("does not register agent_concurrency in child sessions", () => {
		process.env.PI_AGENT_CONTEXT = JSON.stringify({
			version: 2,
			agentId: "agent-child",
			runId: "run-child",
			parentSessionId: "parent-1",
			metadata: {},
		});

		const names = registeredTools(() => undefined).map((definition) => definition.name);
		expect(names).not.toContain("agent_concurrency");
		expect(names).not.toContain("agent_resume");
		expect(names).toEqual(["agent_spawn", "agent_note", "agent_stop"]);
	});

	it("sets concurrency, persists a concurrency line, and rejects invalid values", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		const manager = createManager({ rootDir: stateRoot, parentSessionId: "parent-1", defaultCwd: root });
		await manager.initialize();
		const concurrencyTool = registeredTools(() => manager).find(
			(definition) => definition.name === "agent_concurrency",
		);
		if (!concurrencyTool) throw new Error("agent_concurrency was not registered");

		const result = await toolResult(concurrencyTool, { value: 6 });
		expect(result.isError).toBe(false);
		expect(result.content[0]?.text).toBe("Subagent concurrency set to 6 (0 running, 0 queued)");
		expect(manager.getConcurrency()).toBe(6);
		const lines = readSharedLines(sharedFilePath(stateRoot, "parent-1"));
		expect(lines.map((line) => line.type)).toEqual(["help", "session", "concurrency"]);
		expect(lines.at(-1)).toEqual({ type: "concurrency", value: 6, from: "parent-1" });

		const invalid = await toolResult(concurrencyTool, { value: 0 });
		expect(invalid.isError).toBe(true);
		expect(invalid.content[0]?.text).toContain("Invalid subagent concurrency");
		expect(manager.getConcurrency()).toBe(6);
		expect(readSharedLines(sharedFilePath(stateRoot, "parent-1"))).toHaveLength(3);
	});

	it("rejects agent_concurrency when invoked from a child session", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		const manager = createManager({ rootDir: stateRoot, parentSessionId: "parent-1", defaultCwd: root });
		await manager.initialize();
		const concurrencyTool = registeredTools(() => manager).find(
			(definition) => definition.name === "agent_concurrency",
		);
		if (!concurrencyTool) throw new Error("agent_concurrency was not registered");
		process.env.PI_AGENT_CONTEXT = JSON.stringify({
			version: 2,
			agentId: "agent-child",
			runId: "run-child",
			parentSessionId: "parent-1",
			metadata: {},
		});

		const result = await toolResult(concurrencyTool, { value: 5 });
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("Only the main session");
		expect(manager.getConcurrency()).toBe(4);
	});

	it("writes notes with an inferred sender, accepts known agents, and rejects unknown recipients", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		const manager = createManager({ rootDir: stateRoot, parentSessionId: "parent-1", defaultCwd: root });
		await manager.initialize();
		// A live agent of this session is addressable without reading the file.
		manager.store.save(runningRecord("agent-known", "parent-1", path.join(root, "sessions")));
		const noteTool = noteToolFor(manager);

		const invalid = await toolResult(noteTool, { to: "agent-missing", text: "anyone there?" });
		expect(invalid.isError).toBe(true);
		expect(invalid.content[0]?.text).toContain("Unknown note recipient: agent-missing");
		expect(invalid.content[0]?.text).toContain("Valid recipients: agent-known, all, parent-1");

		const toParent = await toolResult(noteTool, { to: "parent-1", text: "hello from the main session" });
		expect(toParent.isError).toBe(false);
		const toAgent = await toolResult(noteTool, { to: "agent-known", text: "do the next step" });
		expect(toAgent.isError).toBe(false);
		const toAll = await toolResult(noteTool, { to: "all", text: "broadcast" });
		expect(toAll.isError).toBe(false);

		const notes = notesFromLines(readSharedLines(sharedFilePath(stateRoot, "parent-1")));
		expect(notes.map((note) => [note.from, note.to, note.text])).toEqual([
			["parent-1", "parent-1", "hello from the main session"],
			["parent-1", "agent-known", "do the next step"],
			["parent-1", "all", "broadcast"],
		]);
	});

	it("infers a child agent's sender and parent session from PI_AGENT_CONTEXT", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		process.env.PI_SUBAGENT_ROOT_DIR = stateRoot;
		process.env.PI_AGENT_CONTEXT = JSON.stringify({
			version: 2,
			agentId: "agent-child",
			runId: "run-child",
			parentSessionId: "parent-1",
			metadata: {},
		});
		const manager = createManager({
			rootDir: path.join(root, "child-state"),
			parentSessionId: "agent-child",
			defaultCwd: root,
		});
		await manager.initialize();
		const noteTool = noteToolFor(manager);

		// The parent session's shared file does not exist yet: only the parent
		// session itself and `all` are addressable.
		const missing = await toolResult(noteTool, { to: "agent-nowhere", text: "anyone there?" });
		expect(missing.isError).toBe(true);
		expect(missing.content[0]?.text).toContain("Valid recipients: all, parent-1");

		const result = await toolResult(noteTool, { to: "parent-1", text: "progress report" });
		expect(result.isError).toBe(false);

		// The child writes into the parent session's channel, not its own.
		const notes = notesFromLines(readSharedLines(sharedFilePath(stateRoot, "parent-1")));
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ from: "agent-child", to: "parent-1", text: "progress report" });
		// The child's own shared file exists (its manager initialized it), but the
		// note never lands there.
		const childOwnLines = readSharedLines(sharedFilePath(path.join(root, "child-state"), "agent-child"));
		expect(notesFromLines(childOwnLines)).toHaveLength(0);
	});

	it("resolves recipients from another parent session's shared file", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		const sessionDir = path.join(root, "sessions");
		// The parent session's manager writes the latest agent lines this child addresses.
		const parentManager = createManager({ rootDir: stateRoot, parentSessionId: "parent-1", defaultCwd: root });
		await parentManager.initialize();
		parentManager.store.save(runningRecord("agent-remote", "parent-1", sessionDir));

		process.env.PI_SUBAGENT_ROOT_DIR = stateRoot;
		process.env.PI_AGENT_CONTEXT = JSON.stringify({
			version: 2,
			agentId: "agent-child",
			runId: "run-child",
			parentSessionId: "parent-1",
			metadata: {},
		});
		const childManager = createManager({
			rootDir: path.join(root, "child-state"),
			parentSessionId: "agent-child",
			defaultCwd: root,
		});
		await childManager.initialize();
		const noteTool = noteToolFor(childManager);

		const remote = await toolResult(noteTool, { to: "agent-remote", text: "hello parent agents" });
		expect(remote.isError).toBe(false);

		const gone = await toolResult(noteTool, { to: "agent-gone", text: "anyone there?" });
		expect(gone.isError).toBe(true);
		expect(gone.content[0]?.text).toContain("Valid recipients: agent-remote, all, parent-1");

		const notes = notesFromLines(readSharedLines(sharedFilePath(stateRoot, "parent-1")));
		expect(notes.map((note) => [note.from, note.to, note.text])).toEqual([
			["agent-child", "agent-remote", "hello parent agents"],
		]);
	});
});
