/**
 * One-time database dedup. Groups rows by external ID; for any ID with more
 * than one row, archives all but the oldest (lowest `created_time`).
 *
 *   npm run dedup
 *
 * Idempotent — re-running with no dupes is a no-op. Same primitive as the
 * post-create dedup in the worker — see `src/query.ts`.
 */

import { notionClient, requireEnv } from "./lib.js";
import { queryRows, type Row } from "../src/query.js";

async function main() {
	const notion = notionClient(requireEnv("NOTION_API_TOKEN"));
	const ds     = requireEnv("REPOS_DATA_SOURCE_ID");

	const byId = new Map<string, Row[]>();
	let scanned = 0;
	for await (const row of queryRows(notion, ds)) {
		scanned++;
		const list = byId.get(row.externalId) ?? [];
		list.push(row);
		byId.set(row.externalId, list);
	}

	let archived = 0;
	const dupeIds: string[] = [];
	for (const [id, list] of byId) {
		if (list.length <= 1) continue;
		dupeIds.push(`${id} (${list.length})`);
		const sorted = [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		for (const row of sorted.slice(1)) {
			try {
				await notion.request({ path: `pages/${row.pageId}`, method: "patch", body: { in_trash: true } });
				archived++;
			} catch (e: any) {
				console.error(`  ✗ ${id}/${row.pageId}: ${e.message}`);
			}
		}
	}

	console.log(`Scanned ${scanned} rows, ${byId.size} unique IDs`);
	console.log(`Found ${dupeIds.length} IDs with duplicates: ${dupeIds.join(", ") || "—"}`);
	console.log(`Archived ${archived} duplicate rows`);
}

main().catch((err) => { console.error(err); process.exit(1); });
