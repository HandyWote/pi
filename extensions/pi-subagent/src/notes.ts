import * as fs from "node:fs";
import * as path from "node:path";

/**
 * One entry of the notes channel (`notes.jsonl`).
 *
 * Notes are the only inter-agent message transport: append-only JSON lines,
 * never edited, never deleted. Every reader (the watcher or an agent using its
 * own file tools) sees the same bytes.
 */
export interface Note {
	seq: number;
	to: string;
	from: string;
	text: string;
	timestamp: string;
}

/** Caller-supplied half of a note: `seq` and `timestamp` are assigned on append. */
export interface NoteDraft {
	to: string;
	from: string;
	text: string;
	timestamp?: string;
}

/** Custom message type used when a note is injected into a session. */
export const NOTE_CUSTOM_TYPE = "pi-subagent-note";

/**
 * Notes are scoped to one parent session, so recycling a crashed session's
 * state also recycles everything addressed to it.
 */
export function notesFilePath(rootDir: string, parentSessionId: string): string {
	return path.join(rootDir, "notes", `${parentSessionId}.jsonl`);
}

/** Minimal handle the watcher needs; keeps the watch source replaceable in tests. */
export interface NotesWatchHandle {
	on(event: "error", listener: (error: Error) => void): unknown;
	close(): void;
}

/**
 * Opens a watch source for `dirPath` and calls `onChange` whenever anything in
 * it may have changed. Watching the directory (not the file) is deliberate: the
 * notes file may not exist yet when the watcher starts.
 *
 * `onChange` is node's event plus a decoy: events carry no reliable payload
 * across platforms (the filename can be null, and a single append can produce
 * several events), so the watcher treats every event as "drain from the
 * cursor".
 */
export type NotesWatchFactory = (dirPath: string, onChange: () => void) => NotesWatchHandle;

export interface NotesWatcherOptions {
	/** Absolute path of the notes file. Missing files are treated as empty. */
	filePath: string;
	/**
	 * Receives every new note in file order. The return value is owned by the
	 * caller (e.g. "was it injected?"); the watcher ignores it.
	 */
	consume: (note: Note) => boolean;
	/**
	 * Start the cursor after the last complete line instead of at byte zero.
	 * Used after an extension reload so old messages are not replayed.
	 */
	startAtEnd?: boolean;
	/**
	 * Called once when the watch source reports an error; the watcher then
	 * stops. There is no mtime-polling fallback by design: delivery degrades to
	 * "read the file yourself".
	 */
	onLost?: (error: Error) => void;
	/** Watch source override, for tests. Defaults to `fs.watch` on the directory. */
	watch?: NotesWatchFactory;
}

const NEWLINE = 0x0a;
const READ_CHUNK_BYTES = 64 * 1024;

function isNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one JSONL line; malformed and half-written lines yield null. */
function parseNoteLine(line: string): Note | null {
	if (line.trim() === "") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isObject(parsed)) return null;
	const { seq, to, from, text, timestamp } = parsed;
	if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return null;
	if (typeof to !== "string" || typeof from !== "string" || typeof text !== "string") return null;
	if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) return null;
	return { seq, to, from, text, timestamp };
}

/** Offset of the last `\n` strictly before `before`, or -1. Scans backwards in chunks. */
function findLastNewline(fd: number, before: number): number {
	let end = before;
	while (end > 0) {
		const start = Math.max(0, end - READ_CHUNK_BYTES);
		const buffer = Buffer.alloc(end - start);
		const read = fs.readSync(fd, buffer, 0, buffer.length, start);
		const index = buffer.subarray(0, read).lastIndexOf(NEWLINE);
		if (index >= 0) return start + index;
		end = start;
	}
	return -1;
}

function readRange(fd: number, start: number, end: number): Buffer {
	const buffer = Buffer.alloc(end - start);
	const read = fs.readSync(fd, buffer, 0, buffer.length, start);
	return buffer.subarray(0, read);
}

/** Offset just past the last complete (newline-terminated) line, 0 when none. */
function readCompleteEnd(fd: number, size: number): number {
	const newline = findLastNewline(fd, size);
	return newline < 0 ? 0 : newline + 1;
}

/** Text of the last complete line, without its newline. */
function readLastCompleteLine(fd: number, size: number): string | null {
	const lineEnd = readCompleteEnd(fd, size);
	if (lineEnd === 0) return null;
	const lineStart = findLastNewline(fd, lineEnd - 1) + 1;
	return readRange(fd, lineStart, lineEnd - 1).toString("utf8");
}

/**
 * Next sequence number: derive it from the last line already in the file so
 * concurrent appends in the same process stay monotonic without extra state.
 * A corrupt trailing line falls back to a full scan of the valid notes.
 */
