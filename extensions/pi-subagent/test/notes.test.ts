import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	appendNote,
	type Note,
	NotesWatcher,
	type NotesWatcherOptions,
	type NotesWatchFactory,
	readNotes,
} from "../src/notes.ts";

const tempRoots: string[] = [];
const watchers: NotesWatcher[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-notes-"));
	tempRoots.push(dir);
	return dir;
}

function watcherFor(
	filePath: string,
	notes: Note[],
	overrides: Partial<Omit<NotesWatcherOptions, "filePath" | "consume">> = {},
): NotesWatcher {
	const watcher = new NotesWatcher({
		filePath,
		consume: (note) => {
			notes.push(note);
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

afterEach(() => {
	for (const watcher of watchers.splice(0)) watcher.stop();
	for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	vi.useRealTimers();
});

describe("notes storage", () => {
	it("appends one JSONL line per note with a monotonic seq and reads them back", () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");

		const first = appendNote(filePath, {
			to: "worker-1",
			from: "main",
			text: "start",
			timestamp: "2024-01-01T00:00:00.000Z",
		});
		const second = appendNote(filePath, { to: "all", from: "worker-1", text: "progress" });
		const third = appendNote(filePath, { to: "main", from: "worker-1", text: "done" });

		expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
		expect(first.timestamp).toBe("2024-01-01T00:00:00.000Z");
		expect(Number.isFinite(Date.parse(second.timestamp))).toBe(true);

		const lines = fs.readFileSync(filePath, "utf8").split("\n");
		expect(lines.at(-1)).toBe(""); // trailing newline, no half line
		expect(lines.slice(0, 3).map((line) => JSON.parse(line))).toEqual([first, second, third]);

		expect(readNotes(filePath)).toEqual([first, second, third]);
		// The seq is derived from the file itself, so a fresh reader keeps counting.
		expect(appendNote(filePath, { to: "worker-1", from: "main", text: "next" }).seq).toBe(4);
	});

	it("treats a missing file as empty and skips malformed lines", () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		expect(readNotes(filePath)).toEqual([]);

		const valid = appendNote(filePath, { to: "worker-1", from: "main", text: "kept" });
		fs.appendFileSync(filePath, "not-json\n");
		fs.appendFileSync(filePath, `${JSON.stringify({ seq: "x", to: "worker-1", text: "no from" })}\n`);
		fs.appendFileSync(filePath, `${JSON.stringify(valid)}\n`);
		fs.appendFileSync(filePath, '{"seq": 9, "to": "wor'); // half-written tail

		expect(readNotes(filePath)).toEqual([valid, valid]);
		// A tattered tail is not a source of truth: the last valid line wins.
		expect(appendNote(filePath, { to: "main", from: "worker-1", text: "after" }).seq).toBe(2);
	});
});

describe("NotesWatcher", () => {
	it("delivers the backlog on start and every note appended afterwards", async () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		const notes: Note[] = [];
		appendNote(filePath, { to: "worker-1", from: "main", text: "first" });
		appendNote(filePath, { to: "main", from: "worker-1", text: "second" });

		const watcher = watcherFor(filePath, notes);
		watcher.start();

		// The backlog is drained synchronously on start, not on the next fs event.
		expect(notes.map((note) => note.text)).toEqual(["first", "second"]);

		appendNote(filePath, { to: "worker-1", from: "main", text: "third" });
		await vi.waitFor(() => expect(notes.map((note) => note.text)).toEqual(["first", "second", "third"]), {
			timeout: 5000,
			interval: 10,
		});
		expect(notes[2]?.seq).toBe(3);
	});

	it("does not consume a half-written line and delivers it in full once completed", async () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		const notes: Note[] = [];
		const watcher = watcherFor(filePath, notes);
		watcher.start();

		appendNote(filePath, { to: "worker-1", from: "main", text: "complete" });
		await vi.waitFor(() => expect(notes).toHaveLength(1), { timeout: 5000, interval: 10 });

		const pending = {
			seq: 2,
			to: "worker-1",
			from: "main",
			text: "still being written",
			timestamp: new Date().toISOString(),
		};
		fs.appendFileSync(filePath, JSON.stringify(pending));
		await settle();
		// Nothing delivered: the cursor must not advance past an unterminated line.
		expect(notes).toHaveLength(1);

		fs.appendFileSync(filePath, "\n");
		await vi.waitFor(() => expect(notes.map((note) => note.text)).toEqual(["complete", "still being written"]), {
			timeout: 5000,
			interval: 10,
		});
		expect(notes[1]).toEqual(pending);
	});

	it("skips existing notes with startAtEnd and resumes from the end of the last complete line", async () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		const notes: Note[] = [];
		appendNote(filePath, { to: "worker-1", from: "main", text: "old" });
		appendNote(filePath, { to: "worker-1", from: "main", text: "older still" });
		const pending = {
			seq: 3,
			to: "worker-1",
			from: "main",
			text: "completed after reload",
			timestamp: new Date().toISOString(),
		};
		fs.appendFileSync(filePath, JSON.stringify(pending));

		const watcher = watcherFor(filePath, notes, { startAtEnd: true });
		watcher.start();
		await settle();
		expect(notes).toHaveLength(0);

		// The half line written before the reload is delivered intact, which only
		// holds when startAtEnd lands on the last newline rather than on EOF.
		fs.appendFileSync(filePath, "\n");
		await vi.waitFor(() => expect(notes).toEqual([pending]), { timeout: 5000, interval: 10 });

		appendNote(filePath, { to: "worker-1", from: "main", text: "new" });
		await vi.waitFor(() => expect(notes.map((note) => note.text)).toEqual(["completed after reload", "new"]), {
			timeout: 5000,
			interval: 10,
		});
	});

	it("stops on a watch error, reports it, and never falls back to polling", async () => {
		vi.useFakeTimers();
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		const notes: Note[] = [];
		const lost: Error[] = [];
		let dirPath = "";
		let fire: () => void = () => {};
		let closed = 0;
		const errorListeners: Array<(error: Error) => void> = [];
		const watch: NotesWatchFactory = (watchedDir, onChange) => {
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
		appendNote(filePath, { to: "worker-1", from: "main", text: "before the error" });

		const watcher = watcherFor(filePath, notes, { watch, onLost: (error) => lost.push(error) });
		expect(dirPath).toBe("");
		watcher.start();
		expect(dirPath).toBe(dir);
		// The initial drain went through the injected source's callback path.
		expect(notes.map((note) => note.text)).toEqual(["before the error"]);

		// No timer is scheduled anywhere: delivery is purely event-driven.
		expect(vi.getTimerCount()).toBe(0);

		appendNote(filePath, { to: "worker-1", from: "main", text: "lost" });
		const failure = new Error("watch failed");
		for (const listener of errorListeners) listener(failure);

		expect(lost).toEqual([failure]);
		expect(closed).toBe(1);

		fire();
		expect(notes.map((note) => note.text)).toEqual(["before the error"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("closes the watch source on stop and ignores later events", async () => {
		const dir = tempDir();
		const filePath = path.join(dir, "notes.jsonl");
		const notes: Note[] = [];
		let fire: () => void = () => {};
		let closed = 0;
		const watch: NotesWatchFactory = (_watchedDir, onChange) => {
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

		const watcher = watcherFor(filePath, notes, { watch });
		watcher.start();
		appendNote(filePath, { to: "worker-1", from: "main", text: "after start" });
		fire();
		expect(notes.map((note) => note.text)).toEqual(["after start"]);

		watcher.stop();
		expect(closed).toBe(1);
		watcher.stop();
		expect(closed).toBe(1);

		appendNote(filePath, { to: "worker-1", from: "main", text: "after stop" });
		fire();
		expect(notes.map((note) => note.text)).toEqual(["after start"]);

		// A stopped watcher does not restart.
		watcher.start();
		fire();
		expect(notes.map((note) => note.text)).toEqual(["after start"]);
		expect(closed).toBe(1);
	});
});
