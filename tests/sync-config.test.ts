/**
 * Tests for the Sync Sources config reader. Stubs `fetch` for the Notion
 * data-source query. Focus: the safe-default fallbacks (unset / empty /
 * unreadable) and per-row parsing + validation.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { loadSyncConfig, DEFAULT_SOURCES } from "../src/sync-config.js";

const realFetch = globalThis.fetch;
afterEach(() => { (globalThis as any).fetch = realFetch; });

function row(props: Record<string, unknown>) {
	return { properties: props };
}

function installQuery(results: unknown[], ok = true, status = 200) {
	(globalThis as any).fetch = async () => ({
		ok,
		status,
		async json() { return { results, has_more: false }; },
		async text() { return ok ? "" : "boom"; },
	}) as any;
}

test("falls back to Starred-only when the data source id is unset", async () => {
	const cfg = await loadSyncConfig({ notionApiToken: "t", dataSourceId: undefined });
	assert.deepEqual(cfg.sources, DEFAULT_SOURCES);
	assert.equal(cfg.warnings.length, 1);
});

test("falls back when the DB is unreadable", async () => {
	installQuery([], false, 403);
	const cfg = await loadSyncConfig({ notionApiToken: "t", dataSourceId: "ds" });
	assert.deepEqual(cfg.sources, DEFAULT_SOURCES);
	assert.match(cfg.warnings[0], /Couldn't read/);
});

test("falls back when there are no enabled rows", async () => {
	installQuery([
		row({ Source: { title: [{ plain_text: "Off row" }] }, Enabled: { checkbox: false }, Type: { select: { name: "Owner" } } }),
	]);
	const cfg = await loadSyncConfig({ notionApiToken: "t", dataSourceId: "ds" });
	assert.deepEqual(cfg.sources, DEFAULT_SOURCES);
});

test("parses enabled rows and applies validation", async () => {
	installQuery([
		row({
			Source: { title: [{ plain_text: "My stars" }] },
			Enabled: { checkbox: true },
			Type: { select: { name: "Starred" } },
		}),
		row({
			Source: { title: [{ plain_text: "Acme org" }] },
			Enabled: { checkbox: true },
			Type: { select: { name: "Org" } },
			"Org / Owner": { rich_text: [{ plain_text: "acme" }] },
			"Include private": { checkbox: true },
			"Min stars": { number: 10 },
			"Exclude archived": { checkbox: true },
		}),
		// Invalid: Org with empty Org/Owner → skipped with a warning.
		row({
			Source: { title: [{ plain_text: "Bad org" }] },
			Enabled: { checkbox: true },
			Type: { select: { name: "Org" } },
		}),
	]);
	const cfg = await loadSyncConfig({ notionApiToken: "t", dataSourceId: "ds" });
	assert.equal(cfg.sources.length, 2);
	assert.deepEqual(cfg.sources[0].type, "Starred");
	assert.deepEqual(cfg.sources[1], {
		name: "Acme org",
		type: "Org",
		orgOrOwner: "acme",
		includePrivate: true,
		minStars: 10,
		excludeArchived: true,
		notes: "",
	});
	assert.ok(cfg.warnings.some((w) => /Bad org/.test(w)));
});