function nextSeq(filePath: string): number {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (error) {
		if (isNotFound(error)) return 1;
		throw error;
	}
	try {
		const { size } = fs.fstatSync(fd);
		const line = readLastCompleteLine(fd, size);
		const note = line === null ? null : parseNoteLine(line);
		if (note !== null) return note.seq + 1;
	} finally {
		fs.closeSync(fd);
	}
	const last = readNotes(filePath).at(-1);
	return (last?.seq ?? 0) + 1;
}

/** Append one note as a JSONL line and return it with its assigned `seq`/`timestamp`. */
export function appendNote(filePath: string, draft: NoteDraft): Note {
	const note: Note = {
		seq: nextSeq(filePath),
		to: draft.to,
		from: draft.from,
		text: draft.text,
		timestamp: draft.timestamp ?? new Date().toISOString(),
	};
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.appendFileSync(filePath, `${JSON.stringify(note)}\n`, "utf8");
	return note;
}

/**
 * Read every valid note in file order. Malformed lines (including a line a
 * writer has not finished yet) are skipped rather than failing the read.
 */
export function readNotes(filePath: string): Note[] {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf8");
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
	const notes: Note[] = [];
	for (const line of content.split("\n")) {
		const note = parseNoteLine(line);
		if (note !== null) notes.push(note);
	}
	return notes;
}

function watchDirectory(dirPath: string, onChange: () => void): NotesWatchHandle {
	const watcher = fs.watch(dirPath, () => onChange());
	return {
		on(event, listener) {
			watcher.on(event, listener);
			return watcher;
		},
		close() {
			watcher.close();
		},
	};
}

/**
 * Server-side tail of the notes channel: event-driven delivery of appended
 * lines to `consume`.
 *
 * Delivery is purely event-driven (`fs.watch` on the directory plus a byte
 * cursor). When the watch source errors, the watcher calls `onLost` and stops;
 * it never falls back to polling mtime. Consumers keep working by reading the
 * file with `readNotes`.
 *
 * The cursor always stops at the end of the last complete line, so a line that
 * is still being written is delivered once later, in full.
 */
export class NotesWatcher {
	private readonly filePath: string;
	private readonly dirPath: string;
	private readonly consume: (note: Note) => boolean;
	private readonly onLost: ((error: Error) => void) | undefined;
	private readonly startAtEnd: boolean;
	private readonly watch: NotesWatchFactory;
	private handle: NotesWatchHandle | null = null;
	private cursor = 0;
	private stopped = false;

	constructor(options: NotesWatcherOptions) {
		this.filePath = options.filePath;
		this.dirPath = path.dirname(options.filePath);
		this.consume = options.consume;
		this.onLost = options.onLost;
		this.startAtEnd = options.startAtEnd ?? false;
		this.watch = options.watch ?? watchDirectory;
	}

	/** Begin watching. Idempotent; a stopped watcher stays stopped. */
	start(): void {
		if (this.handle !== null || this.stopped) return;
		fs.mkdirSync(this.dirPath, { recursive: true });
		this.cursor = this.startAtEnd ? this.endOffset() : 0;
		const handle = this.watch(this.dirPath, () => this.drain());
		handle.on("error", (error) => this.lose(error));
		this.handle = handle;
		// Without startAtEnd the caller asked for the backlog as well, so deliver
		// what is already on disk instead of waiting for the next write event.
		if (!this.startAtEnd) this.drain();
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		const handle = this.handle;
		this.handle = null;
		handle?.close();
	}

	/** Cursor position for `startAtEnd`: just past the last complete line. */
	private endOffset(): number {
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch (error) {
			if (isNotFound(error)) return 0;
			throw error;
		}
		try {
			return readCompleteEnd(fd, fs.fstatSync(fd).size);
		} finally {
			fs.closeSync(fd);
		}
	}

	private lose(error: Error): void {
		if (this.stopped) return;
		this.stopped = true;
		const handle = this.handle;
		this.handle = null;
		handle?.close();
		this.onLost?.(error);
	}

	private drain(): void {
		if (this.stopped) return;
		let fd: number;
		try {
			fd = fs.openSync(this.filePath, "r");
		} catch (error) {
			// The directory is watched before the file exists; nothing to read yet.
			if (isNotFound(error)) return;
			throw error;
		}
		try {
			const { size } = fs.fstatSync(fd);
			// A replace/truncate restarts the stream instead of leaving a stale cursor.
			if (size < this.cursor) this.cursor = 0;
			if (size === this.cursor) return;
			const chunk = readRange(fd, this.cursor, size);
			const newline = chunk.lastIndexOf(NEWLINE);
			// Only a partial line so far: keep the cursor and wait for the rest.
			if (newline < 0) return;
			const complete = chunk.subarray(0, newline + 1);
			// Advance before delivering: `consume` may append notes itself, and a
			// re-entrant drain must not deliver the same bytes twice.
			this.cursor += complete.length;
			for (const line of complete.toString("utf8").split("\n")) {
				const note = parseNoteLine(line);
				if (note === null) continue;
				this.consume(note);
				if (this.stopped) return;
			}
		} finally {
			fs.closeSync(fd);
		}
	}
}
