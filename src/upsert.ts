/**
 * Upsert a repo row into the user-owned database via raw Notion API.
 *
 * The README is the page body, sent via the 2026-03-11 markdown body param.
 * Existing rows have their properties refreshed; the page body is NOT
 * rewritten (would clobber user-added notes).
 *
 * Notion's POST /v1/pages has no idempotency. Large markdown bodies often
 * 504 at the edge while the upstream completes, and the edge then retries —
 * creating a duplicate row. After every create we re-query by ID and
 * archive any extras to keep the DB clean.
 */

import type { Client } from "@notionhq/client";

import { NOTION_VERSION } from "./repos-schema.js";
import { buildRepoProps, buildRepoIcon, multiSelectProp } from "./repo-props.js";
import { rewriteRelativeUrls, truncateMarkdown } from "./markdown.js";
import { queryRows, type Row } from "./query.js";
import type { FullRepoRecord } from "./github.js";

export interface UpsertOptions {
	dataSourceId:   string;
	notionApiToken: string;
	readmeMaxBytes: number;
}

export type UpsertResult = "created" | "updated";

/**
 * Union two affiliation lists, preserving first-seen order and dropping
 * blanks/dupes. A later sync of one source must never clobber the tags set
 * by another — so on update we merge the incoming affiliations with whatever
 * the existing row already carries.
 */
export function mergeAffiliations(
	existing: readonly string[],
	incoming: readonly string[],
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const name of [...existing, ...incoming]) {
		const n = (name ?? "").trim();
		if (!n || seen.has(n)) continue;
		seen.add(n);
		out.push(n);
	}
	return out;
}

export async function upsertRepoRow(
	notion: Client,
	rec: FullRepoRecord,
	opts: UpsertOptions,
): Promise<UpsertResult> {
	const properties = buildRepoProps(rec) as Record<string, unknown>;
	const icon       = buildRepoIcon(rec.detail.owner);

	const existing = await first(queryRows(notion, opts.dataSourceId, rec.detail.fullName));
	if (existing) {
		// Merge incoming affiliation(s) with the existing row's so a per-source
		// sync doesn't drop tags written by another source.
		const merged = mergeAffiliations(existing.affiliations, rec.affiliations);
		properties.Affiliation = multiSelectProp(merged);
		await notion.request({
			path:   `pages/${existing.pageId}`,
			method: "patch",
			body:   { properties, icon },
		});
		return "updated";
	}

	const md = buildBodyMarkdown(rec, opts.readmeMaxBytes);
	await createPageWithMarkdown(opts.notionApiToken, opts.dataSourceId, properties, icon, md);
	await archiveDuplicates(notion, opts.dataSourceId, rec.detail.fullName);
	return "created";
}

/** Map of `externalId → pageId` for every row. Used by backfill to dedup in bulk. */
export async function readExistingIds(
	notion: Client,
	dataSourceId: string,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for await (const row of queryRows(notion, dataSourceId)) {
		out.set(row.externalId, row.pageId);
	}
	return out;
}

/**
 * If two or more rows share the given external ID (Notion edge retry hit),
 * archive all but the oldest. Idempotent — no-op when the ID is unique.
 */
export async function archiveDuplicates(notion: Client, dataSourceId: string, id: string): Promise<void> {
	const rows: Row[] = [];
	for await (const row of queryRows(notion, dataSourceId, id)) rows.push(row);
	if (rows.length <= 1) return;
	const sorted = rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	for (const row of sorted.slice(1)) {
		try {
			await notion.request({
				path:   `pages/${row.pageId}`,
				method: "patch",
				body:   { in_trash: true },
			});
		} catch { /* best-effort; the next sync will retry */ }
	}
}

// ---------- internals -----------------------------------------------------

async function first<T>(it: AsyncIterable<T>): Promise<T | null> {
	for await (const v of it) return v;
	return null;
}

function buildBodyMarkdown(rec: FullRepoRecord, maxBytes: number): string {
	if (!rec.readme) return "_No README found in this repo._";
	const opts = { owner: rec.detail.owner, repo: rec.detail.repo, branch: rec.detail.defaultBranch };
	const rewritten = rewriteRelativeUrls(rec.readme, opts);
	return truncateMarkdown(rewritten, maxBytes, opts).markdown;
}

/**
 * Direct POST /v1/pages with `markdown` body param. The `@notionhq/client`
 * SDK on 2.x doesn't expose this param via `pages.create()`; we go raw.
 *
 * Retries on transient 5xx / 408 / 429 — Notion's edge sometimes 504s on
 * large markdown bodies even when the upstream completes. Combined with
 * `archiveDuplicates` (called after this returns), a double-create from a
 * retry-after-edge-504 is cleaned up automatically.
 */
const NOTION_RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const NOTION_RETRY_BACKOFF_MS = [1_500, 3_000];

async function createPageWithMarkdown(
	token: string,
	dataSourceId: string,
	properties: unknown,
	icon: unknown,
	markdown: string,
): Promise<void> {
	const body = JSON.stringify({
		parent: { data_source_id: dataSourceId },
		properties,
		icon,
		markdown,
	});
	const headers = {
		Authorization:    `Bearer ${token}`,
		"Content-Type":   "application/json",
		"Notion-Version": NOTION_VERSION,
	};

	for (let attempt = 1; attempt <= NOTION_RETRY_BACKOFF_MS.length + 1; attempt++) {
		const r = await fetch("https://api.notion.com/v1/pages", { method: "POST", headers, body });
		if (r.ok) return;

		const isLast = attempt > NOTION_RETRY_BACKOFF_MS.length;
		if (isLast || !NOTION_RETRY_STATUSES.has(r.status)) {
			const text = await r.text();
			throw new Error(`POST /v1/pages → ${r.status}: ${text.slice(0, 300)}`);
		}

		const retryAfter   = Number.parseInt(r.headers.get("retry-after") ?? "", 10);
		const retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1_000 : NOTION_RETRY_BACKOFF_MS[attempt - 1];
		await new Promise((rs) => setTimeout(rs, Math.min(retryAfterMs, 30_000)));
	}
}
