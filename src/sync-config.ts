/**
 * Read the admin-editable `Sync Sources` config DB at the start of a run.
 *
 * Each enabled row describes one source the worker should pull from. The
 * worker iterates only `Enabled` rows and applies the per-row `Min stars` /
 * `Exclude archived` filters; `Org / Owner` carries the org login (Org type)
 * or owner login (Owner type).
 *
 * Safe default: if `SYNC_SOURCES_DATA_SOURCE_ID` is unset, or the DB is
 * empty / unreadable, we fall back to the historical behavior — a single
 * implicit Starred source — and surface a warning instead of crashing.
 *
 * Direct Notion REST API (POST /v1/data_sources/{id}/query), same
 * `NOTION_VERSION` + bearer-token pattern as the rest of the worker.
 *
 * Property names are exact (admin-facing): `Source` (title), `Enabled`
 * (checkbox), `Type` (select), `Org / Owner` (rich_text), `Include private`
 * (checkbox), `Min stars` (number), `Exclude archived` (checkbox),
 * `Notes` (rich_text).
 */

import { NOTION_VERSION } from "./repos-schema.js";
import type { Affiliation } from "./github.js";

export type SourceType = "Starred" | "Owner" | "Org" | "Collaborator";

export interface SyncSource {
	/** Title of the row — for logging/diagnostics. */
	name: string;
	type: SourceType;
	/** Org login (Org) or owner login (Owner). Empty for Starred/Collaborator. */
	orgOrOwner: string;
	includePrivate: boolean;
	/** Drop repos with fewer stars than this. 0/undefined disables the filter. */
	minStars: number;
	excludeArchived: boolean;
	notes: string;
}

export interface SyncConfig {
	sources: SyncSource[];
	/** Non-fatal problems to surface in the run summary / Worker Logs. */
	warnings: string[];
}

/** Map a `SourceType` to the `Affiliation` tag written on the repo row. */
export const AFFILIATION_FOR: Record<SourceType, Affiliation> = {
	Starred:      "Starred",
	Owner:        "Owner",
	Org:          "Org",
	Collaborator: "Collaborator",
};

const VALID_TYPES: ReadonlySet<string> = new Set<SourceType>([
	"Starred",
	"Owner",
	"Org",
	"Collaborator",
]);

/** The implicit source used when the config DB is absent/empty/unreadable. */
export const DEFAULT_SOURCES: SyncSource[] = [
	{
		name:            "Starred (default)",
		type:            "Starred",
		orgOrOwner:      "",
		includePrivate:  false,
		minStars:        0,
		excludeArchived: false,
		notes:           "",
	},
];

export interface LoadConfigOptions {
	notionApiToken: string;
	dataSourceId:   string | undefined;
}

/**
 * Load the enabled sources from the `Sync Sources` config DB. Never throws —
 * any failure degrades to `DEFAULT_SOURCES` plus a warning.
 */
export async function loadSyncConfig(opts: LoadConfigOptions): Promise<SyncConfig> {
	if (!opts.dataSourceId) {
		return {
			sources:  DEFAULT_SOURCES,
			warnings: ["SYNC_SOURCES_DATA_SOURCE_ID is unset — syncing the Starred source only."],
		};
	}

	let rows: any[];
	try {
		rows = await queryAll(opts.notionApiToken, opts.dataSourceId);
	} catch (e: any) {
		return {
			sources:  DEFAULT_SOURCES,
			warnings: [`Couldn't read Sync Sources config (${e?.message ?? e}) — syncing the Starred source only.`],
		};
	}

	const warnings: string[] = [];
	const sources: SyncSource[] = [];
	for (const row of rows) {
		const parsed = parseRow(row, warnings);
		if (parsed) sources.push(parsed);
	}

	if (sources.length === 0) {
		warnings.push("No enabled rows in Sync Sources — syncing the Starred source only.");
		return { sources: DEFAULT_SOURCES, warnings };
	}

	return { sources, warnings };
}

// ---------- internals -----------------------------------------------------

function parseRow(page: any, warnings: string[]): SyncSource | null {
	const props = page?.properties ?? {};
	const enabled = props.Enabled?.checkbox === true;
	if (!enabled) return null;

	const name = richText(props.Source?.title) || "(untitled)";
	const type = props.Type?.select?.name as string | undefined;
	if (!type || !VALID_TYPES.has(type)) {
		warnings.push(`Sync source "${name}" has an invalid Type (${type ?? "empty"}) — skipped.`);
		return null;
	}

	const orgOrOwner = richText(props["Org / Owner"]?.rich_text);
	if ((type === "Org" || type === "Owner") && !orgOrOwner) {
		warnings.push(`Sync source "${name}" is ${type} but "Org / Owner" is empty — skipped.`);
		return null;
	}

	return {
		name,
		type: type as SourceType,
		orgOrOwner,
		includePrivate:  props["Include private"]?.checkbox === true,
		minStars:        Number(props["Min stars"]?.number ?? 0) || 0,
		excludeArchived: props["Exclude archived"]?.checkbox === true,
		notes:           richText(props.Notes?.rich_text),
	};
}

function richText(arr: any): string {
	if (!Array.isArray(arr)) return "";
	return arr.map((t: any) => t?.plain_text ?? t?.text?.content ?? "").join("").trim();
}

async function queryAll(token: string, dataSourceId: string): Promise<any[]> {
	const out: any[] = [];
	let cursor: string | undefined;
	do {
		const body: Record<string, unknown> = { page_size: 100 };
		if (cursor) body.start_cursor = cursor;

		const r = await fetch(`https://api.notion.com/v1/data_sources/${dataSourceId}/query`, {
			method:  "POST",
			headers: {
				Authorization:    `Bearer ${token}`,
				"Content-Type":   "application/json",
				"Notion-Version": NOTION_VERSION,
			},
			body: JSON.stringify(body),
		});
		if (!r.ok) {
			const text = await r.text();
			throw new Error(`POST /v1/data_sources/${dataSourceId}/query → ${r.status}: ${text.slice(0, 200)}`);
		}
		const json: any = await r.json();
		out.push(...((json.results ?? []) as any[]));
		cursor = json.has_more ? json.next_cursor : undefined;
	} while (cursor);
	return out;
}
