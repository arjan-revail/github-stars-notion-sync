/**
 * Paginated iterator over rows in a Notion data source.
 *
 * One primitive replaces three near-identical query loops scattered across
 * `src/upsert.ts` (find-by-id, archive-duplicates, read-all-ids) and
 * `scripts/dedup.ts` (group-by-id).
 *
 * Pass `externalId` to filter to a single ID (page_size 10, expects rare
 * duplicates). Omit it to walk every row in the data source.
 */

import type { Client } from "@notionhq/client";

import { ID_PROP } from "./repos-schema.js";

export interface Row {
	pageId:     string;
	externalId: string;
	createdAt:  string;
}

export async function* queryRows(
	notion: Client,
	dataSourceId: string,
	externalId?: string,
): AsyncIterable<Row> {
	let cursor: string | undefined;
	do {
		const body: Record<string, unknown> = externalId !== undefined
			? {
				page_size:    10,
				start_cursor: cursor,
				filter:       { property: ID_PROP, rich_text: { equals: externalId } },
			  }
			: { page_size: 100, start_cursor: cursor };

		const r: any = await notion.request({
			path:   `data_sources/${dataSourceId}/query`,
			method: "post",
			body,
		});

		for (const p of (r.results ?? []) as Array<{ id: string; created_time: string; properties?: any }>) {
			const id = (p.properties?.[ID_PROP]?.rich_text ?? [])
				.map((t: any) => t.plain_text ?? "")
				.join("")
				.trim();
			if (id) yield { pageId: p.id, externalId: id, createdAt: p.created_time };
		}

		cursor = r.has_more ? r.next_cursor : undefined;
	} while (cursor);
}
