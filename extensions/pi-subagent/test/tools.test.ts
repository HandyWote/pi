import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager } from "../src/manager.ts";
import { notesFilePath, readNotes } from "../src/notes.ts";
import { registerAgentTools } from "../src/tools.ts";

const tempRoots: string[] = [];

function temporaryDirectory(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-tools-"));
	tempRoots.push(root);
	return root;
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

afterEach(() => {
	delete process.env.PI_AGENT_CONTEXT;
	delete process.env.PI_SUBAGENT_ROOT_DIR;
	for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("agent tools", () => {
	it("exposes concrete delegation guidance in the system prompt", () => {
		const definitions = registeredTools(() => undefined);

		const start = definitions.find((definition) => definition.name === "agent_start");
		expect(start?.promptSnippet).toContain("Delegate independent");
		expect(start?.promptGuidelines).toEqual(
			expect.arrayContaining([
				expect.stringContaining("one agent_start batch"),
				expect.stringContaining("built-in worker"),
				expect.stringContaining("Process completion does not imply Todo completion"),
			]),
		);
		expect(JSON.stringify(start?.promptGuidelines)).not.toContain("agent_list");
		expect(JSON.stringify(start?.promptGuidelines)).not.toContain("agent_output");
	});

	it("retires agent_list and agent_output and registers the note tool", () => {
		const names = registeredTools(() => undefined).map((definition) => definition.name);

		expect(names).toEqual(["agent_start", "agent_note", "agent_stop", "agent_resume"]);
	});

	it("writes notes with an inferred sender and rejects unknown recipients", async () => {
		const root = temporaryDirectory();
		const stateRoot = path.join(root, "state");
		const manager = new AgentManager({
			rootDir: stateRoot,
			parentSessionId: "parent-1",
			defaultCwd: root,
			invocation: { command: process.execPath, prefixArgs: [] },
		});
		await manager.initialize();
		const noteTool = registeredTools(() => manager).find((definition) => definition.name === "agent_note");
		if (!noteTool) throw new Error("agent_note was not registered");

		const invalid = await toolResult(noteTool, { to: "agent-missing", text: "anyone there?" });
		expect(invalid.isError).toBe(true);
		expect(invalid.content[0]?.text).toContain("Unknown note recipient: agent-missing");
		expect(invalid.content[0]?.text).toContain("Valid recipients: all, parent-1");

		const toParent = await toolResult(noteTool, { to: "parent-1", text: "hello from the main session" });
		expect(toParent.isError).toBe(false);
		const toAll = await toolResult(noteTool, { to: "all", text: "broadcast" });
		expect(toAll.isError).toBe(false);

		const notes = readNotes(notesFilePath(stateRoot, "parent-1"));
		expect(notes.map((note) => [note.from, note.to, note.text])).toEqual([
			["parent-1", "parent-1", "hello from the main session"],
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
		const manager = new AgentManager({
			rootDir: path.join(root, "child-state"),
			parentSessionId: "agent-child",
			defaultCwd: root,
			invocation: { command: process.execPath, prefixArgs: [] },
		});
		await manager.initialize();
		const noteTool = registeredTools(() => manager).find((definition) => definition.name === "agent_note");
		if (!noteTool) throw new Error("agent_note was not registered");

		const result = await toolResult(noteTool, { to: "parent-1", text: "progress report" });
		expect(result.isError).toBe(false);

		// The child writes into the parent session's channel, not its own.
		const notes = readNotes(notesFilePath(stateRoot, "parent-1"));
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ from: "agent-child", to: "parent-1", text: "progress report" });
		expect(fs.existsSync(notesFilePath(path.join(root, "child-state"), "agent-child"))).toBe(false);
	});
});
