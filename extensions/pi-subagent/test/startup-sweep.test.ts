import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager, getWorkerModelsPath } from "../src/manager.ts";
import {
	type AgentLine,
	appendLine,
	ensureSharedFile,
	latestAgentLines,
	type ParentProcessIdentity,
	readSharedLines,
	sharedFilePath,
} from "../src/shared.ts";
import { WorktreeService } from "../src/worktree.ts";

const DAY_MS = 24 * 3600 * 1000;
const tempRoots: string[] = [];
const children: ChildProcess[] = [];

function temporaryDirectory(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-sweep-"));
	tempRoots.push(root);
	return root;
}

function stateRoot(root: string): string {
	return path.join(root, "state");
}

/** pi session directory of the manager under test. */
function parentSessionDir(root: string): string {
	return path.join(root, "parent-sessions");
}

function createManager(
	root: string,
	overrides: Partial<ConstructorParameters<typeof AgentManager>[0]> = {},
): AgentManager {
	return new AgentManager({
		rootDir: stateRoot(root),
		parentSessionId: "parent-current",
		parentSessionDir: parentSessionDir(root),
		defaultCwd: root,
		killGraceMs: 40,
		...overrides,
	});
}

/**
 * One agent line as a foreign (crashed or idle) session left it. The session
 * directory points at the legacy `sessions/` residue directory so the sweep's
 * reclaim rules are observable.
 */
function foreignAgentLine(root: string, agentId: string, overrides: Partial<AgentLine> = {}): AgentLine {
	const now = new Date().toISOString();
	return {
		type: "agent",
		agentId,
		runId: `run-${agentId}`,
		task: "sweep test",
		mode: "background",
		status: "completed",
		cwd: root,
		name: "worker",
		source: "built-in",
		filePath: "built-in:worker",
		isolation: "none",
		sessionDir: path.join(stateRoot(root), "sessions", agentId),
		metadata: {},
		createdAt: now,
		updatedAt: now,
		notified: false,
		lifecycleEventId: `event-${agentId}`,
		...overrides,
	};
}

/** Write a foreign session's shared file: help, session identity, agent lines. */
async function writeForeignSharedFile(
	root: string,
	sessionId: string,
	lines: AgentLine[],
	parentProcess?: ParentProcessIdentity,
	parentSessionFile?: string,
): Promise<string> {
	const filePath = sharedFilePath(stateRoot(root), sessionId);
	ensureSharedFile(filePath, {
		type: "session",
		parentSessionId: sessionId,
		...(parentSessionFile ? { parentSessionFile } : {}),
		...(parentProcess ? { parentProcess } : {}),
	});
	for (const line of lines) appendLine(filePath, line);
	return filePath;
}

/** Create the residue a swept agent line points at: session dir and prompt file. */
function writeResidue(root: string, line: AgentLine): { line: AgentLine; promptPath: string; transcriptPath: string } {
	fs.mkdirSync(line.sessionDir, { recursive: true });
	fs.writeFileSync(path.join(line.sessionDir, "session.jsonl"), "{}\n");
	const prompts = path.join(stateRoot(root), "prompts");
	fs.mkdirSync(prompts, { recursive: true });
	const promptPath = path.join(prompts, `${line.agentId}.md`);
	fs.writeFileSync(promptPath, "prompt\n");
	const transcripts = path.join(stateRoot(root), "transcripts");
	fs.mkdirSync(transcripts, { recursive: true });
	const transcriptPath = path.join(transcripts, `${line.agentId}.jsonl`);
	fs.writeFileSync(transcriptPath, "stale transcript\n");
	return { line, promptPath, transcriptPath };
}

async function agePath(target: string, days: number): Promise<void> {
	const time = new Date(Date.now() - days * DAY_MS);
	await fs.promises.utimes(target, time, time);
}

function spawnIdleChild(): ChildProcess {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	children.push(child);
	return child;
}

/** A pid that is certainly not alive: a short-lived child that already exited. */
async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	const pid = child.pid;
	if (pid === undefined) throw new Error("Expected a child pid");
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	for (let attempt = 0; attempt < 200 && processIsAlive(pid); attempt++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	if (processIsAlive(pid)) throw new Error(`Process ${pid} did not exit`);
	return pid;
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: unknown) {
		return error instanceof Error && "code" in error && error.code !== "ESRCH";
	}
}

