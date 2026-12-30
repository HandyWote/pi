import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager, buildChildSpawnOptions, getWorkerModelsPath, writeWorkerModels } from "../src/manager.ts";
import {
	type AgentLine,
	appendLine,
	ensureSharedFile,
	latestAgentLines,
	type NoteLine,
	notesFromLines,
	readSharedLines,
	type SessionLine,
	type SharedLine,
	sharedFilePath,
} from "../src/shared.ts";
import { SUPERVISOR_FD_ENV, SUPERVISOR_STDIO_SLOT } from "../src/supervisor-watchdog.ts";
import {
	type AgentDefinition,
	type AgentLifecycleEvent,
	type AgentRecord,
	type AgentStatus,
	readAgentContext,
} from "../src/types.ts";
import { WorktreeService } from "../src/worktree.ts";

const fixturePath = fileURLToPath(new URL("fixtures/fake-pi.mjs", import.meta.url));
const crashParentPath = fileURLToPath(new URL("fixtures/crash-parent.ts", import.meta.url));
const tempRoots: string[] = [];
const definition: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	tools: ["read"],
	model: "faux-model",
	systemPrompt: "Complete the delegated task.",
	source: "user",
	filePath: "/tmp/worker.md",
	isolation: "none",
};

function temporaryDirectory(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-manager-"));
	tempRoots.push(root);
	return root;
}

function stateRoot(root: string): string {
	return path.join(root, "state");
}

/** pi session directory the children share with the parent. */
function parentSessionDir(root: string): string {
	return path.join(root, "parent-sessions");
}

function createManager(
	root: string,
	overrides: Partial<ConstructorParameters<typeof AgentManager>[0]> = {},
): AgentManager {
	return new AgentManager({
		rootDir: stateRoot(root),
		parentSessionId: "parent-1",
		parentSessionDir: parentSessionDir(root),
		defaultCwd: root,
		invocation: { command: process.execPath, prefixArgs: [fixturePath] },
		killGraceMs: 40,
		...overrides,
	});
}

function sharedFile(root: string, sessionId = "parent-1"): string {
	return sharedFilePath(stateRoot(root), sessionId);
}

function sharedLines(root: string, sessionId = "parent-1"): SharedLine[] {
	return readSharedLines(sharedFile(root, sessionId));
}

function latestAgent(root: string, agentId: string): AgentLine | undefined {
	return latestAgentLines(sharedLines(root)).get(agentId);
}

/**
 * Write the shared file the way a previous process would have left it, so a
 * fresh manager can be asked what it recovers from it. Seeded agent lines must
 * name a real built-in agent: recovery reloads the prompt from the definition
 * source instead of storing it in the file.
 */
function seedSharedFile(root: string, lines: AgentLine[], sessionId = "parent-1"): string {
	const filePath = sharedFile(root, sessionId);
	ensureSharedFile(filePath, { type: "session", parentSessionId: sessionId });
	for (const line of lines) appendLine(filePath, line);
	return filePath;
}

function storedAgentLine(
	root: string,
	agentId: string,
	status: AgentStatus,
	overrides: Partial<AgentLine> = {},
): AgentLine {
	const now = new Date().toISOString();
	return {
		type: "agent",
		agentId,
		runId: `run-${agentId}`,
		task: "seeded task",
		mode: "background",
		status,
		cwd: root,
		name: "worker",
		source: "built-in",
		filePath: "built-in:worker",
		isolation: "none",
		sessionDir: parentSessionDir(root),
		metadata: {},
		createdAt: now,
		updatedAt: now,
		notified: false,
		lifecycleEventId: `event-${agentId}`,
		...overrides,
	};
}

/** In-memory record for store writes that must not go through a spawn. */
function storedRecord(root: string, agentId: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
	const now = new Date().toISOString();
	return {
		agentId,
		runId: `run-${agentId}`,
		parentSessionId: "parent-1",
		definition: {
			name: "worker",
			description: "Seeded worker",
			systemPrompt: "Complete the delegated task.",
			source: "built-in",
			filePath: "built-in:worker",
			isolation: "none",
		},
		task: "seeded task",
		mode: "background",
		status: "completed",
		cwd: root,
		isolation: "none",
		metadata: {},
		createdAt: now,
		updatedAt: now,
		childSessionId: agentId,
		childSessionDir: parentSessionDir(root),
		notified: false,
		lifecycleEventId: `event-${agentId}`,
		...overrides,
	};
}

/** Content of the child session file the record points at. */
function sessionText(record: AgentRecord): string {
	if (!record.childSessionPath) throw new Error(`Agent ${record.agentId} has no child session file`);
	return fs.readFileSync(record.childSessionPath, "utf8");
}

