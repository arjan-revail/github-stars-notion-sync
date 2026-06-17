/**
 * Build raw Notion API property payloads from a `FullRepoRecord`.
 *
 * Output is the exact shape POST /v1/pages expects under `properties` — used
 * by both the local backfill script and the deployed delta worker.
 *
 * Title is built with a `link` annotation so the repo name is clickable in
 * Notion. Open-vocab selects (Owner, Languages, Topics, etc.) auto-grow on
 * write — that's a documented Notion API behavior, not something the
 * framework gates.
 */

import { sanitizeOptionName } from "./repos-schema.js";
import type { FullRepoRecord } from "./github.js";

const RICH_TEXT_CAP = 2000;

function richTextProp(s: string | null | undefined) {
	if (!s) return { rich_text: [] };
	return { rich_text: [{ type: "text", text: { content: truncate(s) } }] };
}

function titleLink(text: string, url: string) {
	return {
		title: [{
			type: "text",
			text: { content: text.slice(0, RICH_TEXT_CAP), link: { url } },
		}],
	};
}

function urlProp(u: string | null | undefined) { return { url: u || null }; }
function dateProp(iso: string | null | undefined) {
	if (!iso) return { date: null };
	return { date: { start: iso } };
}
function checkboxProp(b: boolean) { return { checkbox: b }; }
function numberProp(n: number | null | undefined) { return { number: n ?? null }; }
function selectProp(name: string | null | undefined) {
	if (!name) return { select: null };
	return { select: { name: sanitizeOptionName(name) } };
}
export function multiSelectProp(names: readonly string[]) {
	return {
		multi_select: names
			.map(sanitizeOptionName)
			.filter((n) => n.length > 0)
			.map((name) => ({ name })),
	};
}

/**
 * Build the property payload for a repo row. Returns the full schema set;
 * nullable fields use `null` payloads rather than being omitted, which
 * matches Notion's "clear this property" semantics and keeps update calls
 * deterministic.
 */
export function buildRepoProps(rec: FullRepoRecord, syncedAt: Date = new Date()) {
	const { detail, languages, affiliations, starredAt } = rec;
	const todayIso = syncedAt.toISOString().slice(0, 10);

	return {
		Repo:               titleLink(detail.fullName, detail.htmlUrl),
		Description:        richTextProp(detail.description),
		Homepage:           urlProp(detail.homepage),
		Languages:          multiSelectProp(languages),
		Stars:              numberProp(detail.stars),
		Forks:              numberProp(detail.forks),
		Watchers:           numberProp(detail.watchers),
		Archived:           checkboxProp(detail.archived),
		URL:                urlProp(detail.htmlUrl),
		Topics:             multiSelectProp(detail.topics),
		"Primary Language": selectProp(detail.primaryLanguage),
		"Starred At":       dateProp(starredAt ? starredAt.slice(0, 10) : null),
		License:            selectProp(detail.license),
		"Owner URL":        urlProp(detail.ownerUrl),
		"Owner Type":       selectProp(detail.ownerType),
		Owner:              selectProp(detail.owner),
		Affiliation:        multiSelectProp(affiliations),
		ID:                 richTextProp(detail.fullName),
		"README Synced":    dateProp(todayIso),
	};
}

/** Owner avatar as the row icon. */
export function buildRepoIcon(owner: string) {
	return { type: "external", external: { url: `https://github.com/${owner}.png?size=200` } };
}

function truncate(s: string): string {
	return s.length > RICH_TEXT_CAP ? s.slice(0, RICH_TEXT_CAP - 1) + "…" : s;
}