async function waitForChildExit(pid: number): Promise<void> {
	for (let attempt = 0; attempt < 200 && processIsAlive(pid); attempt++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(processIsAlive(pid)).toBe(false);
}

function createRepository(root: string): string {
	const repositoryPath = path.join(root, "repository");
	fs.mkdirSync(repositoryPath);
	const repository = fs.realpathSync(repositoryPath);
	execFileSync("git", ["init"], { cwd: repository });
	fs.writeFileSync(path.join(repository, "README.md"), "test\n");
	execFileSync("git", ["add", "README.md"], { cwd: repository });
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], {
		cwd: repository,
	});
	return repository;
}

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.pid === undefined) continue;
		try {
			process.kill(child.pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	for (const root of tempRoots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

describe("startup sweep", () => {
	it("leaves fresh foreign shared files and their live children alone", async () => {
		const root = temporaryDirectory();
		const child = spawnIdleChild();
		const line = foreignAgentLine(root, "agent-fresh", {
			status: "running",
			pid: child.pid,
			processStartToken: "proc:fresh",
		});
		const filePath = await writeForeignSharedFile(root, "parent-fresh", [line]);
		const { promptPath } = writeResidue(root, line);

		const manager = createManager(root, {
			processIdentityProbe: async (pid) => (pid === child.pid && child.exitCode === null ? "proc:fresh" : undefined),
		});
		await manager.initialize();

		expect(fs.existsSync(filePath)).toBe(true);
		expect(fs.existsSync(line.sessionDir)).toBe(true);
		expect(fs.existsSync(promptPath)).toBe(true);
		expect(processIsAlive(child.pid ?? 0)).toBe(true);
	});

	it("leaves a stale foreign shared file alone while its recorded parent process is alive", async () => {
		const root = temporaryDirectory();
		const child = spawnIdleChild();
		const line = foreignAgentLine(root, "agent-idle", {
			status: "running",
			pid: child.pid,
			processStartToken: "proc:idle",
		});
		const filePath = await writeForeignSharedFile(root, "parent-idle", [line], {
			pid: 424242,
			processStartToken: "proc:idle-parent",
		});
		const { promptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);

		const manager = createManager(root, {
			processIdentityProbe: async (pid) => {
				if (pid === 424242) return "proc:idle-parent";
				if (pid === child.pid && child.exitCode === null) return "proc:idle";
				return undefined;
			},
		});
		await manager.initialize();

		// The parent is verifiably alive: nothing is swept despite the stale mtime,
		// and its residue stays referenced by the surviving shared file.
		expect(fs.existsSync(filePath)).toBe(true);
		expect(fs.existsSync(line.sessionDir)).toBe(true);
		expect(fs.existsSync(promptPath)).toBe(true);
		expect(processIsAlive(child.pid ?? 0)).toBe(true);
	});

	it("sweeps a stale foreign shared file whose recorded parent process is dead", async () => {
		const root = temporaryDirectory();
		const parentPid = await deadPid();
		const line = foreignAgentLine(root, "agent-dead");
		const filePath = await writeForeignSharedFile(root, "parent-dead", [line], {
			pid: parentPid,
			processStartToken: "proc:dead-parent",
		});
		const { promptPath, transcriptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);
		await agePath(transcriptPath, 8);

		const manager = createManager(root, { processIdentityProbe: async () => undefined });
		await manager.initialize();

		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.existsSync(promptPath)).toBe(false);
		// The residue is unreferenced once its shared file is gone.
		expect(fs.existsSync(line.sessionDir)).toBe(false);
		expect(fs.existsSync(transcriptPath)).toBe(false);
		// The shared directory stays for every other session's watcher.
		expect(fs.existsSync(path.join(stateRoot(root), "shared"))).toBe(true);
	});

	it("keeps a stale shared file while its recorded main-session transcript exists", async () => {
		const root = temporaryDirectory();
		const parentSessionDirPath = path.join(root, "sessions");
		fs.mkdirSync(parentSessionDirPath, { recursive: true });
		const parentSessionFile = path.join(parentSessionDirPath, "parent-kept.jsonl");
		fs.writeFileSync(parentSessionFile, "{}\n");
		const parentPid = await deadPid();
		const line = foreignAgentLine(root, "agent-kept-by-session");
		const filePath = await writeForeignSharedFile(
			root,
			"parent-kept-by-session",
			[line],
			{ pid: parentPid, processStartToken: "proc:dead-parent-session" },
			parentSessionFile,
		);
		const { promptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);

		const manager = createManager(root, { processIdentityProbe: async () => undefined });
		await manager.initialize();

		expect(fs.existsSync(filePath)).toBe(true);
		expect(fs.existsSync(promptPath)).toBe(true);
		expect(fs.existsSync(line.sessionDir)).toBe(true);
	});

	it("sweeps only the stale shared file whose main-session transcript is missing", async () => {
		const root = temporaryDirectory();
		const parentSessionDirPath = path.join(root, "sessions");
		fs.mkdirSync(parentSessionDirPath, { recursive: true });
		const existingSessionFile = path.join(parentSessionDirPath, "parent-alive.jsonl");
		fs.writeFileSync(existingSessionFile, "{}\n");
		const parentPid = await deadPid();

		const keptLine = foreignAgentLine(root, "agent-kept");
		const keptFile = await writeForeignSharedFile(
			root,
			"parent-alive",
			[keptLine],
			{ pid: parentPid, processStartToken: "proc:dead-parent-alive" },
			existingSessionFile,
		);
		const kept = writeResidue(root, keptLine);

		const sweptLine = foreignAgentLine(root, "agent-swept");
		const sweptFile = await writeForeignSharedFile(
			root,
			"parent-gone",
			[sweptLine],
			{ pid: parentPid, processStartToken: "proc:dead-parent-gone" },
			path.join(parentSessionDirPath, "parent-gone.jsonl"),
		);
		const swept = writeResidue(root, sweptLine);

		for (const pathToAge of [
			keptFile,
			kept.promptPath,
			keptLine.sessionDir,
			sweptFile,
			swept.promptPath,
			sweptLine.sessionDir,
		]) {
			await agePath(pathToAge, 8);
		}

		const manager = createManager(root, { processIdentityProbe: async () => undefined });
		await manager.initialize();

		expect(fs.existsSync(keptFile)).toBe(true);
		expect(fs.existsSync(kept.promptPath)).toBe(true);
		expect(fs.existsSync(sweptFile)).toBe(false);
		expect(fs.existsSync(swept.promptPath)).toBe(false);
		expect(fs.existsSync(path.join(stateRoot(root), "shared"))).toBe(true);
	});

	it("sweeps a stale foreign shared file whose recorded parent identity was reused by another process", async () => {
		const root = temporaryDirectory();
		const line = foreignAgentLine(root, "agent-reused");
		const filePath = await writeForeignSharedFile(root, "parent-reused", [line], {
			pid: 424242,
			processStartToken: "proc:original-parent",
		});
		const { promptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);

		const manager = createManager(root, {
			processIdentityProbe: async (pid) => (pid === 424242 ? "proc:reused-parent" : undefined),
		});
		await manager.initialize();

		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.existsSync(promptPath)).toBe(false);
		expect(fs.existsSync(line.sessionDir)).toBe(false);
	});

	it("sweeps a stale foreign shared file: terminates orphans, deletes the file, reclaims residue", async () => {
		const root = temporaryDirectory();
		const repository = createRepository(root);
		const runningChild = spawnIdleChild();
		const queuedChild = spawnIdleChild();
		const worktrees = new WorktreeService(stateRoot(root));
		const worktree = await worktrees.create("agent-stale-running", repository);
		// An untracked file makes the worktree dirty: its contents belong to the user.
		fs.writeFileSync(path.join(worktree.path, "user-scratch.txt"), "precious\n");
		const runningLine = foreignAgentLine(root, "agent-stale-running", {
			status: "running",
			pid: runningChild.pid,
			processStartToken: "proc:running",
			cwd: repository,
			isolation: "worktree",
			worktreePath: worktree.path,
			worktreeBranch: worktree.branch,
		});
		const queuedLine = foreignAgentLine(root, "agent-stale-queued", { status: "queued" });
		const filePath = await writeForeignSharedFile(root, "parent-stale", [runningLine, queuedLine]);
		const residue = [writeResidue(root, runningLine), writeResidue(root, queuedLine)];
		await agePath(filePath, 8);
		for (const line of [runningLine, queuedLine]) await agePath(line.sessionDir, 8);
		for (const entry of residue) {
			await agePath(entry.promptPath, 8);
			await agePath(entry.transcriptPath, 8);
		}
		await agePath(worktree.path, 8);

		const manager = createManager(root, {
			defaultCwd: repository,
			processIdentityProbe: async (pid) => {
				if (pid === runningChild.pid && runningChild.exitCode === null) return "proc:running";
				if (pid === queuedChild.pid && queuedChild.exitCode === null) return "proc:queued";
				return undefined;
			},
			sessionProcessProbe: async (sessionId) =>
				sessionId === queuedLine.agentId && queuedChild.exitCode === null && queuedChild.pid !== undefined
					? [queuedChild.pid]
					: [],
		});
		await manager.initialize();

		// Both orphan children are killed: the running one by process identity, the
		// queued one (no pid yet) by its child session id.
		await waitForChildExit(runningChild.pid ?? 0);
		await waitForChildExit(queuedChild.pid ?? 0);
		expect(fs.existsSync(filePath)).toBe(false);
		for (const entry of residue) {
			expect(fs.existsSync(entry.promptPath)).toBe(false);
			expect(fs.existsSync(entry.transcriptPath)).toBe(false);
		}
		// The dirty worktree survives the sweep: its contents belong to the user.
		expect(fs.existsSync(worktree.path)).toBe(true);
		expect(fs.readFileSync(path.join(worktree.path, "user-scratch.txt"), "utf8")).toBe("precious\n");
		// Its branch also survives because the retained worktree still holds it
		// checked out.
		let branchExists = true;
		try {
			execFileSync("git", ["-C", repository, "show-ref", "--verify", "--quiet", `refs/heads/${worktree.branch}`]);
		} catch {
			branchExists = false;
		}
		expect(branchExists).toBe(true);
	});

	it("does not kill a running child when its identity cannot be verified but still reclaims files", async () => {
		const root = temporaryDirectory();
		const child = spawnIdleChild();
		const line = foreignAgentLine(root, "agent-unverifiable", {
			status: "running",
			pid: child.pid,
			processStartToken: "proc:original",
		});
		const filePath = await writeForeignSharedFile(root, "parent-stale", [line]);
		const { promptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);

		const manager = createManager(root, { processIdentityProbe: async () => undefined });
		await manager.initialize();

		expect(processIsAlive(child.pid ?? 0)).toBe(true);
		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.existsSync(promptPath)).toBe(false);
	});

	it("does not kill a running child when its recorded identity no longer matches", async () => {
		const root = temporaryDirectory();
		const child = spawnIdleChild();
		const line = foreignAgentLine(root, "agent-mismatch", {
			status: "running",
			pid: child.pid,
			processStartToken: "proc:original",
		});
		const filePath = await writeForeignSharedFile(root, "parent-stale", [line]);
		const { promptPath } = writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);
		await agePath(promptPath, 8);

		const manager = createManager(root, {
			processIdentityProbe: async (pid) =>
				pid === child.pid && child.exitCode === null ? "proc:reused" : undefined,
		});
		await manager.initialize();

		expect(processIsAlive(child.pid ?? 0)).toBe(true);
		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.existsSync(promptPath)).toBe(false);
	});

	it("sweeps orphaned residue but keeps fresh and referenced entries", async () => {
		const root = temporaryDirectory();
		const referencedLine = foreignAgentLine(root, "agent-referenced");
		await writeForeignSharedFile(root, "parent-fresh", [referencedLine]);
		const referenced = writeResidue(root, referencedLine);
		const staleResidue = writeResidue(root, foreignAgentLine(root, "agent-stale-session"));
		const freshSessionDir = path.join(stateRoot(root), "sessions", "agent-fresh-session");
		fs.mkdirSync(freshSessionDir, { recursive: true });
		const prompts = path.join(stateRoot(root), "prompts");
		fs.writeFileSync(path.join(prompts, "agent-fresh.md"), "fresh\n");
		const transcripts = path.join(stateRoot(root), "transcripts");
		fs.writeFileSync(path.join(transcripts, "agent-fresh.jsonl"), "fresh\n");

		const repository = createRepository(root);
		const worktrees = new WorktreeService(stateRoot(root));
		const orphanedWorktree = await worktrees.create("agent-orphan-worktree", repository);
		const freshWorktree = await worktrees.create("agent-fresh-worktree", repository);
		// A dirty orphaned worktree (uncommitted user work) must survive the sweep.
		fs.writeFileSync(path.join(orphanedWorktree.path, "user-scratch.txt"), "precious\n");
		const cleanOrphanedWorktree = await worktrees.create("agent-orphan-clean-worktree", repository);

		// Referenced entries are aged out of the window on purpose: a surviving
		// shared file protects them anyway.
		await agePath(referencedLine.sessionDir, 8);
		await agePath(referenced.promptPath, 8);
		await agePath(referenced.transcriptPath, 8);
		await agePath(staleResidue.line.sessionDir, 8);
		await agePath(staleResidue.promptPath, 8);
		await agePath(staleResidue.transcriptPath, 8);
		await agePath(orphanedWorktree.path, 8);
		await agePath(cleanOrphanedWorktree.path, 8);
		await fs.promises.writeFile(getWorkerModelsPath(stateRoot(root)), "[]\n");

		const manager = createManager(root, { defaultCwd: repository });
		await manager.initialize();

		expect(fs.existsSync(staleResidue.line.sessionDir)).toBe(false);
		expect(fs.existsSync(staleResidue.promptPath)).toBe(false);
		expect(fs.existsSync(staleResidue.transcriptPath)).toBe(false);
		// A clean orphaned worktree is reclaimed; a dirty one (uncommitted user
		// work) survives with a stderr notice.
		expect(fs.existsSync(cleanOrphanedWorktree.path)).toBe(false);
		expect(fs.existsSync(orphanedWorktree.path)).toBe(true);
		expect(fs.existsSync(path.join(orphanedWorktree.path, "user-scratch.txt"))).toBe(true);

		expect(fs.existsSync(freshSessionDir)).toBe(true);
		expect(fs.existsSync(path.join(prompts, "agent-fresh.md"))).toBe(true);
		expect(fs.existsSync(path.join(transcripts, "agent-fresh.jsonl"))).toBe(true);
		expect(fs.existsSync(freshWorktree.path)).toBe(true);
		// Referenced entries survive even when their own mtime is past the window.
		expect(fs.existsSync(referencedLine.sessionDir)).toBe(true);
		expect(fs.existsSync(referenced.promptPath)).toBe(true);
		expect(fs.existsSync(referenced.transcriptPath)).toBe(true);
		// The shared worker-pool snapshot is never touched.
		expect(fs.existsSync(getWorkerModelsPath(stateRoot(root)))).toBe(true);
	});

	it("reclaims legacy state directories past the window and keeps fresh ones", async () => {
		const root = temporaryDirectory();
		const registries = path.join(stateRoot(root), "registries");
		fs.mkdirSync(registries, { recursive: true });
		const staleTemp = path.join(registries, "parent-old.json.1234.abcd.tmp");
		const freshTemp = path.join(registries, "parent-new.json.5678.efgh.tmp");
		fs.writeFileSync(staleTemp, "{}");
		fs.writeFileSync(freshTemp, "{}");
		await agePath(staleTemp, 8);
		const notes = path.join(stateRoot(root), "notes");
		fs.mkdirSync(notes, { recursive: true });
		const staleNotes = path.join(notes, "parent-old.json");
		fs.writeFileSync(staleNotes, "{}");
		await agePath(staleNotes, 8);

		const manager = createManager(root);
		await manager.initialize();

		expect(fs.existsSync(staleTemp)).toBe(false);
		expect(fs.existsSync(staleNotes)).toBe(false);
		expect(fs.existsSync(freshTemp)).toBe(true);
	});

	it("deletes corrupt stale foreign shared files", async () => {
		const root = temporaryDirectory();
		const sharedDir = path.join(stateRoot(root), "shared");
		fs.mkdirSync(sharedDir, { recursive: true });
		const corruptPath = path.join(sharedDir, "parent-corrupt.jsonl");
		fs.writeFileSync(corruptPath, "{ not json\n");
		await agePath(corruptPath, 8);

		const manager = createManager(root);
		await manager.initialize();

		expect(fs.existsSync(corruptPath)).toBe(false);
		expect(manager.list()).toEqual([]);
	});

	it("never sweeps this session's own shared file or its residue", async () => {
		const root = temporaryDirectory();
		const line = foreignAgentLine(root, "agent-own", {
			sessionDir: path.join(stateRoot(root), "sessions", "agent-own"),
		});
		const manager = createManager(root);
		await manager.initialize();
		const filePath = sharedFilePath(stateRoot(root), "parent-current");
		appendLine(filePath, line);
		writeResidue(root, line);
		await agePath(filePath, 8);
		await agePath(line.sessionDir, 8);

		// A fresh process (extension reload) must keep its own session state.
		const reloaded = createManager(root);
		await reloaded.initialize();

		expect(fs.existsSync(filePath)).toBe(true);
		expect(fs.existsSync(line.sessionDir)).toBe(true);
		expect(latestAgentLines(readSharedLines(filePath)).get(line.agentId)?.status).toBe("completed");
		expect(reloaded.get(line.agentId)?.status).toBe("completed");
	});
});
