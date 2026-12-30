import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "../../../test/harness.ts";
import { createPiSubagent } from "../src/index.ts";
import { AgentManager } from "../src/manager.ts";
import type { AgentToolDetails } from "../src/render.ts";
import {
	appendLine,
	appendNoteLine,
	latestAgentLines,
	NOTE_CUSTOM_TYPE,
	notesFromLines,
	readSharedLines,
	SHARED_HELP_TEXT,
	sharedFilePath,
} from "../src/shared.ts";

const fakePiPath = fileURLToPath(new URL("fixtures/fake-pi.mjs", import.meta.url));
const harnesses: Harness[] = [];
const extraRoots: string[] = [];

afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const root of extraRoots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

async function waitForTerminal(manager: AgentManager, agentId: string): Promise<void> {
	for (let attempt = 0; attempt < 500; attempt++) {
		const status = manager.get(agentId)?.status;
		if (status && !["queued", "running"].includes(status)) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Agent ${agentId} did not finish`);
}

function sharedLines(stateRoot: string, parentSessionId: string) {
	return readSharedLines(sharedFilePath(stateRoot, parentSessionId));
}

/** All custom messages injected as pi-subagent notes so far. */
function noteInjections(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE,
	);
}

/** fake-pi names its session file `<sessionId>.jsonl`, mirroring real pi. */
function fakeChildSessionFile(record: { childSessionDir: string; childSessionId: string }): string {
	return path.join(record.childSessionDir, `${record.childSessionId}.jsonl`);
}

async function waitForChildSessionOutput(manager: AgentManager, agentId: string, expected: string): Promise<void> {
	for (let attempt = 0; attempt < 500; attempt++) {
		const record = manager.get(agentId);
		if (record) {
			const filePath = fakeChildSessionFile(record);
			if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8").includes(expected)) return;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Agent ${agentId} produced no child session output`);
}

