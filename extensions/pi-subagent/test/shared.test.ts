import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgentLine,
	appendLine,
	appendNoteLine,
	ensureSharedFile,
	latestAgentLines,
	latestConcurrency,
	maxNoteSeq,
	type NoteLine,
	notesFromLines,
	parseSharedLine,
	readSharedLines,
	type SessionLine,
	SHARED_HELP_TEXT,
	type SharedLine,
	SharedWatcher,
	type SharedWatcherOptions,
	type SharedWatchFactory,
	sharedFilePath,
} from "../src/shared.ts";

const tempRoots: string[] = [];
const watchers: SharedWatcher[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-shared-"));
	tempRoots.push(dir);
	return dir;
}

function watcherFor(
	filePath: string,
	lines: SharedLine[],
	overrides: Partial<Omit<SharedWatcherOptions, "filePath" | "consume">> = {},
): SharedWatcher {
	const watcher = new SharedWatcher({
		filePath,
		consume: (line) => {
			lines.push(line);
			return true;
		},
		...overrides,
	});
	watchers.push(watcher);
	return watcher;
}

function settle(ms = 200): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function agentLine(agentId: string, status: AgentLine["status"], overrides: Partial<AgentLine> = {}): AgentLine {
	return {
		type: "agent",
		agentId,
		runId: "run-1",
		task: "do the thing",
		mode: "background",
		status,
		cwd: "/tmp",
		name: "worker",
		source: "built-in",
		filePath: "built-in:worker",
		isolation: "none",
		sessionDir: "/tmp/sessions",
		metadata: {},
		createdAt: "2024-01-01T00:00:00.000Z",
		updatedAt: "2024-01-01T00:00:00.000Z",
		notified: false,
		lifecycleEventId: "event-1",
		...overrides,
	};
}

afterEach(() => {
	for (const watcher of watchers.splice(0)) watcher.stop();
	for (const dir of tempRoots.splice(0))
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
	vi.useRealTimers();
});

describe("shared file path and creation", () => {
	it("scopes one file per parent session under shared/", () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "session-1");
		expect(filePath).toBe(path.join(root, "shared", "session-1.jsonl"));
		expect(sharedFilePath(root, "session-2")).not.toBe(filePath);
	});

	it("creates the file with help first, then the session line, exactly once", () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "session-1");
		const session: SessionLine = { type: "session", parentSessionId: "session-1", parentSessionFile: "/tmp/x.jsonl" };

		ensureSharedFile(filePath, session);
		let lines = readSharedLines(filePath);
		expect(lines.map((line) => line.type)).toEqual(["help", "session"]);
		expect(lines[0]).toEqual({ type: "help", text: SHARED_HELP_TEXT });
		expect(lines[1]).toEqual(session);

		// Re-running (extension reload) must not duplicate the preamble.
		ensureSharedFile(filePath, session);
		lines = readSharedLines(filePath);
		expect(lines.map((line) => line.type)).toEqual(["help", "session"]);
	});
});

describe("line parsing", () => {
	it("parses all line types and rejects malformed ones", () => {
		const valid: SharedLine[] = [
			{ type: "help", text: "hi" },
			{ type: "session", parentSessionId: "s1", parentSessionFile: "/tmp/a.jsonl" },
			agentLine("agent-1", "queued"),
			{ type: "note", seq: 1, to: "agent-1", from: "s1", text: "go", timestamp: "2024-01-01T00:00:00.000Z" },
			{ type: "concurrency", value: 4, from: "s1" },
		];
		for (const line of valid) {
			expect(parseSharedLine(JSON.stringify(line))).toEqual(line);
		}

		expect(parseSharedLine("")).toBeNull();
		expect(parseSharedLine("not-json")).toBeNull();
		expect(parseSharedLine(JSON.stringify({ type: "unknown" }))).toBeNull();
		// Status must be a known value; pid needs its token; sessionDir must be absolute.
		expect(parseSharedLine(JSON.stringify(agentLine("agent-1", "exploded" as AgentLine["status"])))).toBeNull();
		expect(parseSharedLine(JSON.stringify(agentLine("agent-1", "queued", { pid: 42 })))).toBeNull();
		expect(parseSharedLine(JSON.stringify(agentLine("agent-1", "queued", { sessionDir: "relative" })))).toBeNull();
		// Note seq must be a positive integer; timestamp must parse.
		expect(
			parseSharedLine(JSON.stringify({ type: "note", seq: 0, to: "a", from: "b", text: "x", timestamp: "now" })),
		).toBeNull();
		expect(
			parseSharedLine(JSON.stringify({ type: "note", seq: 1.5, to: "a", from: "b", text: "x", timestamp: "now" })),
		).toBeNull();
		// Concurrency must be a positive integer with a non-empty sender.
		expect(parseSharedLine(JSON.stringify({ type: "concurrency", value: 0, from: "s1" }))).toBeNull();
		expect(parseSharedLine(JSON.stringify({ type: "concurrency", value: 1.5, from: "s1" }))).toBeNull();
		expect(parseSharedLine(JSON.stringify({ type: "concurrency", value: 2, from: "" }))).toBeNull();
	});
});