async function waitForRunning(manager: AgentManager, agentId: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const record = manager.get(agentId);
		if (record?.status === "running" && record.pid !== undefined) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Agent ${agentId} did not start running`);
}

/**
 * Wait until the child has durably written its first assistant message. File
 * existence is not enough: a heavily loaded runner can SIGKILL the child
 * between its preamble writes and the first message persist, losing the
 * content this test then asserts survived the stop.
 */
async function waitForChildSession(root: string, agentId: string): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		for (const entry of fs.readdirSync(parentSessionDir(root))) {
			if (!entry.endsWith(`${agentId}.jsonl`)) continue;
			if (fs.readFileSync(path.join(parentSessionDir(root), entry), "utf8").includes("started")) return;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`Agent ${agentId} did not write its child session file`);
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: unknown) {
		return error instanceof Error && "code" in error && error.code !== "ESRCH";
	}
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of tempRoots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("AgentManager", () => {
	it("runs a foreground agent and appends one agent line per state change", async () => {
		const root = temporaryDirectory();
		const events: AgentLifecycleEvent[] = [];
		const manager = createManager(root, { onLifecycle: (event) => events.push(event) });
		await manager.initialize();

		const started = await manager.start(definition, {
			task: "inspect",
			mode: "foreground",
			metadata: { "external/correlation": "value" },
		});
		const completed = await started.completion;

		expect(started.record.status).toBe("queued");
		expect(completed.status).toBe("completed");
		expect(completed.agentId).toBe(started.record.agentId);
		// Execution details live in the child session file, not in the shared file.
		expect(sessionText(completed)).toContain("external/correlation");
		expect(events.map((event) => event.status)).toEqual(["queued", "running", "completed"]);
		expect(new Set(events.map((event) => event.eventId)).size).toBe(3);
		expect(new Set(events.map((event) => event.runId))).toEqual(new Set([started.record.runId]));
		expect(events.every((event) => event.metadata["external/correlation"] === "value")).toBe(true);

		// The shared file opens with help + session, then one agent line per change.
		const lines = sharedLines(root);
		expect(lines[0]?.type).toBe("help");
		expect(lines[1]?.type).toBe("session");
		const agentLines = lines.filter((line): line is AgentLine => line.type === "agent");
		expect(agentLines.map((line) => line.status)).toEqual(["queued", "running", "completed"]);
		expect(agentLines.every((line) => line.agentId === completed.agentId)).toBe(true);
		// Appends are chronological: updatedAt never goes backwards.
		expect(agentLines.map((line) => line.updatedAt)).toEqual([...agentLines.map((line) => line.updatedAt)].sort());
		const latest = latestAgent(root, completed.agentId);
		expect(latest?.status).toBe("completed");
		expect(latest?.sessionFile).toBe(completed.childSessionPath);
	});

	it("keeps the child session inside the parent session directory", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();

		const started = await manager.start(definition, { task: "inspect", mode: "foreground" });
		const completed = await started.completion;

		expect(completed.childSessionDir).toBe(parentSessionDir(root));
		// A child is an ordinary pi session: same id as the agent, file in the
		// parent's own session directory.
		expect(completed.childSessionId).toBe(completed.agentId);
		if (!completed.childSessionPath) throw new Error("Expected a child session path");
		expect(path.dirname(completed.childSessionPath)).toBe(parentSessionDir(root));
		expect(fs.existsSync(completed.childSessionPath)).toBe(true);
	});

	it("falls back to the parent transcript directory when no session directory is given", async () => {
		const root = temporaryDirectory();
		const transcriptDir = path.join(root, "pi-sessions");
		fs.mkdirSync(transcriptDir, { recursive: true });
		const parentSessionFile = path.join(transcriptDir, "parent.jsonl");
		const manager = createManager(root, { parentSessionDir: undefined, parentSessionFile });
		await manager.initialize();

		const started = await manager.start(definition, { task: "inspect", mode: "foreground" });
		const completed = await started.completion;

		expect(completed.childSessionDir).toBe(transcriptDir);
		if (!completed.childSessionPath) throw new Error("Expected a child session path");
		expect(path.dirname(completed.childSessionPath)).toBe(transcriptDir);
	});

	it("records the parent session file and process on the shared file's session line", async () => {
		const root = temporaryDirectory();
		const parentSessionFile = path.join(root, "parent-session.jsonl");
		const manager = createManager(root, { parentSessionFile });
		await manager.initialize();

		// The preamble is lazy: it appears with the first agent line, never on
		// plain initialize, so subagent sessions leave no empty shared file.
		expect(fs.existsSync(manager.sharedFilePath)).toBe(false);
		await manager.start(definition, { task: "session line", mode: "foreground" });

		const session = sharedLines(root).find((line): line is SessionLine => line.type === "session");

		expect(session).toMatchObject({ parentSessionId: "parent-1", parentSessionFile });
		// The owning process identity lets foreign sweeps fact-check liveness.
		expect(session?.parentProcess?.pid).toBe(process.pid);
		expect(session?.parentProcess?.processStartToken).toBeTruthy();
	});

	it("passes the state root to child processes through the environment", async () => {
		const root = temporaryDirectory();
		const probePath = path.join(root, "env-probe.mjs");
		const outputPath = path.join(root, "env-probe.txt");
		fs.writeFileSync(
			probePath,
			[
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(outputPath)}, process.env.PI_SUBAGENT_ROOT_DIR ?? "missing");`,
				'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
			].join("\n"),
		);
		const manager = createManager(root, { invocation: { command: process.execPath, prefixArgs: [probePath] } });
		await manager.initialize();

		const started = await manager.start(definition, { task: "env probe", mode: "foreground" });
		const completed = await started.completion;

		expect(completed.status).toBe("completed");
		expect(fs.readFileSync(outputPath, "utf8")).toBe(stateRoot(root));
	});

	it("passes the agent context and the supervisor pipe to child processes", async () => {
		const root = temporaryDirectory();
		const probePath = path.join(root, "context-probe.mjs");
		const outputPath = path.join(root, "context-probe.json");
		fs.writeFileSync(
			probePath,
			[
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify({
					fd: process.env.PI_SUBAGENT_SUPERVISOR_FD,
					context: process.env.PI_AGENT_CONTEXT,
				}));`,
				'process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
			].join("\n"),
		);
		const manager = createManager(root, { invocation: { command: process.execPath, prefixArgs: [probePath] } });
		await manager.initialize();

		const started = await manager.start(definition, {
			task: "context probe",
			mode: "foreground",
			metadata: { correlation: "opaque" },
		});
		await started.completion;

		const probe = JSON.parse(fs.readFileSync(outputPath, "utf8")) as { fd?: string; context?: string };
		// The supervisor pipe lives in the fourth stdio slot; the parent keeps the
		// write end open so the child sees EOF when the parent dies.
		expect(probe.fd).toBe(String(SUPERVISOR_STDIO_SLOT));
		expect(SUPERVISOR_FD_ENV).toBe("PI_SUBAGENT_SUPERVISOR_FD");
		const context = readAgentContext(probe.context);
		expect(context?.agentId).toBe(started.record.agentId);
		expect(context?.parentSessionId).toBe("parent-1");
		expect(context?.metadata).toEqual({ correlation: "opaque" });

		// The spawn options are pure: existing env survives, the fd number is
		// injected, and stdio carries the extra pipe slot.
		const spawnOptions = buildChildSpawnOptions({ PATH: "/usr/bin" }, root, SUPERVISOR_STDIO_SLOT);
		expect(spawnOptions.cwd).toBe(root);
		expect(spawnOptions.env.PATH).toBe("/usr/bin");
		expect(spawnOptions.env[SUPERVISOR_FD_ENV]).toBe(String(SUPERVISOR_STDIO_SLOT));
		expect(spawnOptions.stdio).toHaveLength(SUPERVISOR_STDIO_SLOT + 1);
		expect(spawnOptions.shell).toBe(false);
	});

	it("does not persist or launch an already-aborted start", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const controller = new AbortController();
		controller.abort();

		await expect(
			manager.start(definition, { task: "must not run", mode: "foreground", signal: controller.signal }),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(manager.list()).toEqual([]);
		// Nothing was appended: the file still only holds its preamble.
		expect(sharedLines(root).filter((line) => line.type === "agent")).toEqual([]);
	});

	it("resolves relative invocation cwd from the parent session cwd", async () => {
		const root = temporaryDirectory();
		const nested = path.join(root, "packages", "worker");
		fs.mkdirSync(nested, { recursive: true });
		const manager = createManager(root);
		await manager.initialize();

		const started = await manager.start(definition, {
			task: "relative cwd",
			mode: "foreground",
			cwd: "packages/worker",
		});
		const completed = await started.completion;

		expect(completed.cwd).toBe(nested);
		// The child process reports its real cwd (macOS resolves the /var symlink
		// in the temporary directory), so normalize the expectation the same way.
		expect(sessionText(completed)).toContain(`cwd:${fs.realpathSync(nested)}`);
	});

	it("uses an environment launcher override for local source execution", async () => {
		const root = temporaryDirectory();
		vi.stubEnv("PI_SUBAGENT_COMMAND", process.execPath);
		vi.stubEnv("PI_SUBAGENT_PREFIX_ARGS", JSON.stringify([fixturePath]));
		const manager = createManager(root);
		await manager.initialize();

		const started = await manager.start(definition, { task: "source-launcher", mode: "foreground" });
		const completed = await started.completion;

		expect(completed.status).toBe("completed");
		expect(sessionText(completed)).toContain("finished Task: source-launcher");
	});

	it("stops a running agent when its start signal aborts", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const controller = new AbortController();
		const started = await manager.start(definition, {
			task: "ignore-term delay:10000",
			mode: "foreground",
			signal: controller.signal,
		});
		await waitForRunning(manager, started.record.agentId);
		await waitForChildSession(root, started.record.agentId);

		controller.abort();
		const stopped = await started.completion;

		expect(stopped.status).toBe("stopped");
		// Interrupting the agent must not destroy what it already wrote.
		expect(sessionText(stopped)).toContain("started");
		expect(latestAgent(root, stopped.agentId)?.status).toBe("stopped");
	});

	it("limits parallel work and notifies background completion once", async () => {
		const root = temporaryDirectory();
		let running = 0;
		let maximumRunning = 0;
		const notifications: string[] = [];
		const manager = createManager(root, {
			concurrency: 2,
			onLifecycle: (event) => {
				if (event.status === "running") {
					running++;
					maximumRunning = Math.max(maximumRunning, running);
				}
				if (["completed", "failed", "stopped", "interrupted"].includes(event.status)) running--;
			},
			onTerminal: (record) => notifications.push(record.agentId),
		});
		await manager.initialize();
		const starts = await Promise.all(
			Array.from({ length: 5 }, (_, index) =>
				manager.start(definition, { task: `delay:${60 + index}`, mode: "background" }),
			),
		);
		expect(["queued", "running"]).toContain(manager.get(starts[0]?.record.agentId ?? "")?.status);
		await Promise.all(starts.map((start) => start.completion));

		expect(maximumRunning).toBe(2);
		expect(notifications).toHaveLength(5);
		expect(new Set(notifications).size).toBe(5);
		// One completion note per background agent, seqs in file order.
		const notes = notesFromLines(sharedLines(root));
		expect(notes.map((note) => note.from)).toEqual(notifications);
		expect(notes.map((note) => note.seq)).toEqual([1, 2, 3, 4, 5]);
	});

	it("restores concurrency from the shared file and applies it to later scheduling", async () => {
		const root = temporaryDirectory();
		const filePath = sharedFile(root);
		ensureSharedFile(filePath, { type: "session", parentSessionId: "parent-1" });
		appendLine(filePath, { type: "concurrency", value: 3, from: "parent-1" });
		appendLine(filePath, { type: "concurrency", value: 9, from: "agent-child" });
		const manager = createManager(root, { concurrency: 1 });
		await manager.initialize();

		expect(manager.getConcurrency()).toBe(3);
	});

	it("raises concurrency at runtime and drains queued agents", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root, { concurrency: 1 });
		await manager.initialize();
		const starts = await Promise.all(
			Array.from({ length: 3 }, (_, index) =>
				manager.start(definition, { task: `delay:150 count:${index}`, mode: "background" }),
			),
		);
		for (let attempt = 0; attempt < 200 && manager.getActiveCount() !== 1; attempt++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		expect(manager.getActiveCount()).toBe(1);

		manager.setConcurrency(3);
		for (let attempt = 0; attempt < 200 && manager.getActiveCount() !== 3; attempt++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		expect(manager.getActiveCount()).toBe(3);
		await Promise.all(starts.map((start) => start.completion));
		expect(() => manager.setConcurrency(0)).toThrow("Invalid subagent concurrency");
	});

	it("leaves one pointer note per background agent and none for foreground agents", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();

		const background = await manager.start(definition, { task: "inspect", mode: "background" });
		const backgroundRecord = await background.completion;
		const foreground = await manager.start(definition, { task: "inspect", mode: "foreground" });
		const foregroundRecord = await foreground.completion;

		const notes = notesFromLines(sharedLines(root));
		expect(notes).toHaveLength(1);
		const note = notes[0];
		if (!note) throw new Error("Expected one completion note");
		expect(note).toMatchObject({ to: "parent-1", from: backgroundRecord.agentId, seq: 1 });
		expect(note.text).toContain(backgroundRecord.agentId);
		expect(note.text).toContain("completed");
		// The note is a pointer: the durable child session, no result text.
		expect(note.text).toContain(backgroundRecord.childSessionPath ?? "");
		expect(note.text).not.toContain("finished");
		expect(notes.some((entry) => entry.from === foregroundRecord.agentId)).toBe(false);
	});

	it("stops stubborn agents with forced termination and keeps the child session", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, {
			task: "ignore-term delay:10000",
			mode: "background",
		});
		await waitForRunning(manager, started.record.agentId);
		await waitForChildSession(root, started.record.agentId);

		const stopped = await manager.stop(started.record.agentId);

		expect(stopped.status).toBe("stopped");
		expect(sessionText(stopped)).toContain("started");
		await expect(manager.stop(stopped.agentId)).rejects.toThrow("not running");
	});

	it("does not retry failures and explicitly resumes the same child session", async () => {
		const root = temporaryDirectory();
		const events: AgentLifecycleEvent[] = [];
		const manager = createManager(root, { onLifecycle: (event) => events.push(event) });
		await manager.initialize();
		const started = await manager.start(definition, { task: "fail", mode: "background" });
		const failed = await started.completion;
		const firstRunId = failed.runId;
		expect(failed.status).toBe("failed");
		expect(events.filter((event) => event.status === "running")).toHaveLength(1);

		const resumed = await manager.resume(failed.agentId, "resumed", "foreground");
		const completed = await resumed.completion;

		expect(completed.agentId).toBe(failed.agentId);
		expect(completed.runId).not.toBe(firstRunId);
		expect(completed.childSessionId).toBe(failed.childSessionId);
		expect(completed.status).toBe("completed");
		expect(sessionText(completed)).toContain("prior-context:true");
		expect(fs.readFileSync(completed.childSessionPath ?? "", "utf8")).toContain("Task: resumed");
		expect(events.filter((event) => event.status === "running")).toHaveLength(2);
		expect(new Set(events.map((event) => event.runId))).toEqual(new Set([firstRunId, completed.runId]));

		// History is per run: two running lines, current truth from the last line.
		const runLines = sharedLines(root).filter(
			(line): line is AgentLine => line.type === "agent" && line.agentId === failed.agentId,
		);
		expect(runLines.filter((line) => line.status === "running").map((line) => line.runId)).toEqual([
			firstRunId,
			completed.runId,
		]);
		expect(latestAgent(root, failed.agentId)?.status).toBe("completed");
		expect(latestAgent(root, failed.agentId)?.runId).toBe(completed.runId);
		// The failed background run left its completion note; the foreground
		// resume does not add another one.
		const notes = notesFromLines(sharedLines(root));
		expect(notes.filter((note) => note.from === failed.agentId)).toHaveLength(1);
	});

	it("refuses resume when the durable child session is missing", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, { task: "initial", mode: "foreground" });
		const completed = await started.completion;
		if (!completed.childSessionPath) throw new Error("Expected a child session path");
		fs.rmSync(completed.childSessionPath);

		await expect(manager.resume(completed.agentId, "must not restart")).rejects.toThrow(
			"durable child session is unavailable",
		);
		expect(manager.get(completed.agentId)?.status).toBe("completed");
	});

	it("wakes a terminal agent from coalesced notes as one background run", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, { task: "fail", mode: "background" });
		const failed = await started.completion;
		const failures: string[] = [];
		const note = (seq: number, text: string): NoteLine => ({
			type: "note",
			seq,
			to: failed.agentId,
			from: "parent-1",
			text,
			timestamp: new Date().toISOString(),
		});

		manager.receiveNote(note(1, "first follow-up"), (message) => failures.push(message));
		manager.receiveNote(note(2, "second follow-up"), (message) => failures.push(message));
		await vi.waitFor(() => expect(manager.get(failed.agentId)?.runId).not.toBe(failed.runId), {
			timeout: 5000,
		});
		await vi.waitFor(() => expect(manager.get(failed.agentId)?.status).toBe("completed"), {
			timeout: 5000,
		});
		const record = manager.get(failed.agentId)!;
		expect(record.mode).toBe("background");
		expect(failures).toEqual([]);
		expect(sessionText(record)).toContain("first follow-up");
		expect(sessionText(record)).toContain("second follow-up");
	});

	it("merges notes into a queued agent's pending prompt", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root, { concurrency: 1 });
		await manager.initialize();
		const blocker = await manager.start(definition, { task: "ignore-term delay:10000", mode: "background" });
		await waitForRunning(manager, blocker.record.agentId);
		const queued = await manager.start(definition, { task: "delay:10 original task", mode: "background" });
		const failures: string[] = [];
		manager.receiveNote(
			{
				type: "note",
				seq: 1,
				to: queued.record.agentId,
				from: "parent-1",
				text: "queued addition",
				timestamp: new Date().toISOString(),
			},
			(message) => failures.push(message),
		);
		manager.setConcurrency(2);
		const completed = await queued.completion;
		await manager.stop(blocker.record.agentId);

		expect(completed.status).toBe("completed");
		expect(failures).toEqual([]);
		expect(sessionText(completed)).toContain("original task");
		expect(sessionText(completed)).toContain("queued addition");
	});

	it("reports wake failures instead of restarting unusable or untrusted agents", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root, { isProjectTrusted: () => false });
		await manager.initialize();
		const started = await manager.start(definition, { task: "delay:10", mode: "foreground" });
		const completed = await started.completion;
		if (!completed.childSessionPath) throw new Error("Expected a child session path");
		fs.rmSync(completed.childSessionPath);
		const missingFailures: string[] = [];
		manager.receiveNote(
			{
				type: "note",
				seq: 1,
				to: completed.agentId,
				from: "parent-1",
				text: "cannot wake",
				timestamp: new Date().toISOString(),
			},
			(message) => missingFailures.push(message),
		);
		await vi.waitFor(() => expect(missingFailures).toHaveLength(1), { timeout: 5000 });
		expect(missingFailures[0]).toContain("durable child session is unavailable");
		expect(manager.get(completed.agentId)?.status).toBe("completed");

		const projectDefinition: AgentDefinition = {
			...definition,
			source: "project",
			filePath: path.join(root, "worker.md"),
		};
		const projectStarted = await manager.start(projectDefinition, { task: "delay:10", mode: "background" });
		const projectCompleted = await projectStarted.completion;
		const trustFailures: string[] = [];
		manager.receiveNote(
			{
				type: "note",
				seq: 2,
				to: projectCompleted.agentId,
				from: "parent-1",
				text: "must not wake",
				timestamp: new Date().toISOString(),
			},
			(message) => trustFailures.push(message),
		);
		await vi.waitFor(() => expect(trustFailures).toHaveLength(1), { timeout: 5000 });
		expect(trustFailures[0]).toContain("project is not trusted");
		expect(manager.get(projectCompleted.agentId)?.status).toBe("completed");
	});

	it("records spawn errors as failed instead of completed", async () => {
		const root = temporaryDirectory();
		const events: AgentLifecycleEvent[] = [];
		const manager = createManager(root, {
			invocation: { command: path.join(root, "missing-pi"), prefixArgs: [] },
			onLifecycle: (event) => events.push(event),
		});
		await manager.initialize();

		const started = await manager.start(definition, { task: "cannot spawn", mode: "foreground" });
		const failed = await started.completion;

		expect(failed.status).toBe("failed");
		expect(failed.error).toMatch(/ENOENT|not found|spawn/i);
		expect(events.some((event) => event.status === "completed")).toBe(false);
		expect(latestAgent(root, failed.agentId)?.status).toBe("failed");
	});

	it("keeps successful stderr diagnostics out of terminal error state", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, { task: "benign-stderr", mode: "foreground" });

		const completed = await started.completion;

		expect(completed.status).toBe("completed");
		expect(completed.error).toBeUndefined();
	});

	it("completes a settled agent whose process does not exit", async () => {
		const root = temporaryDirectory();
		const notifications: AgentRecord[] = [];
		const manager = createManager(root, { onTerminal: (record) => notifications.push(record) });
		await manager.initialize();
		const started = await manager.start(definition, {
			task: "settle-hang ignore-term",
			mode: "background",
		});

		const completed = await started.completion;

		expect(completed.status).toBe("completed");
		expect(sessionText(completed)).toContain("finished Task: settle-hang ignore-term");
		expect(notifications).toHaveLength(1);
		expect(manager.getActiveCount()).toBe(0);
		expect(notesFromLines(sharedLines(root))).toHaveLength(1);
	});

	it("keeps terminal records across a reload", async () => {
		const root = temporaryDirectory();
		const sessionDir = parentSessionDir(root);
		fs.mkdirSync(sessionDir, { recursive: true });
		const childSessionPath = path.join(sessionDir, "agent-kept.jsonl");
		fs.writeFileSync(childSessionPath, `${JSON.stringify({ type: "session", id: "agent-kept" })}\n`);
		const filePath = seedSharedFile(root, [
			storedAgentLine(root, "agent-kept", "completed", { sessionFile: childSessionPath }),
		]);

		const manager = createManager(root);
		await manager.initialize();

		const restored = manager.get("agent-kept");
		expect(restored?.status).toBe("completed");
		expect(restored?.childSessionPath).toBe(childSessionPath);
		// The prompt is reloaded from the built-in definition; the shared file
		// never holds a second copy of it.
		expect(restored?.definition.systemPrompt).toContain("Complete only the delegated task");
		expect(fs.existsSync(filePath)).toBe(true);
		expect(sharedLines(root).filter((line) => line.type === "agent")).toHaveLength(1);
	});

	it("clears leftover live state on initialize and keeps the child session", async () => {
		const root = temporaryDirectory();
		const sessionDir = parentSessionDir(root);
		fs.mkdirSync(sessionDir, { recursive: true });
		const childSessionPath = path.join(sessionDir, "agent-orphan.jsonl");
		fs.writeFileSync(childSessionPath, `${JSON.stringify({ type: "session", id: "agent-orphan" })}\n`);
		const orphan = storedAgentLine(root, "agent-orphan", "running", { sessionDir });
		const filePath = seedSharedFile(root, [orphan]);
		fs.mkdirSync(path.join(stateRoot(root), "prompts"), { recursive: true });
		fs.writeFileSync(path.join(stateRoot(root), "prompts", "agent-orphan.md"), "prompt\n");
		const manager = createManager(root);

		await manager.initialize();

		// A crash leftover is never resumed: it is terminated, then dropped.
		expect(manager.get(orphan.agentId)).toBeUndefined();
		expect(manager.list()).toEqual([]);
		expect(manager.getActiveCount()).toBe(0);
		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.existsSync(path.join(stateRoot(root), "shared"))).toBe(true);
		expect(fs.existsSync(path.join(stateRoot(root), "prompts", "agent-orphan.md"))).toBe(false);
		// Child session files are ordinary pi sessions; teardown keeps them.
		expect(fs.existsSync(childSessionPath)).toBe(true);
	});

	it("terminates a surviving child before recovering a crashed parent session", async () => {
		const root = temporaryDirectory();
		const resultPath = path.join(root, "crash-result.json");
		// The crashed session recorded a user agent; recovery reloads its prompt
		// from the definition file, so the file must exist and parse.
		fs.writeFileSync(
			path.join(root, "worker.md"),
			["---", "name: worker", "description: Crash recovery worker", "---", "Wait for recovery."].join("\n"),
		);
		execFileSync(process.execPath, ["--experimental-strip-types", crashParentPath, root, resultPath, fixturePath], {
			timeout: 5000,
		});
		const result = JSON.parse(fs.readFileSync(resultPath, "utf8")) as { agentId: string; pid: number };
		expect(processIsAlive(result.pid)).toBe(true);

		const manager = createManager(root);
		await manager.initialize();

		expect(manager.get(result.agentId)).toBeUndefined();
		expect(processIsAlive(result.pid)).toBe(false);
		expect(fs.existsSync(sharedFile(root))).toBe(false);
	});

	it("terminates a child spawned before its PID could be persisted", async () => {
		const root = temporaryDirectory();
		const resultPath = path.join(root, "launch-crash-result.json");
		fs.writeFileSync(
			path.join(root, "worker.md"),
			["---", "name: worker", "description: Crash recovery worker", "---", "Wait for recovery."].join("\n"),
		);
		execFileSync(
			process.execPath,
			["--experimental-strip-types", crashParentPath, root, resultPath, fixturePath, "block-probe"],
			{ timeout: 5000 },
		);
		const result = JSON.parse(fs.readFileSync(resultPath, "utf8")) as { agentId: string; pid: number };
		expect(processIsAlive(result.pid)).toBe(true);

		try {
			// The crashed parent died before the identity was persisted: the only
			// durable trace is a queued agent line.
			const queuedLine = latestAgent(root, result.agentId);
			expect(queuedLine?.status).toBe("queued");
			expect(queuedLine?.pid).toBeUndefined();

			const manager = createManager(root);
			await manager.initialize();

			expect(manager.get(result.agentId)).toBeUndefined();
		} finally {
			if (processIsAlive(result.pid)) process.kill(result.pid, "SIGKILL");
			for (let attempt = 0; attempt < 100 && processIsAlive(result.pid); attempt++)
				await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(processIsAlive(result.pid)).toBe(false);
	});

	it("uses an injected Windows-style identity probe for safe recovery", async () => {
		const root = temporaryDirectory();
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		if (child.pid === undefined) throw new Error("Expected child pid");
		try {
			const token = "windows:638895000000000000";
			seedSharedFile(root, [
				storedAgentLine(root, "agent-windows-recovery", "running", {
					pid: child.pid,
					processStartToken: token,
				}),
			]);
			const unsafeManager = createManager(root, { processIdentityProbe: async () => undefined });
			await expect(unsafeManager.initialize()).rejects.toThrow("refusing unsafe recovery");
			expect(unsafeManager.get("agent-windows-recovery")?.status).toBe("running");
			const manager = createManager(root, {
				processIdentityProbe: async (pid) => (pid === child.pid && child.exitCode === null ? token : undefined),
			});

			await manager.initialize();

			expect(manager.get("agent-windows-recovery")).toBeUndefined();
			expect(processIsAlive(child.pid)).toBe(false);
		} finally {
			if (processIsAlive(child.pid)) process.kill(child.pid, "SIGKILL");
			for (let attempt = 0; attempt < 100 && processIsAlive(child.pid); attempt++)
				await new Promise((resolve) => setTimeout(resolve, 5));
		}
	});

	it("propagates parent shutdown to active children", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, { task: "delay:10000", mode: "foreground" });
		await waitForRunning(manager, started.record.agentId);

		await manager.shutdown();

		expect((await started.completion).status).toBe("interrupted");
	});

	it("cleans runtime state on destroy and keeps the shared file, directory, and child session", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		const started = await manager.start(definition, { task: "inspect", mode: "foreground" });
		const completed = await started.completion;
		expect(sessionText(completed)).toContain("finished Task: inspect");
		expect(fs.existsSync(sharedFile(root))).toBe(true);

		await manager.destroy();

		// The shared file and its directory stay readable for other sessions.
		expect(fs.existsSync(sharedFile(root))).toBe(true);
		expect(fs.existsSync(path.join(stateRoot(root), "shared"))).toBe(true);
		expect(sharedLines(root).filter((line) => line.type === "agent").length).toBeGreaterThan(0);
		expect(latestAgent(root, started.record.agentId)?.status).toBe("completed");
		expect(fs.existsSync(path.join(stateRoot(root), "prompts", `${started.record.agentId}.md`))).toBe(false);
		// Child sessions belong to pi's own session store, not to extension state.
		expect(fs.existsSync(completed.childSessionPath ?? "")).toBe(true);
		expect(manager.list()).toEqual([]);
	});

	it("ending one main session keeps another session's shared file and the common directory", async () => {
		const root = temporaryDirectory();
		const first = createManager(root, { parentSessionId: "parent-a" });
		const second = createManager(root, { parentSessionId: "parent-b" });
		await first.initialize();
		await second.initialize();
		const firstRun = await first.start(definition, { task: "first", mode: "foreground" });
		await firstRun.completion;
		const secondRun = await second.start(definition, { task: "second", mode: "foreground" });
		await secondRun.completion;

		await first.destroy();

		expect(fs.existsSync(sharedFile(root, "parent-a"))).toBe(true);
		expect(fs.existsSync(sharedFile(root, "parent-b"))).toBe(true);
		expect(fs.existsSync(path.join(stateRoot(root), "shared"))).toBe(true);
		expect(latestAgentLines(sharedLines(root, "parent-a")).get(firstRun.record.agentId)?.status).toBe("completed");
		expect(latestAgentLines(sharedLines(root, "parent-b")).get(secondRun.record.agentId)?.status).toBe("completed");

		const thirdRun = await second.start(definition, { task: "third", mode: "foreground" });
		await thirdRun.completion;
		expect(latestAgentLines(sharedLines(root, "parent-b")).get(thirdRun.record.agentId)?.status).toBe("completed");
		await second.destroy();
	});

	it("keeps the worker pool snapshot on destroy", async () => {
		const root = temporaryDirectory();
		const manager = createManager(root);
		await manager.initialize();
		await writeWorkerModels(stateRoot(root), [{ provider: "provider", id: "model", label: "Model" }]);
		expect(fs.existsSync(getWorkerModelsPath(stateRoot(root)))).toBe(true);

		await manager.destroy();

		// The pool is shared configuration, not session state: it survives shutdown.
		expect(fs.existsSync(getWorkerModelsPath(stateRoot(root)))).toBe(true);
	});

	it("skips stale worker pool entries and uses the first available one", async () => {
		const root = temporaryDirectory();
		await writeWorkerModels(stateRoot(root), [
			{ provider: "gone-provider", id: "gone-model" },
			{ provider: "live-provider", id: "live-model" },
		]);
		const manager = createManager(root, {
			availableModels: () => new Set(["live-provider/live-model"]),
		});
		await manager.initialize();

		const poolDefinition = { ...definition, model: undefined };
		const started = await manager.start(poolDefinition, { task: "inspect", mode: "foreground" });
		await started.completion;

		expect(started.record.model).toBe("live-provider/live-model");
		expect(latestAgent(root, started.record.agentId)?.model).toBe("live-provider/live-model");
		await manager.destroy();
	});

	it("falls back to the main-session model when every pool entry is stale", async () => {
		const root = temporaryDirectory();
		await writeWorkerModels(stateRoot(root), [{ provider: "gone-provider", id: "gone-model" }]);
		const manager = createManager(root, {
			availableModels: () => new Set(["live-provider/live-model"]),
		});
		await manager.initialize();

		const poolDefinition = { ...definition, model: undefined };
		const started = await manager.start(poolDefinition, { task: "inspect", mode: "foreground" });
		await started.completion;

		// No --model argument: the child inherits the main-session model.
		expect(started.record.model).toBeUndefined();
		// The stale snapshot is left untouched; /swarm owns pool rewrites.
		expect(fs.existsSync(getWorkerModelsPath(stateRoot(root)))).toBe(true);
		await manager.destroy();
	});

	it("removes the worktree branch on destroy", async () => {
		const root = temporaryDirectory();
		const repositoryPath = path.join(root, "repository");
		fs.mkdirSync(repositoryPath);
		const repository = fs.realpathSync(repositoryPath);
		execFileSync("git", ["init"], { cwd: repository });
		fs.writeFileSync(path.join(repository, "README.md"), "test\n");
		execFileSync("git", ["add", "README.md"], { cwd: repository });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], {
			cwd: repository,
		});
		const manager = createManager(root, { defaultCwd: repository });
		await manager.initialize();
		const started = await manager.start(
			{ ...definition, isolation: "worktree" },
			{
				task: "inspect",
				mode: "foreground",
			},
		);
		await started.completion;
		const branch = `pi-subagent/${started.record.agentId}`;
		const branchExists = (): boolean => {
			try {
				execFileSync("git", ["-C", repository, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
				return true;
			} catch {
				return false;
			}
		};
		expect(branchExists()).toBe(true);

		await manager.destroy();

		expect(branchExists()).toBe(false);
	});

	it("retains a dirty worktree on destroy, keeps its branch, and notifies on stderr", async () => {
		const root = temporaryDirectory();
		const repositoryPath = path.join(root, "repository");
		fs.mkdirSync(repositoryPath);
		const repository = fs.realpathSync(repositoryPath);
		execFileSync("git", ["init"], { cwd: repository });
		fs.writeFileSync(path.join(repository, "README.md"), "test\n");
		execFileSync("git", ["add", "README.md"], { cwd: repository });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], {
			cwd: repository,
		});
		const manager = createManager(root, { defaultCwd: repository });
		await manager.initialize();
		const worktrees = new WorktreeService(stateRoot(root));
		const worktree = await worktrees.create("agent-retained", repository);
		// An untracked file makes the worktree dirty, so plain cleanup retains it.
		fs.writeFileSync(path.join(worktree.path, "scratch.txt"), "untracked\n");
		expect(await worktrees.cleanup(worktree.path, repository)).toBeDefined();
		manager.store.save(
			storedRecord(root, "agent-retained", {
				cwd: repository,
				isolation: "worktree",
				worktreePath: worktree.path,
				worktreeBranch: worktree.branch,
			}),
		);

		await manager.destroy();

		// The worktree contents belong to the user: dirty worktrees are never
		// force-removed, and the branch survives because the worktree still
		// holds it checked out.
		expect(fs.existsSync(worktree.path)).toBe(true);
		expect(fs.readFileSync(path.join(worktree.path, "scratch.txt"), "utf8")).toContain("untracked");
		const branchExists = (): boolean => {
			try {
				execFileSync("git", ["-C", repository, "show-ref", "--verify", "--quiet", `refs/heads/${worktree.branch}`]);
				return true;
			} catch {
				return false;
			}
		};
		expect(branchExists()).toBe(true);
	});

	it("re-publishes active status with the persisted event ID for recovery probes", async () => {
		const root = temporaryDirectory();
		const events: AgentLifecycleEvent[] = [];
		const manager = createManager(root, { onLifecycle: (event) => events.push(event) });
		await manager.initialize();
		const queued = manager.store.save(
			storedRecord(root, "agent-probe", { status: "queued", metadata: { correlation: "opaque" } }),
		);

		manager.republishActive();

		expect(events.at(-1)).toMatchObject({
			agentId: queued.agentId,
			runId: queued.runId,
			status: "queued",
			eventId: queued.lifecycleEventId,
			metadata: queued.metadata,
		});
		// The queued state is durable, not just in memory.
		expect(latestAgent(root, queued.agentId)?.status).toBe("queued");
	});
});

describe("WorktreeService", () => {
	it("keeps a stable branch and its commits across worktree cleanup and resume", async () => {
		const root = temporaryDirectory();
		const repositoryPath = path.join(root, "repository");
		fs.mkdirSync(repositoryPath);
		// git resolves the /var symlink in the macOS temp directory when reporting
		// the repository toplevel, so use the real path for consistent comparisons.
		const repository = fs.realpathSync(repositoryPath);
		execFileSync("git", ["init"], { cwd: repository });
		fs.writeFileSync(path.join(repository, "README.md"), "test\n");
		execFileSync("git", ["add", "README.md"], { cwd: repository });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], {
			cwd: repository,
		});
		const nestedCwd = path.join(repository, "packages", "worker");
		fs.mkdirSync(nestedCwd, { recursive: true });
		const service = new WorktreeService(path.join(root, "state"));

		const worktree = await service.create("agent-worktree", nestedCwd);
		expect(worktree.branch).toBe("pi-subagent/agent-worktree");
		expect(worktree.cwd).toBe(path.join(worktree.path, "packages", "worker"));
		expect(fs.existsSync(path.join(worktree.path, "README.md"))).toBe(true);
		fs.writeFileSync(path.join(worktree.path, "result.txt"), "preserved\n");
		execFileSync("git", ["add", "result.txt"], { cwd: worktree.path });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "result"], {
			cwd: worktree.path,
		});
		expect(await service.cleanup(worktree.path, repository)).toBeUndefined();
		expect(fs.existsSync(worktree.path)).toBe(false);

		const resumed = await service.create("agent-worktree", nestedCwd);
		expect(resumed).toEqual(worktree);
		expect(fs.readFileSync(path.join(resumed.path, "result.txt"), "utf8")).toBe("preserved\n");
		expect(execFileSync("git", ["branch", "--show-current"], { cwd: resumed.path, encoding: "utf8" }).trim()).toBe(
			worktree.branch,
		);
	});
});
