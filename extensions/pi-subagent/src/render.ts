import type { ExtensionContext, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentManager } from "./manager.ts";
import { findSessionFileSync, type SessionStats, sessionFileStats } from "./transcript-view.ts";
import type { AgentRecord, AgentStatus } from "./types.ts";

export const AGENT_PANEL_WIDGET_KEY = "pi-subagent-agents";

const PANEL_TASK_LIMIT = 40;
const AGENT_PANEL_MAX_ROWS = 8;
/** Maximum width of the collapsed failure hint under a rendered tool result. */
const MAX_ERROR_HINT = 120;
/** Minimum wall time between session-file path scans for one child session. */
const SESSION_PATH_REFRESH_MS = 500;

export interface AgentToolDetails {
	operation: "start" | "stop" | "resume" | "note" | "concurrency";
	records: AgentRecord[];
	error?: string;
}

export class BoundedText implements Component {
	private readonly text: string;

	constructor(text: string) {
		this.text = text;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		return this.text.split("\n").map((line) => truncateToWidth(line, safeWidth));
	}

	invalidate(): void {}
}

function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	return `${Math.round(count / 1000)}k`;
}

function truncateText(value: string, limit: number): string {
	// Tasks are multi-line prompt text; flatten to a single line so rows rendered
	// as one terminal line do not break the diff-renderer line model.
	const singleLine = value.replace(/\s*\n\s*/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, Math.max(0, limit - 3))}...`;
}

interface SessionPathEntry {
	path: string | undefined;
	resolvedAt: number;
}

const sessionPathCache = new Map<string, SessionPathEntry>();

/**
 * Child session file for `record`. Render paths are synchronous and run per
 * frame, so the mid-run directory scan is cached: the file for a given child
 * session never changes once it exists.
 */
export function resolveSessionPath(record: AgentRecord, now = Date.now()): string | undefined {
	if (record.childSessionPath) return record.childSessionPath;
	const key = `${record.childSessionDir}\0${record.childSessionId}`;
	const cached = sessionPathCache.get(key);
	if (cached && now - cached.resolvedAt < SESSION_PATH_REFRESH_MS) return cached.path;
	const found = findSessionFileSync(record.childSessionDir, record.childSessionId);
	sessionPathCache.set(key, { path: found, resolvedAt: now });
	return found;
}

/** Cached statistics for the record's child session file (all zeros until it exists). */
export function recordSessionStats(record: AgentRecord, now = Date.now()): SessionStats {
	return sessionFileStats(resolveSessionPath(record, now), now);
}

function statusGlyph(status: AgentStatus): string {
	switch (status) {
		case "queued":
			return "○";
		case "running":
			return "●";
		case "completed":
			return "✓";
		case "failed":
			return "✗";
		case "stopped":
			return "■";
		case "interrupted":
			return "■";
	}
}

function statusGlyphColor(status: AgentStatus): "success" | "error" | "warning" | "muted" {
	switch (status) {
		case "completed":
			return "success";
		case "failed":
			return "error";
		case "running":
		case "stopped":
		case "interrupted":
			return "warning";
		case "queued":
			return "muted";
	}
}

export function formatDuration(record: AgentRecord, now = Date.now()): string {
	const start = Date.parse(record.startedAt ?? record.createdAt);
	const end = record.endedAt ? Date.parse(record.endedAt) : now;
	const seconds = Math.max(0, Math.floor((end - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatAgentRow(record: AgentRecord, width: number): string {
	const label = record.definition.displayName ?? record.definition.name;
	// Statistics come from the child session file; this row is built rarely
	// (command output), so a synchronous read is fine here.
	const stats = recordSessionStats(record);
	const model = record.model ?? record.definition.model ?? "main";
	const summary = `${label} | ${record.status} | ${stats.toolCount} tools | ${formatTokens(stats.tokens)} tokens | ${formatDuration(record)} | model ${model}`;
	return truncateToWidth(summary, Math.max(1, width));
}

function statusColor(record: AgentRecord): "success" | "error" | "warning" | "muted" {
	if (record.status === "completed") return "success";
	if (record.status === "failed" || record.status === "stopped") return "error";
	if (record.status === "running" || record.status === "queued") return "warning";
	return "muted";
}

function renderRecord(record: AgentRecord, expanded: boolean, theme: Theme): string {
	const label = record.definition.displayName ?? record.definition.name;
	const stats = recordSessionStats(record);
	let text = `${theme.fg(statusColor(record), record.status)} ${theme.fg("accent", label)}`;
	text += theme.fg(
		"dim",
		` | ${record.agentId} | ${stats.toolCount} tools | ${formatTokens(stats.tokens)} tokens | ${formatDuration(record)}`,
	);
	if (expanded) {
		// Execution detail lives in the child transcript (`/agents` detail view), not
		// here; this card only explains what the agent was asked to do and why it failed.
		text += `\n${theme.fg("muted", "Task: ")}${record.task}`;
		if (record.error) text += `\n${theme.fg("error", record.error.trim())}`;
		if (record.cleanupError) text += `\n${theme.fg("warning", `Worktree retained: ${record.cleanupError}`)}`;
	} else {
		// Collapsed stays one line per record, so only the first failure line is
		// worth adding; everything else needs the expanded card.
		const error = record.error ? truncateText(record.error.trim(), MAX_ERROR_HINT) : "";
		const cleanup =
			record.error || !record.cleanupError ? "" : truncateText(record.cleanupError.trim(), MAX_ERROR_HINT);
		if (error) text += `\n${theme.fg("error", error)}`;
		else if (cleanup) text += `\n${theme.fg("warning", cleanup)}`;
	}
	return text;
}

// ============================================================================
// Persistent agent panel (setWidget)
// ============================================================================

function isActiveStatus(status: AgentStatus): boolean {
	return status === "queued" || status === "running";
}

function comparePanelRecords(a: AgentRecord, b: AgentRecord): number {
	const activeA = isActiveStatus(a.status) ? 0 : 1;
	const activeB = isActiveStatus(b.status) ? 0 : 1;
	if (activeA !== activeB) return activeA - activeB;
	const timeA = Date.parse(isActiveStatus(a.status) ? a.createdAt : (a.endedAt ?? a.updatedAt));
	const timeB = Date.parse(isActiveStatus(b.status) ? b.createdAt : (b.endedAt ?? b.updatedAt));
	return timeB - timeA;
}

/**
 * Live row text for the panel: the latest assistant text from the child session
 * file, else the launch task before the child has said anything. Multi-line text
 * is flattened to a single line for the one-row-per-record line model.
 */
function panelRowText(record: AgentRecord, stats: SessionStats): string {
	const lastText = stats.lastText.trim();
	if (lastText) return truncateText(lastText, PANEL_TASK_LIMIT);
	return truncateText(record.task, PANEL_TASK_LIMIT);
}

function formatPanelRow(record: AgentRecord, theme: Theme, width: number): string {
	const label = record.definition.displayName ?? record.definition.name;
	// `recordSessionStats` throttles per session file (~500ms, size-gated), so the
	// per-frame row build never re-reads a whole file.
	const stats = recordSessionStats(record);
	const row = ` ${theme.fg(statusGlyphColor(record.status), statusGlyph(record.status))} ${theme.fg("accent", label)} ${theme.fg("dim", panelRowText(record, stats))} | ${stats.toolCount} tools | ${formatTokens(stats.tokens)} tok | ${formatDuration(record)}`;
	return truncateToWidth(row, Math.max(1, width));
}

/**
 * Live agent list widget shown above the editor. Rows are recomputed from the
 * manager registry on every frame, so no event-driven refresh is required
 * while the widget is registered.
 */
export class AgentPanel implements Component {
	private readonly manager: AgentManager;
	private readonly theme: Theme;
	private readonly maxRows: number;

	constructor(manager: AgentManager, theme: Theme, maxRows: number = AGENT_PANEL_MAX_ROWS) {
		this.manager = manager;
		this.theme = theme;
		this.maxRows = maxRows;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const records = this.manager.list();
		if (records.length === 0) return [];
		const safeWidth = Math.max(1, width);
		// The panel tracks queued/running agents only; terminal rows drop out
		// immediately ("use and go"). Records stay in the registry for `/agents`
		// and resume, but the widget renders nothing once no active agent remains.
		const active = records.filter((record) => isActiveStatus(record.status));
		if (active.length === 0) return [];
		const ordered = [...active].sort(comparePanelRecords);
		const lines = [
			truncateToWidth(
				`${this.theme.fg("accent", "pi-subagent")} ${this.theme.fg("dim", `· ${ordered.length} active`)}`,
				safeWidth,
			),
		];
		for (const record of ordered.slice(0, this.maxRows)) {
			lines.push(formatPanelRow(record, this.theme, safeWidth));
		}
		if (ordered.length > this.maxRows) {
			lines.push(truncateToWidth(this.theme.fg("dim", `+${ordered.length - this.maxRows} more`), safeWidth));
		}
		return lines;
	}
}

/**
 * Show or hide the persistent agent panel above the editor.
 *
 * Called from `updateStatus()` in `index.ts` on `session_start` and on every
 * lifecycle/terminal event. The panel component reads live manager state on
 * every render, so repeat calls are cheap and no activity subscription is
 * needed inside this module. The widget stays registered while any record
 * exists so terminal rows never flash back; `AgentPanel.render` filters to
 * active records, so the widget renders nothing once no active agent remains.
 */
export function registerAgentPanel(ctx: ExtensionContext, manager: AgentManager | undefined): void {
	if (!ctx.hasUI) return;
	if (!manager || manager.list().length === 0) {
		ctx.ui.setWidget(AGENT_PANEL_WIDGET_KEY, undefined);
		return;
	}
	ctx.ui.setWidget(AGENT_PANEL_WIDGET_KEY, (_tui, theme) => new AgentPanel(manager, theme));
}

export function renderAgentResult(
	details: AgentToolDetails | undefined,
	options: ToolRenderResultOptions,
	theme: Theme,
): Component {
	if (!details) return new BoundedText(theme.fg("muted", "No agent details"));
	if (details.error) return new BoundedText(theme.fg("error", details.error));
	if (details.records.length === 0) return new BoundedText(theme.fg("muted", "No agents"));
	let text = details.records.map((record) => renderRecord(record, options.expanded, theme)).join("\n\n");
	// Expanding only reveals more for records that failed; successful records look
	// the same in both states, so the hint would be noise there.
	if (!options.expanded && details.records.some((record) => record.error || record.cleanupError)) {
		text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
	}
	return new BoundedText(text);
}