describe("concurrency lines", () => {
	it("uses the latest value appended by the parent session and ignores child sessions", () => {
		const lines: SharedLine[] = [
			{ type: "concurrency", value: 2, from: "parent-1" },
			{ type: "concurrency", value: 9, from: "agent-1" },
			{ type: "concurrency", value: 5, from: "parent-1" },
		];
		expect(latestConcurrency(lines, "parent-1")).toEqual({ type: "concurrency", value: 5, from: "parent-1" });
		expect(latestConcurrency(lines, "other")).toBeUndefined();
	});
});

describe("agent state lines", () => {
	it("takes the latest agent line per agentId as current state", () => {
		const lines: SharedLine[] = [
			agentLine("agent-1", "queued"),
			agentLine("agent-2", "queued"),
			agentLine("agent-1", "running"),
			agentLine("agent-1", "completed", { sessionFile: "/tmp/sessions/x.jsonl" }),
			{ type: "note", seq: 1, to: "agent-1", from: "s1", text: "go", timestamp: "2024-01-01T00:00:00.000Z" },
		];
		const latest = latestAgentLines(lines);
		expect(latest.size).toBe(2);
		expect(latest.get("agent-1")?.status).toBe("completed");
		expect(latest.get("agent-1")?.sessionFile).toBe("/tmp/sessions/x.jsonl");
		expect(latest.get("agent-2")?.status).toBe("queued");
	});

	it("round-trips an agent line through append and read", () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const line = agentLine("agent-1", "running", { tools: ["read", "bash"], model: "provider/id" });
		appendLine(filePath, line);
		expect(readSharedLines(filePath)).toEqual([line]);
	});
});

describe("notes in the shared file", () => {
	it("appends one JSONL line per note with a monotonic seq and reads them back", () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");

		const first = appendNoteLine(filePath, {
			to: "worker-1",
			from: "main",
			text: "start",
			timestamp: "2024-01-01T00:00:00.000Z",
		});
		const second = appendNoteLine(filePath, { to: "all", from: "worker-1", text: "progress" });
		const third = appendNoteLine(filePath, { to: "main", from: "worker-1", text: "done" });

		expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
		expect(first.timestamp).toBe("2024-01-01T00:00:00.000Z");
		expect(Number.isFinite(Date.parse(second.timestamp))).toBe(true);

		const lines = fs.readFileSync(filePath, "utf8").split("\n");
		expect(lines.at(-1)).toBe(""); // trailing newline, no half line
		expect(lines.slice(0, 3).map((line) => JSON.parse(line))).toEqual([first, second, third]);

		expect(notesFromLines(readSharedLines(filePath))).toEqual([first, second, third]);
		// The seq is derived from the file itself, so a fresh reader keeps counting.
		expect(appendNoteLine(filePath, { to: "worker-1", from: "main", text: "next" }).seq).toBe(4);
	});

	it("keeps note seqs monotonic across other line types and a tattered tail", () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		appendLine(filePath, agentLine("agent-1", "queued"));
		const valid = appendNoteLine(filePath, { to: "agent-1", from: "s1", text: "kept" });
		appendLine(filePath, agentLine("agent-1", "running"));
		fs.appendFileSync(filePath, "not-json\n");
		fs.appendFileSync(filePath, '{"seq": 9, "to": "wor'); // half-written tail

		const lines = readSharedLines(filePath);
		expect(notesFromLines(lines)).toEqual([valid]);
		expect(maxNoteSeq(lines)).toBe(1);
		// A tattered tail is not a source of truth: the last valid note wins.
		expect(appendNoteLine(filePath, { to: "s1", from: "agent-1", text: "after" }).seq).toBe(2);
	});
});

