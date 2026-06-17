/**
 * Schema for the user-owned GitHub Stars database.
 *
 * Plain Notion REST API shape (not `@notionhq/workers/schema`). The DB is
 * created by `scripts/setup.ts` via POST /v1/databases, not by the worker —
 * see `tasks/lessons.md` for why we moved away from managed-sync schema.
 *
 * Notion's underlying API auto-grows select / multi_select options when you
 * write a name not in the current option list. So `options: []` here gives
 * us the self-healing UX the user wanted without any runtime patching.
 */

export const DB_TITLE = "GitHub Stars";
export const DB_ICON  = { type: "emoji", emoji: "⭐" } as const;

/** Property name used as the worker-side primary key (rich_text). */
export const ID_PROP = "ID";

/** Notion API version pinned across worker + scripts. */
export const NOTION_VERSION = "2026-03-11";

/**
 * OAuth capability name declared in `src/index.ts`. Used by scripts to derive
 * the env-var key Notion stores the access token under (`OAUTH_<hex>_ACCESS_TOKEN`).
 */
export const GITHUB_OAUTH_NAME = "github-oauth";

export const OWNER_TYPE_OPTIONS = [
	{ name: "User",         color: "blue"   },
	{ name: "Organization", color: "purple" },
];

/**
 * SCHEMA matches the request body shape of POST /v1/databases'
 * `initial_data_source.properties`. Order is preserved by Notion when the
 * DB is first created — keep the "user-facing" columns first.
 */
/**
 * Property order here is also the default column order in every Notion view
 * (Notion table views render in schema order unless a view explicitly
 * overrides). Reorder here, redeploy + re-setup, and every view picks it up.
 */
export const SCHEMA: Record<string, unknown> = {
	Repo:               { title: {} },
	Description:        { rich_text: {} },
	Homepage:           { url: {} },
	Languages:          { multi_select: { options: [] } },
	Stars:              { number: { format: "number_with_commas" } },
	Forks:              { number: { format: "number_with_commas" } },
	Watchers:           { number: { format: "number_with_commas" } },
	Archived:           { checkbox: {} },
	URL:                { url: {} },
	Topics:             { multi_select: { options: [] } },
	"Primary Language": { select: { options: [] } },
	"Starred At":       { date: {} },
	License:            { select: { options: [] } },
	"Owner URL":        { url: {} },
	"Owner Type":       { select: { options: OWNER_TYPE_OPTIONS } },
	Owner:              { select: { options: [] } },
	Affiliation:        { multi_select: { options: [] } },
	[ID_PROP]:          { rich_text: {} },
	"README Synced":    { date: {} },
};

/** 100-char cap, no commas (Notion rejects commas in option names). */
export function sanitizeOptionName(raw: string): string {
	return raw.replace(/,/g, ";").trim().slice(0, 100);
}

/**
 * View payloads for POST /v1/views.
 *
 * Notion default view layout does NOT preserve schema property order, so
 * every view explicitly sends `configuration.properties` with the
 * property-id list in SCHEMA order. That's how column ordering propagates.
 *
 * Property IDs are resolved by the caller (`scripts/setup.ts` GETs the
 * data source and builds the name→ID map).
 */
export function viewPayloads(
	databaseId: string,
	dataSourceId: string,
	propIds: Record<string, string>,
) {
	const orderedProperties = Object.keys(SCHEMA)
		.map((name) => propIds[name])
		.filter((id): id is string => !!id)
		.map((property_id) => ({ property_id, visible: true }));

	const table = { type: "table" as const, properties: orderedProperties };

	return [
		{
			database_id: databaseId, data_source_id: dataSourceId,
			name: "All Repos", type: "table",
			configuration: table,
			sorts: [{ property: "Starred At", direction: "descending" }],
		},
		{
			database_id: databaseId, data_source_id: dataSourceId,
			name: "Active", type: "table",
			configuration: table,
			filter: { property: "Archived", checkbox: { equals: false } },
			sorts: [{ property: "Stars", direction: "descending" }],
		},
		{
			database_id: databaseId, data_source_id: dataSourceId,
			name: "Archived", type: "table",
			configuration: table,
			filter: { property: "Archived", checkbox: { equals: true } },
			sorts: [{ property: "Stars", direction: "descending" }],
		},
		propIds.Owner ? {
			database_id: databaseId, data_source_id: dataSourceId,
			name: "By Owner", type: "table",
			configuration: {
				...table,
				group_by: { type: "select", property_id: propIds.Owner, sort: { type: "ascending" } },
			},
			sorts: [{ property: "Starred At", direction: "descending" }],
		} : null,
		propIds["Primary Language"] ? {
			database_id: databaseId, data_source_id: dataSourceId,
			name: "By Language", type: "table",
			configuration: {
				...table,
				group_by: { type: "select", property_id: propIds["Primary Language"], sort: { type: "ascending" } },
			},
			sorts: [{ property: "Stars", direction: "descending" }],
		} : null,
	].filter(Boolean) as Array<Record<string, unknown> & { name: string }>;
}
