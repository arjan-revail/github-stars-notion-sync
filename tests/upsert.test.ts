/**
 * Tests for the load-bearing dedup logic. The Notion API has no idempotency
 * on POST /v1/pages, so `archiveDuplicates` is what keeps the DB clean.
 * These exercise the path with a fake `Client.request` so we don't need a
 * live workspace.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { archiveDuplicates, readExistingIds } from "../src/upsert.js";

interface RecordedCall { path: string; method: string; body?: any; }

interface QueryRow { id: string; created_time: string; properties: any; }

function makeFakeNotion(queryRows: QueryRow[]) {
	const calls: RecordedCall[] = [];
	const notion = {
		async request(args: any) {
			calls.push({ path: args.path, method: args.method, body: args.body });
			if (args.method === "post" && /\/query$/.test(args.path)) {
				// Optional filter on ID — return matches; else return all.
				const wantedId = args.body?.filter?.rich_text?.equals;
				const matches  = wantedId
					? queryRows.filter((r) =>
						(r.properties?.ID?.rich_text ?? [])
							.map((t: any) => t.plain_text ?? "")
							.join("")
							.trim() === wantedId)
					: queryRows;
				return { results: matches, has_more: false };
			}
			return {};
		},
	} as any;
	return { notion, calls };
}

function rowFor(id: string, createdAt: string, pageId: string): QueryRow {
	return {
		id:           pageId,
		created_time: createdAt,
		properties:   { ID: { rich_text: [{ plain_text: id }] } },
	};
}

test("archiveDuplicates is a no-op when 0 or 1 row exists", async () => {
	{
		const { notion, calls } = makeFakeNotion([]);
		await archiveDuplicates(notion, "ds-1", "octocat/foo");
		assert.equal(calls.filter((c) => c.method === "patch").length, 0);
	}
	{
		const { notion, calls } = makeFakeNotion([rowFor("octocat/foo", "2026-01-01T00:00:00Z", "p1")]);
		await archiveDuplicates(notion, "ds-1", "octocat/foo");
		assert.equal(calls.filter((c) => c.method === "patch").length, 0);
	}
});

test("archiveDuplicates keeps the oldest and archives the rest", async () => {
	const rows = [
		rowFor("octocat/foo", "2026-01-03T00:00:00Z", "p3"),
		rowFor("octocat/foo", "2026-01-01T00:00:00Z", "p1"),  // oldest, should survive
		rowFor("octocat/foo", "2026-01-02T00:00:00Z", "p2"),
	];
	const { notion, calls } = makeFakeNotion(rows);
	await archiveDuplicates(notion, "ds-1", "octocat/foo");

	const archives = calls.filter((c) => c.method === "patch" && c.body?.in_trash === true);
	assert.equal(archives.length, 2);
	const archivedPages = archives.map((c) => c.path.replace(/^pages\//, "")).sort();
	assert.deepEqual(archivedPages, ["p2", "p3"]);
});

test("archiveDuplicates filters by external ID (doesn't touch other repos)", async () => {
	const rows = [
		rowFor("octocat/foo", "2026-01-01T00:00:00Z", "foo-1"),
		rowFor("octocat/foo", "2026-01-02T00:00:00Z", "foo-2"),
		rowFor("anthropics/bar", "2026-01-01T00:00:00Z", "bar-1"),
	];
	const { notion, calls } = makeFakeNotion(rows);
	await archiveDuplicates(notion, "ds-1", "octocat/foo");

	const archived = calls.filter((c) => c.method === "patch").map((c) => c.path);
	assert.deepEqual(archived, ["pages/foo-2"]);  // only the newer foo, not bar
});

test("readExistingIds builds id → pageId map across pagination", async () => {
	// Simulate two pages of results
	const calls: RecordedCall[] = [];
	const notion = {
		async request(args: any) {
			calls.push({ path: args.path, method: args.method, body: args.body });
			if (calls.length === 1) {
				return {
					results: [
						rowFor("a/a", "2026-01-01T00:00:00Z", "page-a"),
						rowFor("b/b", "2026-01-02T00:00:00Z", "page-b"),
					],
					has_more:    true,
					next_cursor: "cursor-2",
				};
			}
			return {
				results:  [rowFor("c/c", "2026-01-03T00:00:00Z", "page-c")],
				has_more: false,
			};
		},
	} as any;

	const map = await readExistingIds(notion, "ds-1");
	assert.deepEqual([...map.entries()].sort(), [
		["a/a", "page-a"],
		["b/b", "page-b"],
		["c/c", "page-c"],
	]);
	assert.equal(calls.length, 2);                              // walked both pages
	assert.equal(calls[1].body.start_cursor, "cursor-2");       // continuation
});

test("readExistingIds skips rows with empty ID property", async () => {
	const notion = {
		async request() {
			return {
				results: [
					rowFor("a/a", "2026-01-01T00:00:00Z", "page-a"),
					{ id: "page-empty", created_time: "2026-01-01T00:00:00Z", properties: { ID: { rich_text: [] } } },
				],
				has_more: false,
			};
		},
	} as any;
	const map = await readExistingIds(notion, "ds-1");
	assert.deepEqual([...map.keys()], ["a/a"]);
});