describe("pi-subagent extension", () => {
	it("integrates registration, trust, commands, notification, and shared-file persistence", async () => {
		const managers: AgentManager[] = [];
		let stateRoot = "";
		const extension = createPiSubagent({
			notificationDebounceMs: 30,
			createManager: (options) => {
				const manager = new AgentManager({
					...options,
					rootDir: stateRoot,
					parentSessionId: "e2e-parent",
					invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
					killGraceMs: 40,
				});
				managers.push(manager);
				return manager;
			},
		});
		const harness = await createHarness({ extensionFactories: [{ name: "pi-subagent", factory: extension }] });
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const projectAgentPath = path.join(harness.tempDir, ".pi", "agents", "worker.md");
		fs.mkdirSync(path.dirname(projectAgentPath), { recursive: true });
		fs.writeFileSync(
			projectAgentPath,
			"---\nname: worker\ndescription: E2E worker\ntools: read\n---\nDo the delegated work.\n",
		);
		const confirm = vi.fn(async () => true);
		const notify = vi.fn();
		let commandAgentId = "";
		const select = vi.fn(async (title: string, options: string[]) => {
			if (title === "Agents") return options.find((option) => option.includes(commandAgentId));
			if (title.includes("complete locally")) return "Inspect output";
			return undefined;
		});
		const baseUI = harness.session.extensionRunner.getUIContext();
		const ui = { ...baseUI, confirm, notify, select };
		await harness.session.bindExtensions({ uiContext: ui, mode: "tui" });

		const toolNames = harness.session.getAllTools().map((tool) => tool.name);
		expect(toolNames).toEqual(
			expect.arrayContaining(["agent_spawn", "agent_note", "agent_concurrency", "agent_stop"]),
		);
		expect(toolNames).not.toContain("agent_list");
		expect(toolNames).not.toContain("agent_output");
		expect(harness.session.extensionRunner.getRegisteredCommands().map((command) => command.name)).toContain(
			"agents",
		);
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		if (!startTool) throw new Error("agent_spawn was not active");
		const unknown = await startTool.execute("unknown", {
			agent: "missing",
			task: "denied",
			mode: "background",
			scope: "project",
		});
		expect(unknown.content[0]).toMatchObject({ text: expect.stringContaining("Available agents: worker") });
		expect(unknown.content[0]).not.toMatchObject({ text: expect.stringContaining("Do the delegated work") });

		harness.settingsManager.setProjectTrusted(false);
		const denied = await startTool.execute("denied", {
			agent: "worker",
			task: "denied",
			mode: "background",
			scope: "project",
		});
		expect(denied.content[0]).toMatchObject({ text: expect.stringContaining("not trusted") });
		expect(confirm).not.toHaveBeenCalled();

		harness.settingsManager.setProjectTrusted(true);
		harness.setResponses([fauxAssistantMessage("notification handled")]);
		const launched = await startTool.execute("launched", {
			agent: "worker",
			task: "complete locally delay:60",
			mode: "background",
			scope: "project",
			metadata: { correlation: "opaque" },
		});
		const details = launched.details as AgentToolDetails;
		const record = details.records[0]!;
		const agentId = record.agentId;
		const firstRunId = record.runId;
		commandAgentId = agentId;
		const pointer = getMessageText(launched);
		expect(pointer).toContain(`Agent ${agentId}: queued`);
		expect(pointer).toContain(`Shared: ${managers[0]!.sharedFilePath}`);
		// A queued agent has no durable session file yet, so the pointer carries no
		// session-file line.
		expect(pointer).not.toContain("Session file:");
		expect(pointer).not.toContain("Inspect output");

		// The shared file starts with the static help line and the session identity,
		// and the agent's current state is its latest agent line.
		const preamble = sharedLines(stateRoot, "e2e-parent");
		expect(preamble[0]).toEqual({ type: "help", text: SHARED_HELP_TEXT });
		expect(preamble[1]).toMatchObject({ type: "session", parentSessionId: "e2e-parent" });
		await vi.waitFor(
			() => {
				const latest = latestAgentLines(sharedLines(stateRoot, "e2e-parent")).get(agentId);
				expect(latest?.status).toBe("running");
			},
			{ timeout: 5000, interval: 5 },
		);
		await waitForTerminal(managers[0]!, agentId);
		const completedLine = await vi.waitFor(
			() => {
				const latest = latestAgentLines(sharedLines(stateRoot, "e2e-parent")).get(agentId);
				expect(latest?.status).toBe("completed");
				return latest!;
			},
			{ timeout: 5000, interval: 10 },
		);
		const childSessionPath = managers[0]!.get(agentId)?.childSessionPath;
		if (!childSessionPath) throw new Error("Expected durable child session");
		expect(completedLine.sessionFile).toBe(childSessionPath);
		// Execution details live in the child session file, not in the shared index.
		const childSessionText = fs.readFileSync(childSessionPath, "utf8");
		expect(childSessionText).toContain("started");
		expect(childSessionText).toContain("Task: complete locally");

		// The background completion note is a line in the shared file pointing at
		// the child session.
		const completionNotes = notesFromLines(sharedLines(stateRoot, "e2e-parent")).filter(
			(note) => note.to === "e2e-parent" && note.from === agentId,
		);
		expect(completionNotes).toHaveLength(1);
		expect(completionNotes[0]?.text).toContain(`Subagent ${agentId} completed`);
		expect(completionNotes[0]?.text).toContain(`Session file: ${childSessionPath}`);

		for (let attempt = 0; attempt < 200 && notify.mock.calls.length === 0; attempt++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledOnce();
		await vi.waitFor(
			() => {
				const notification = harness.session.messages.find(
					(message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE,
				);
				expect(getMessageText(notification)).toContain(`Subagent ${agentId} completed`);
				expect(getMessageText(notification)).toContain(`Session file: ${childSessionPath}`);
			},
			{ timeout: 5000, interval: 10 },
		);
		expect(getAssistantTexts(harness)).toContain("notification handled");
		expect(managers[0]!.get(agentId)).toMatchObject({ status: "completed" });
		harness.session.extensionRunner.setUIContext(ui, "print");
		await harness.session.prompt("/agents");
		expect(select.mock.calls[0]?.[1]).toEqual(
			expect.arrayContaining([expect.stringContaining("worker [project]"), expect.stringContaining(agentId)]),
		);
		expect(notify.mock.calls.some((call) => String(call[0]).includes(`ID: ${agentId}`))).toBe(true);

		harness.settingsManager.setProjectTrusted(false);
		await harness.session.prompt("/agents");
		expect(select.mock.calls.at(-1)?.[1]).toEqual(
			expect.arrayContaining([
				expect.stringContaining("worker [built-in]"),
				expect.stringContaining("explore [built-in]"),
			]),
		);

		harness.settingsManager.setProjectTrusted(true);
		harness.session.extensionRunner.setUIContext(undefined, "print");
		harness.appendResponses([fauxAssistantMessage("resume notification handled")]);
		appendNoteLine(sharedFilePath(stateRoot, "e2e-parent"), {
			to: agentId,
			from: "e2e-parent",
			text: "continue",
		});
		harness.session.extensionRunner.setUIContext(ui, "tui");
		await vi.waitFor(
			() => {
				const current = managers[0]!.get(agentId);
				expect(current?.runId).not.toBe(firstRunId);
				expect(current?.status).toBe("completed");
			},
			{ timeout: 5000, interval: 10 },
		);
		for (
			let attempt = 0;
			attempt < 200 &&
			notify.mock.calls.filter((call) => String(call[0]).startsWith("worker completed:")).length < 2;
			attempt++
		)
			await new Promise((resolve) => setTimeout(resolve, 5));
		expect(confirm).toHaveBeenCalledTimes(0);
		expect(notify.mock.calls.filter((call) => String(call[0]).startsWith("worker completed:")).length).toBe(2);
		const resumedRecord = managers[0]!.get(agentId);
		if (!resumedRecord?.childSessionPath) throw new Error("Expected durable child session");
		const childSession = fs.readFileSync(resumedRecord.childSessionPath, "utf8");
		expect(childSession).toContain("Task: complete locally");
		expect(childSession).toContain("Task: continue");
		expect(notify.mock.calls.filter((call) => String(call[0]).startsWith("worker completed:")).length).toBe(2);
	});

	it("restores completed agent state from the shared file after a graceful reload", async () => {
		const managers: AgentManager[] = [];
		let stateRoot = "";
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						notificationDebounceMs: 30,
						createManager: (options) => {
							const manager = new AgentManager({
								...options,
								rootDir: stateRoot,
								parentSessionId: "e2e-reload-parent",
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							managers.push(manager);
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const userAgentDir = path.join(process.env.PI_CODING_AGENT_DIR, "agents");
		fs.mkdirSync(userAgentDir, { recursive: true });
		fs.writeFileSync(
			path.join(userAgentDir, "worker.md"),
			"---\nname: worker\ndescription: Reload worker\n---\nDo the delegated work.\n",
		);
		// Reload only re-runs the extension factories when the session has UI
		// bindings, so bind the default context the way a TUI session does.
		await harness.session.bindExtensions({
			uiContext: harness.session.extensionRunner.getUIContext(),
			mode: "tui",
		});
		harness.setResponses([fauxAssistantMessage("reload notification handled")]);
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		if (!startTool) throw new Error("agent_spawn was not active");
		const launched = await startTool.execute("reload", {
			agent: "worker",
			task: "complete before reload",
			mode: "background",
			scope: "user",
		});
		const agentId = (launched.details as AgentToolDetails).records[0]!.agentId;
		await waitForTerminal(managers[0]!, agentId);
		// Let the completion note finish its turn before reloading; a reload during
		// in-flight work works against a stale session behind the extension's back.
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("reload notification handled"), {
			timeout: 5000,
			interval: 10,
		});

		// The terminal state and the child session reference are durable before reload.
		const completed = latestAgentLines(sharedLines(stateRoot, "e2e-reload-parent")).get(agentId);
		expect(completed?.status).toBe("completed");
		expect(completed?.sessionFile).toBeTruthy();

		await harness.session.reload();
		expect(managers).toHaveLength(2);
		expect(managers[1]!.sharedFilePath).toBe(managers[0]!.sharedFilePath);
		// A graceful reload keeps terminal history so `/agents` and resume keep
		// working in the same parent session.
		expect(managers[1]!.get(agentId)).toMatchObject({ status: "completed" });
		expect(managers[1]!.get(agentId)?.childSessionPath).toBe(completed?.sessionFile);
	});

	it("merges terminal notifications for agents completing within the debounce window", async () => {
		let manager: AgentManager | undefined;
		let stateRoot = "";
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						notificationDebounceMs: 200,
						createManager: (options) => {
							manager = new AgentManager({
								...options,
								rootDir: stateRoot,
								parentSessionId: "e2e-parent",
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const userAgentDir = path.join(process.env.PI_CODING_AGENT_DIR, "agents");
		fs.mkdirSync(userAgentDir, { recursive: true });
		fs.writeFileSync(
			path.join(userAgentDir, "worker.md"),
			"---\nname: worker\ndescription: E2E worker\n---\nDo the delegated work.\n",
		);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("merged notification handled")]);
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		if (!startTool) throw new Error("agent_spawn was not active");
		const launched = await startTool.execute("batch", {
			tasks: [
				{ agent: "worker", task: "delay:50 first" },
				{ agent: "worker", task: "delay:60 second" },
				{ agent: "worker", task: "delay:70 third" },
			],
			mode: "background",
			scope: "user",
		});
		expect(launched.content[0]).toMatchObject({ text: expect.stringContaining("Agent ") });
		const records = (launched.details as AgentToolDetails).records;
		for (const record of records) await waitForTerminal(manager!, record.agentId);
		await vi.waitFor(
			() => {
				const injections = harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE,
				);
				expect(injections).toHaveLength(1);
				const text = getMessageText(injections[0]);
				for (const record of records) expect(text).toContain(`Subagent ${record.agentId} completed`);
			},
			{ timeout: 5000, interval: 10 },
		);
		// Three notes, all injected as one merged message.
		expect(notesFromLines(sharedLines(stateRoot, "e2e-parent"))).toHaveLength(3);
		expect(getAssistantTexts(harness)).toContain("merged notification handled");

		harness.appendResponses([fauxAssistantMessage("separated notification handled")]);
		const separated = await startTool.execute("separated", {
			agent: "worker",
			task: "delay:20 separated",
			mode: "background",
			scope: "user",
		});
		const separatedRecord = (separated.details as AgentToolDetails).records[0]!;
		await waitForTerminal(manager!, separatedRecord.agentId);
		await vi.waitFor(
			() => {
				const injections = harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE,
				);
				expect(injections).toHaveLength(2);
				expect(getMessageText(injections[1])).toContain(`Subagent ${separatedRecord.agentId} completed`);
			},
			{ timeout: 5000, interval: 10 },
		);
		expect(notesFromLines(sharedLines(stateRoot, "e2e-parent"))).toHaveLength(4);
		expect(getAssistantTexts(harness)).toContain("separated notification handled");
	});

	it("propagates the wrapped tool AbortSignal to a stubborn child", async () => {
		let manager: AgentManager | undefined;
		let stateRoot = "";
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						createManager: (options) => {
							manager = new AgentManager({
								...options,
								rootDir: stateRoot,
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const userAgentDir = path.join(process.env.PI_CODING_AGENT_DIR, "agents");
		fs.mkdirSync(userAgentDir, { recursive: true });
		fs.writeFileSync(
			path.join(userAgentDir, "worker.md"),
			"---\nname: worker\ndescription: E2E worker\n---\nWait.\n",
		);
		await harness.session.bindExtensions({});
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		const stopTool = harness.session.state.tools.find((tool) => tool.name === "agent_stop");
		if (!startTool || !stopTool) throw new Error("Agent execution tools were not active");
		const background = await startTool.execute("background", {
			agent: "worker",
			task: "ignore-term delay:10000",
			mode: "background",
			scope: "user",
		});
		const backgroundId = (background.details as AgentToolDetails).records[0]!.agentId;
		for (let attempt = 0; attempt < 500 && manager?.get(backgroundId)?.status !== "running"; attempt++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		const stopped = await stopTool.execute("stop", { agentId: backgroundId });
		expect(getMessageText(stopped)).toContain(`Agent ${backgroundId}: stopped`);
		expect(getMessageText(stopped)).toContain(`Shared: ${manager!.sharedFilePath}`);
		expect(manager?.get(backgroundId)?.status).toBe("stopped");

		const existingAgentIds = new Set(manager?.list().map((record) => record.agentId) ?? []);
		const controller = new AbortController();
		const execution = startTool.execute(
			"abort",
			{ agent: "worker", task: "ignore-term delay:10000", mode: "foreground", scope: "user" },
			controller.signal,
		);
		let foregroundId: string | undefined;
		for (let attempt = 0; attempt < 500 && foregroundId === undefined; attempt++) {
			foregroundId = manager?.list().find((record) => !existingAgentIds.has(record.agentId))?.agentId;
			if (foregroundId === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		if (!foregroundId) throw new Error("Foreground agent was not registered");
		// Wait for real child output (persisted in the child session file) before
		// aborting, so the signal reaches a running process.
		await waitForChildSessionOutput(manager!, foregroundId, "started");
		controller.abort();
		const result = await execution;
		expect((result.details as AgentToolDetails).records[0]).toMatchObject({
			agentId: foregroundId,
			status: "stopped",
		});
	});

	it("queues batch work at configured concurrency and preserves worktree-relative cwd", async () => {
		let manager: AgentManager | undefined;
		let maximumActive = 0;
		const terminalCleanupStates = new Map<
			string,
			{ worktreePath: string | undefined; cleanupError: string | undefined }
		>();
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						createManager: (options) => {
							manager = new AgentManager({
								...options,
								rootDir: extraRoots[0]!,
								concurrency: 1,
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							manager.subscribe((event) => {
								maximumActive = Math.max(maximumActive, manager?.getActiveCount() ?? 0);
								if (event.status === "queued" || event.status === "running") return;
								const terminal = manager?.get(event.agentId);
								terminalCleanupStates.set(event.agentId, {
									worktreePath: terminal?.worktreePath,
									cleanupError: terminal?.cleanupError,
								});
							});
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		extraRoots.push(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-e2e-state-")));
		execFileSync("git", ["init"], { cwd: harness.tempDir });
		fs.mkdirSync(path.join(harness.tempDir, "packages", "worker"), { recursive: true });
		fs.writeFileSync(path.join(harness.tempDir, "README.md"), "test\n");
		fs.writeFileSync(path.join(harness.tempDir, "packages", "worker", "README.md"), "worker\n");
		execFileSync("git", ["add", "README.md", "packages/worker/README.md"], { cwd: harness.tempDir });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], {
			cwd: harness.tempDir,
		});
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const userAgentDir = path.join(process.env.PI_CODING_AGENT_DIR, "agents");
		fs.mkdirSync(userAgentDir, { recursive: true });
		fs.writeFileSync(
			path.join(userAgentDir, "worker.md"),
			"---\nname: worker\ndescription: Worktree worker\nisolation: worktree\n---\nWork in isolation.\n",
		);
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage("first worktree notification handled"),
			fauxAssistantMessage("second worktree notification handled"),
		]);
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		if (!startTool) throw new Error("agent_spawn was not active");
		const launched = await startTool.execute("batch", {
			tasks: [
				{ agent: "worker", task: "delay:80 first", cwd: "packages/worker" },
				{ agent: "worker", task: "delay:80 second", cwd: "packages/worker" },
			],
			mode: "background",
			scope: "user",
		});
		const records = (launched.details as AgentToolDetails).records;
		for (const record of records) await waitForTerminal(manager!, record.agentId);

		expect(maximumActive).toBe(1);
		for (const record of records) {
			const terminal = manager!.get(record.agentId)!;
			expect(terminal.worktreeBranch).toBe(`pi-subagent/${record.agentId}`);
			expect(terminal.cleanupError).toBeUndefined();
			expect(terminal.worktreePath).toBeUndefined();
			expect(terminalCleanupStates.get(record.agentId)).toEqual({
				worktreePath: undefined,
				cleanupError: undefined,
			});
			expect(fs.readFileSync(terminal.childSessionPath!, "utf8")).toContain(
				path.join(extraRoots[0]!, "worktrees", record.agentId, "packages", "worker"),
			);
		}
	});

	it("applies concurrency lines from the main session and ignores child sessions", async () => {
		let stateRoot = "";
		let manager: AgentManager | undefined;
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						createManager: (options) => {
							manager = new AgentManager({
								...options,
								rootDir: stateRoot,
								parentSessionId: "e2e-parent",
								concurrency: 1,
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		await harness.session.bindExtensions({});
		const filePath = sharedFilePath(stateRoot, "e2e-parent");

		appendLine(filePath, { type: "concurrency", value: 9, from: "agent-child" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(manager?.getConcurrency()).toBe(1);

		appendLine(filePath, { type: "concurrency", value: 2, from: "e2e-parent" });
		await vi.waitFor(() => expect(manager?.getConcurrency()).toBe(2), { timeout: 5000, interval: 10 });
	});

	it("injects notes addressed to the main session and ignores other recipients", async () => {
		let stateRoot = "";
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						notificationDebounceMs: 30,
						createManager: (options) => {
							return new AgentManager({
								...options,
								rootDir: stateRoot,
								parentSessionId: "e2e-parent",
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		harness.setResponses([fauxAssistantMessage("parent note handled")]);
		await harness.session.bindExtensions({});
		const filePath = sharedFilePath(stateRoot, "e2e-parent");

		appendNoteLine(filePath, { to: "agent-elsewhere", from: "agent-a", text: "private to someone else" });
		appendNoteLine(filePath, { to: "e2e-parent", from: "agent-a", text: "status update for the main session" });
		appendNoteLine(filePath, { to: "e2e-parent", from: "e2e-parent", text: "echo of my own note" });

		await vi.waitFor(
			() => {
				const injections = harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE,
				);
				expect(injections).toHaveLength(1);
				expect(getMessageText(injections[0])).toContain("status update for the main session");
			},
			{ timeout: 5000, interval: 10 },
		);
		const injected = harness.session.messages
			.filter((message) => message.role === "custom" && message.customType === NOTE_CUSTOM_TYPE)
			.map((message) => getMessageText(message))
			.join("\n");
		expect(injected).toContain("could not be delivered: unknown agent agent-elsewhere");
		expect(injected).toContain("private to someone else");
		expect(injected).not.toContain("echo of my own note");
		expect(getAssistantTexts(harness)).toContain("parent note handled");
	});

	it("wakes terminal agents from notes, coalesces pending notes, and advises on unknown recipients", async () => {
		const managers: AgentManager[] = [];
		let stateRoot = "";
		const harness = await createHarness({
			extensionFactories: [
				{
					name: "pi-subagent",
					factory: createPiSubagent({
						notificationDebounceMs: 30,
						createManager: (options) => {
							const manager = new AgentManager({
								...options,
								rootDir: stateRoot,
								parentSessionId: "e2e-parent",
								invocation: { command: process.execPath, prefixArgs: [fakePiPath] },
								killGraceMs: 40,
							});
							managers.push(manager);
							return manager;
						},
					}),
				},
			],
		});
		harnesses.push(harness);
		stateRoot = path.join(harness.tempDir, "subagent-state");
		process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
		const projectAgentPath = path.join(harness.tempDir, ".pi", "agents", "worker.md");
		fs.mkdirSync(path.dirname(projectAgentPath), { recursive: true });
		fs.writeFileSync(
			projectAgentPath,
			"---\nname: worker\ndescription: E2E worker\ntools: read\n---\nDo the delegated work.\n",
		);
		harness.setResponses([
			fauxAssistantMessage("completion handled"),
			fauxAssistantMessage("wake completion handled"),
			fauxAssistantMessage("unknown advisory handled"),
		]);
		await harness.session.bindExtensions({});
		const filePath = sharedFilePath(stateRoot, "e2e-parent");
		const startTool = harness.session.state.tools.find((tool) => tool.name === "agent_spawn");
		if (!startTool) throw new Error("agent_spawn was not active");
		const launched = await startTool.execute("launch", {
			agent: "worker",
			task: "complete locally delay:600",
			mode: "background",
			scope: "project",
		});
		const agentId = (launched.details as AgentToolDetails).records[0]!.agentId;

		// While the agent runs, a note to it belongs to the agent's own watcher;
		// the parent must not be involved.
		await vi.waitFor(
			() => {
				expect(managers[0]!.get(agentId)?.status).toBe("running");
			},
			{ timeout: 5000, interval: 5 },
		);
		appendNoteLine(filePath, { to: agentId, from: "agent-ghost", text: "note to a running agent" });
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(noteInjections(harness)).toHaveLength(0);

		await waitForTerminal(managers[0]!, agentId);
		await vi.waitFor(
			() => {
				expect(getMessageText(noteInjections(harness)[0]!)).toContain(`Subagent ${agentId} completed`);
			},
			{ timeout: 5000, interval: 10 },
		);
		const firstRunId = managers[0]!.get(agentId)!.runId;

		// Notes arriving for a terminal agent wake it in the background; two
		// notes appended together become one resumed prompt.
		appendNoteLine(filePath, { to: agentId, from: "agent-ghost", text: "please come back" });
		appendNoteLine(filePath, { to: agentId, from: "e2e-parent", text: "also check refresh" });
		await vi.waitFor(
			() => {
				const current = managers[0]!.get(agentId);
				expect(current?.runId).not.toBe(firstRunId);
				expect(current?.status).toBe("completed");
			},
			{ timeout: 5000, interval: 10 },
		);
		await vi.waitFor(
			() => {
				expect(noteInjections(harness)).toHaveLength(2);
				expect(getMessageText(noteInjections(harness)[1]!)).toContain(`Subagent ${agentId} completed`);
			},
			{ timeout: 5000, interval: 10 },
		);
		const wokeSession = fs.readFileSync(managers[0]!.get(agentId)!.childSessionPath!, "utf8");
		expect(wokeSession).toContain("please come back");
		expect(wokeSession).toContain("also check refresh");
		expect(getAssistantTexts(harness)).toContain("completion handled");
		expect(getAssistantTexts(harness)).toContain("wake completion handled");

		// Unknown recipients fall back to a parent advisory instead of disappearing.
		appendNoteLine(filePath, { to: "agent-nowhere", from: "agent-ghost", text: "no such agent" });
		await vi.waitFor(
			() => {
				expect(noteInjections(harness)).toHaveLength(3);
				const text = getMessageText(noteInjections(harness)[2]!);
				expect(text).toContain("could not be delivered: unknown agent agent-nowhere");
				expect(text).toContain("no such agent");
			},
			{ timeout: 5000, interval: 10 },
		);
		expect(getAssistantTexts(harness)).toContain("unknown advisory handled");
	});

	it("delivers only live appends to a child; notes from before startup are never replayed", async () => {
		const rootDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-child-notes-")), "state");
		extraRoots.push(path.dirname(rootDir));
		const parentSessionId = "parent-child-notes";
		const agentId = "agent-child-notes";
		const filePath = sharedFilePath(rootDir, parentSessionId);
		// Notes written while this agent was not running stay in the file and are
		// never replayed to the child; replaying at startup once raced the launch
		// prompt and crashed resume with "Agent is already processing".
		appendNoteLine(filePath, { to: agentId, from: parentSessionId, text: "written while offline" });
		appendNoteLine(filePath, { to: "agent-other", from: parentSessionId, text: "not for this agent" });
		appendNoteLine(filePath, { to: agentId, from: agentId, text: "echo from self" });
		const previousRoot = process.env.PI_SUBAGENT_ROOT_DIR;
		const previousContext = process.env.PI_AGENT_CONTEXT;
		process.env.PI_SUBAGENT_ROOT_DIR = rootDir;
		process.env.PI_AGENT_CONTEXT = JSON.stringify({
			version: 2,
			agentId,
			runId: "run-child-notes",
			parentSessionId,
			metadata: {},
		});
		try {
			const harness = await createHarness({
				extensionFactories: [{ name: "pi-subagent", factory: createPiSubagent() }],
			});
			harnesses.push(harness);
			process.env.PI_CODING_AGENT_DIR = path.join(harness.tempDir, "agent-home");
			harness.setResponses([
				fauxAssistantMessage("first live note handled"),
				fauxAssistantMessage("second live note handled"),
			]);
			await harness.session.bindExtensions({});

			// Give the watcher time to prove the backlog never arrives.
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(noteInjections(harness)).toHaveLength(0);

			appendNoteLine(filePath, { to: agentId, from: parentSessionId, text: "live instruction" });
			await vi.waitFor(
				() => {
					expect(noteInjections(harness)).toHaveLength(1);
					expect(getMessageText(noteInjections(harness)[0]!)).toContain("live instruction");
				},
				{ timeout: 5000, interval: 10 },
			);
			expect(getAssistantTexts(harness)).toContain("first live note handled");

			// Live lines for other recipients or from self stay filtered.
			appendNoteLine(filePath, { to: "agent-other", from: parentSessionId, text: "still not for this agent" });
			appendNoteLine(filePath, { to: agentId, from: agentId, text: "live echo from self" });
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(noteInjections(harness)).toHaveLength(1);

			appendNoteLine(filePath, { to: agentId, from: parentSessionId, text: "second live instruction" });
			await vi.waitFor(
				() => {
					expect(noteInjections(harness)).toHaveLength(2);
					expect(getMessageText(noteInjections(harness)[1]!)).toContain("second live instruction");
				},
				{ timeout: 5000, interval: 10 },
			);
			expect(getAssistantTexts(harness)).toContain("second live note handled");
		} finally {
			if (previousRoot === undefined) delete process.env.PI_SUBAGENT_ROOT_DIR;
			else process.env.PI_SUBAGENT_ROOT_DIR = previousRoot;
			if (previousContext === undefined) delete process.env.PI_AGENT_CONTEXT;
			else process.env.PI_AGENT_CONTEXT = previousContext;
		}
	});
});
