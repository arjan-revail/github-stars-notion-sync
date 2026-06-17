/**
 * Write human-facing log rows to the shared Worker Logs data source.
 *
 * This replaces reliance on the private `syncRuns` audit DB for error
 * visibility. (The framework still requires `syncRuns` to exist because
 * `worker.sync` must bind to a managed database — but operators read the
 * shared Worker Logs DB, not the per-worker audit DB.)
 *
 * Direct Notion REST (POST /v1/pages), same `NOTION_VERSION` + bearer-token
 * pattern as `src/upsert.ts`. Best-effort: a logging failure must never take
 * down a sync, so `writeLog` swallows its own errors (after a single
 * `console.error`) rather than throwing into the hot path.
 *
 * Worker Logs schema (exact, Dutch property names as defined in the
 * workspace): `Titel` (title), `Level` (select Info|Warning|Error),
 * `Status` (select New|Acknowledged|Resolved), `Tijdstip` (date),
 * `Run/Delivery ID` (rich_text), `Capability` (rich_text),
 * `Bericht (user)` (rich_text), `Technisch detail` (rich_text),
 * `Context-link` (url), `Worker (link)` (relation → Workers registry).
 */

import { NOTION_VERSION } from "./repos-schema.js";

export type LogLevel = "Info" | "Warning" | "Error";
export type LogStatus = "New" | "Acknowledged" | "Resolved";

export interface WorkerLogTarget {
	notionApiToken: string;
	/** Worker Logs data source ID; logging is a no-op when unset. */
	dataSourceId:   string | undefined;
	/** Workers-registry page ID for the `Worker (link)` relation. */
	workerPageId:   string | undefined;
}

export interface LogEntry {
	title:   string;
	level:   LogLevel;
	/** Defaults to "New" for Error, "Resolved" for Info, "New" otherwise. */
	status?: LogStatus;
	/** Run / delivery id, if known. */
	runId?:      string;
	capability?: string;
	/** Human-readable message. */
	message?: string;
	/** Technical detail (stack, counters, error text). */
	detail?: string;
	/** URL to context (run logs, source row, etc.). */
	contextLink?: string;
	/** ISO timestamp; defaults to now. */
	timestamp?: string;
}

const RICH_TEXT_CAP = 2000;

function richText(s: string | null | undefined) {
	if (!s) return { rich_text: [] };
	const content = s.length > RICH_TEXT_CAP ? s.slice(0, RICH_TEXT_CAP - 1) + "…" : s;
	return { rich_text: [{ type: "text", text: { content } }] };
}

function buildProperties(target: WorkerLogTarget, entry: LogEntry): Record<string, unknown> {
	const status: LogStatus =
		entry.status ?? (entry.level === "Info" ? "Resolved" : "New");
	const ts = entry.timestamp ?? new Date().toISOString();

	const props: Record<string, unknown> = {
		Titel:               { title: [{ type: "text", text: { content: entry.title.slice(0, RICH_TEXT_CAP) } }] },
		Level:               { select: { name: entry.level } },
		Status:              { select: { name: status } },
		Tijdstip:            { date: { start: ts } },
		"Run/Delivery ID":   richText(entry.runId),
		Capability:          richText(entry.capability),
		"Bericht (user)":    richText(entry.message),
		"Technisch detail":  richText(entry.detail),
		"Context-link":      { url: entry.contextLink || null },
	};
	if (target.workerPageId) {
		props["Worker (link)"] = { relation: [{ id: target.workerPageId }] };
	}
	return props;
}

/**
 * Write one log row. Best-effort — never throws. Returns true on success so
 * callers can decide whether to fall back to `console.error`.
 */
export async function writeLog(target: WorkerLogTarget, entry: LogEntry): Promise<boolean> {
	if (!target.dataSourceId) return false;
	try {
		const r = await fetch("https://api.notion.com/v1/pages", {
			method:  "POST",
			headers: {
				Authorization:    `Bearer ${target.notionApiToken}`,
				"Content-Type":   "application/json",
				"Notion-Version": NOTION_VERSION,
			},
			body: JSON.stringify({
				parent:     { data_source_id: target.dataSourceId },
				properties: buildProperties(target, entry),
			}),
		});
		if (!r.ok) {
			const text = await r.text();
			console.error(`worker-log: POST /v1/pages → ${r.status}: ${text.slice(0, 200)}`);
			return false;
		}
		return true;
	} catch (e: any) {
		console.error(`worker-log: ${e?.message ?? e}`);
		return false;
	}
}