describe("SharedWatcher", () => {
	it("delivers the backlog on start and every line appended afterwards", async () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const delivered: SharedLine[] = [];
		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "first" });
		appendNoteLine(filePath, { to: "s1", from: "worker-1", text: "second" });

		const watcher = watcherFor(filePath, delivered);
		watcher.start();

		// The backlog is drained synchronously on start, not on the next fs event.
		expect(delivered.filter((line) => line.type === "note")).toHaveLength(2);

		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "third" });
		await vi.waitFor(() => expect(delivered).toHaveLength(3), { timeout: 5000, interval: 10 });
		const notes = delivered.filter((line): line is NoteLine => line.type === "note");
		expect(notes[2]?.seq).toBe(3);
	});

	it("does not consume a half-written line and delivers it in full once completed", async () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const delivered: SharedLine[] = [];
		const watcher = watcherFor(filePath, delivered);
		watcher.start();

		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "complete" });
		await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 5000, interval: 10 });

		const pending: NoteLine = {
			type: "note",
			seq: 2,
			to: "worker-1",
			from: "s1",
			text: "still being written",
			timestamp: new Date().toISOString(),
		};
		fs.appendFileSync(filePath, JSON.stringify(pending));
		await settle();
		// Nothing delivered: the cursor must not advance past an unterminated line.
		expect(delivered).toHaveLength(1);

		fs.appendFileSync(filePath, "\n");
		await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 5000, interval: 10 });
		expect(delivered[1]).toEqual(pending);
	});

	it("skips existing lines with startAtEnd and resumes from the end of the last complete line", async () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const delivered: SharedLine[] = [];
		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "old" });
		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "older still" });
		const pending: NoteLine = {
			type: "note",
			seq: 3,
			to: "worker-1",
			from: "s1",
			text: "completed after reload",
			timestamp: new Date().toISOString(),
		};
		fs.appendFileSync(filePath, JSON.stringify(pending));

		const watcher = watcherFor(filePath, delivered, { startAtEnd: true });
		watcher.start();
		await settle();
		expect(delivered).toHaveLength(0);

		// The half line written before the reload is delivered intact, which only
		// holds when startAtEnd lands on the last newline rather than on EOF.
		fs.appendFileSync(filePath, "\n");
		await vi.waitFor(() => expect(delivered).toEqual([pending]), { timeout: 5000, interval: 10 });

		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "new" });
		await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 5000, interval: 10 });
		expect((delivered[1] as NoteLine).text).toBe("new");
	});

	it("stops on a watch error, reports it, and never falls back to polling", async () => {
		vi.useFakeTimers();
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const delivered: SharedLine[] = [];
		const lost: Error[] = [];
		let dirPath = "";
		let fire: () => void = () => {};
		let closed = 0;
		const errorListeners: Array<(error: Error) => void> = [];
		const watch: SharedWatchFactory = (watchedDir, onChange) => {
			dirPath = watchedDir;
			fire = onChange;
			return {
				on(_event, listener) {
					errorListeners.push(listener);
					return undefined;
				},
				close() {
					closed += 1;
				},
			};
		};
		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "before the error" });

		const watcher = watcherFor(filePath, delivered, { watch, onLost: (error) => lost.push(error) });
		expect(dirPath).toBe("");
		watcher.start();
		expect(dirPath).toBe(path.join(root, "shared"));
		// The initial drain went through the injected source's callback path.
		expect(delivered).toHaveLength(1);

		// No timer is scheduled anywhere: delivery is purely event-driven.
		expect(vi.getTimerCount()).toBe(0);

		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "lost" });
		const failure = new Error("watch failed");
		for (const listener of errorListeners) listener(failure);

		expect(lost).toEqual([failure]);
		expect(closed).toBe(1);

		fire();
		expect(delivered).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("closes the watch source on stop and ignores later events", async () => {
		const root = tempDir();
		const filePath = sharedFilePath(root, "s1");
		const delivered: SharedLine[] = [];
		let fire: () => void = () => {};
		let closed = 0;
		const watch: SharedWatchFactory = (_watchedDir, onChange) => {
			fire = onChange;
			return {
				on() {
					return undefined;
				},
				close() {
					closed += 1;
				},
			};
		};

		const watcher = watcherFor(filePath, delivered, { watch });
		watcher.start();
		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "after start" });
		fire();
		expect(delivered).toHaveLength(1);

		watcher.stop();
		expect(closed).toBe(1);
		watcher.stop();
		expect(closed).toBe(1);

		appendNoteLine(filePath, { to: "worker-1", from: "s1", text: "after stop" });
		fire();
		expect(delivered).toHaveLength(1);

		// A stopped watcher does not restart.
		watcher.start();
		fire();
		expect(delivered).toHaveLength(1);
		expect(closed).toBe(1);
	});
});
