/**
 * Multi-source GitHub → Notion sync worker.
 *
 * Pulls repos from several GitHub sources — Starred, Owned, Org, and
 * Collaborator — into the user-owned Notion database the local setup script
 * created. Which sources run is driven by the admin-editable `Sync Sources`
 * config DB (read live at the start of every run via direct Notion REST);
 * if that DB is unset/empty/unreadable we fall back to Starred-only.
 *
 * The `@notionhq/workers` framework requires `worker.sync` to bind to a
 * managed database. We declare a one-property heartbeat DB (`Run ID`) just
 * to satisfy that requirement — human-facing diagnostics go to the shared
 * Worker Logs DB (`src/worker-log.ts`), not this audit DB.
 *
 * Data writes go directly to the user-owned database referenced by
 * `REPOS_DATA_SOURCE_ID`. A run enumerates every enabled source, merges the
 * resulting repo refs (so a repo from two sources is one upsert carrying all
 * its affiliations), and processes a bounded slice per invocation — chaining
 * via `hasMore: true` + a `cursor` offset to keep response sizes under the
 * framework's parse limit.
 */

import { Worker } from "@notionhq/workers";
import * as Builder from "@notionhq/workers/builder";
import * as Schema from "@notionhq/workers/schema";
import { Client } from "@notionhq/client";

import {
	NOTION_VERSION,
	GITHUB_OAUTH_NAME,
} from "./repos-schema.js";
import {
	getStarredPage,
	fetchFullRepo,
	listOwnedRepos,
	listOrgRepos,
	listCollaboratorRepos,
	type Affiliation,
	type GitHubClientOptions,
	type RepoRef,
} from "./github.js";
import { upsertRepoRow } from "./upsert.js";
import { registerStarringTools } from "./tools.js";
import {
	loadSyncConfig,
	AFFILIATION_FOR,
	type SyncSource,
} from "./sync-config.js";
import { writeLog, type WorkerLogTarget } from "./worker-log.js";

// ---------- Config ---------------------------------------------------------

const NOTION_API_TOKEN          = process.env.NOTION_API_TOKEN     ?? "";
const REPOS_DATA_SOURCE_ID      = process.env.REPOS_DATA_SOURCE_ID ?? "";
const GITHUB_CLIENT_ID          = process.env.GITHUB_CLIENT_ID     ?? "";
const GITHUB_CLIENT_SECRET      = process.env.GITHUB_CLIENT_SECRET ?? "";
const GITHUB_PER_PAGE           = Math.min(100, Math.max(1, Number(process.env.GITHUB_PER_PAGE ?? "10")));
const GITHUB_README_MAX_BYTES   = Number(process.env.GITHUB_README_MAX_BYTES ?? "102400");

const SYNC_SOURCES_DATA_SOURCE_ID = process.env.SYNC_SOURCES_DATA_SOURCE_ID || undefined;
const WORKER_LOGS_DATA_SOURCE_ID  = process.env.WORKER_LOGS_DATA_SOURCE_ID  || undefined;
const WORKER_REGISTRY_PAGE_ID     = process.env.WORKER_REGISTRY_PAGE_ID     || undefined;
const WORKER_NAME                 = process.env.WORKER_NAME || "github-stars-sync";

function assertEnv() {
	const missing = (
		["NOTION_API_TOKEN", "REPOS_DATA_SOURCE_ID", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const
	).filter((n) => !process.env[n]);
	if (missing.length) {
		throw new Error(`Missing env: ${missing.join(", ")}. Run \`npm run setup\`.`);
	}
}

function logTarget(): WorkerLogTarget {
	return {
		notionApiToken: NOTION_API_TOKEN,
		dataSourceId:   WORKER_LOGS_DATA_SOURCE_ID,
		workerPageId:   WORKER_REGISTRY_PAGE_ID,
	};
}

// ---------- Worker shell --------------------------------------------------

const worker = new Worker();
export default worker;

// ---------- Sync-runs DB (framework requires `worker.sync` to bind to one) -

const STATUS_OPTIONS = [
	{ name: "Success", color: "green"  as const },
	{ name: "Partial", color: "yellow" as const },
	{ name: "Failed",  color: "red"    as const },
];

const syncRuns = worker.database("syncRuns", {
	type:               "managed",
	initialTitle:       "GitHub Stars sync runs",
	primaryKeyProperty: "Run ID",
	schema: {
		databaseIcon: Builder.emojiIcon("📋"),
		properties: {
			"Run ID":       Schema.title(),
			Started:        Schema.date(),
			Status:         Schema.select(STATUS_OPTIONS),
			"Repos Synced": Schema.number(),
			Errors:         Schema.number(),
			Notes:          Schema.richText(),
		},
	},
});

// ---------- GitHub OAuth + pacer ------------------------------------------

const githubAuth = worker.oauth("githubAuth", {
	name:                  GITHUB_OAUTH_NAME,
	authorizationEndpoint: "https://github.com/login/oauth/authorize",
	tokenEndpoint:         "https://github.com/login/oauth/access_token",
	// `read:user` covers reading the user's starred list. `repo` is required
	// for syncing/starring PRIVATE and ORGANIZATION repos, and for the
	// star/unstar write operations on private repos. Users who authorized
	// before this scope was widened must re-run
	// `ntn workers oauth start githubAuth`.
	scope:                 "read:user repo",
	clientId:              GITHUB_CLIENT_ID,
	clientSecret:          GITHUB_CLIENT_SECRET,
});

const github = worker.pacer("github", {
	allowedRequests: 5,
	intervalMs:      1000,
});

// Register the star_repo / unstar_repo tools a Notion custom agent can call.
registerStarringTools(worker, githubAuth, github);

// ---------- State ---------------------------------------------------------

interface DeltaState {
	/** Offset into the merged, ordered ref list for the current run cycle. */
	cursor?: number;
	/** Newest starred_at seen so far this cycle — carried until the cycle ends. */
	cycleNewest?: string;
	/** High-water mark of starred_at committed at the end of the last full cycle. */
	lastStarredAt?: string;
}

// ---------- Enumeration ----------------------------------------------------

/** One contributing source's affiliation + the filters it imposed. */
interface Contribution {
	affiliation: Affiliation;
	minStars: number;
	excludeArchived: boolean;
}

interface PlannedRepo extends RepoRef {
	/** Source contributions keyed by affiliation (deduped). */
	contributions: Map<Affiliation, Contribution>;
	starredAt: string | null;
}

/**
 * Enumerate every repo across all enabled sources, merging contributions so
 * each repo appears once. `Min stars` / `Exclude archived` are per-source, but
 * the list endpoints don't carry star/archived flags — so we record each
 * source's filter here and apply it after the per-repo detail fetch (see
 * `keptAffiliations`). A repo survives if it passes at least one contributing
 * source's filter. Returns a stable, ordered list plus the newest star
 * timestamp seen.
 */
async function enumerateSources(
	sources: SyncSource[],
	ghOpts: GitHubClientOptions,
	log: WorkerLogTarget,
	runId: string,
): Promise<{ repos: PlannedRepo[]; newestStarredAt: string | null; warnings: string[] }> {
	const byId = new Map<string, PlannedRepo>();
	const order: string[] = [];
	const warnings: string[] = [];
	let newestStarredAt: string | null = null;

	const add = (ref: RepoRef, source: SyncSource, starredAt: string | null) => {
		let entry = byId.get(ref.fullName);
		if (!entry) {
			entry = { ...ref, contributions: new Map(), starredAt: null };
			byId.set(ref.fullName, entry);
			order.push(ref.fullName);
		}
		const aff = AFFILIATION_FOR[source.type];
		entry.contributions.set(aff, {
			affiliation:     aff,
			minStars:        source.minStars,
			excludeArchived: source.excludeArchived,
		});
		if (starredAt) {
			entry.starredAt = starredAt;
			if (!newestStarredAt || starredAt > newestStarredAt) newestStarredAt = starredAt;
		}
	};

	for (const source of sources) {
		try {
			if (source.type === "Starred") {
				await enumerateStarred(ghOpts, (ref, starredAt) => add(ref, source, starredAt));
			} else if (source.type === "Owner") {
				const repos = await listOwnedRepos(ghOpts);
				for (const r of repos) add(r, source, null);
			} else if (source.type === "Collaborator") {
				const repos = await listCollaboratorRepos(ghOpts);
				for (const r of repos) add(r, source, null);
			} else if (source.type === "Org") {
				const repos = await listOrgRepos(source.orgOrOwner, ghOpts);
				for (const r of repos) add(r, source, null);
			}
		} catch (e: any) {
			const msg = `Source "${source.name}" (${source.type}) failed to enumerate: ${e?.message ?? e}`;
			warnings.push(msg);
			await writeLog(log, {
				title:      `Source enumeration failed: ${source.name}`,
				level:      "Error",
				capability: "githubStarsDelta",
				runId,
				message:    msg,
				detail:     String(e?.stack ?? e),
			});
		}
	}

	return {
		repos:           order.map((id) => byId.get(id)!),
		newestStarredAt,
		warnings,
	};
}

/** Walk every page of the starred list, feeding refs + timestamps to `emit`. */
async function enumerateStarred(
	ghOpts: GitHubClientOptions,
	emit: (ref: RepoRef, starredAt: string) => void,
): Promise<void> {
	let page = 1;
	while (true) {
		const result = await getStarredPage(page, 100, ghOpts);
		for (const s of result.items) {
			emit({ owner: s.owner, repo: s.repo, fullName: s.fullName }, s.starredAt);
		}
		if (!result.hasNextPage || result.items.length === 0) break;
		page++;
	}
}

/**
 * Given a repo's full detail and its source contributions, return the
 * affiliations to write — keeping only those whose source filter the repo
 * passes. A repo with no surviving affiliation is skipped entirely.
 */
function keptAffiliations(
	planned: PlannedRepo,
	stars: number,
	archived: boolean,
): Affiliation[] {
	const kept: Affiliation[] = [];
	for (const c of planned.contributions.values()) {
		if (stars < c.minStars) continue;
		if (c.excludeArchived && archived) continue;
		kept.push(c.affiliation);
	}
	return kept;
}

// ---------- Sync ----------------------------------------------------------

worker.sync("githubStarsDelta", {
	database: syncRuns,
	mode:     "incremental",
	schedule: "1d",
	execute:  async (rawState: DeltaState | undefined) => {
		const started = new Date();
		const runId   = `run-${started.toISOString().replace(/[:.]/g, "-")}`;
		assertEnv();
		const token  = await githubAuth.accessToken();
		const state  = rawState ?? {};
		const ghOpts: GitHubClientOptions = { token, wait: () => github.wait() };
		const notion = new Client({ auth: NOTION_API_TOKEN, notionVersion: NOTION_VERSION });
		const log    = logTarget();

		// Load enabled sources (safe default: Starred only).
		const config = await loadSyncConfig({
			notionApiToken: NOTION_API_TOKEN,
			dataSourceId:   SYNC_SOURCES_DATA_SOURCE_ID,
		});
		for (const w of config.warnings) console.error(`config: ${w}`);

		// Enumerate all sources, merge affiliations. Cheap relative to the
		// per-repo detail/README/upsert work that we bound below.
		const { repos, newestStarredAt, warnings } = await enumerateSources(
			config.sources, ghOpts, log, runId,
		);

		const cursor = state.cursor ?? 0;
		const slice  = repos.slice(cursor, cursor + GITHUB_PER_PAGE);

		const errorLog: Array<{ fullName: string; message: string }> = [];
		const affCounts: Record<string, number> = {};
		let processed = 0, skipped = 0;
		for (const planned of slice) {
			try {
				const full = await fetchFullRepo(
					{ owner: planned.owner, repo: planned.repo, fullName: planned.fullName },
					ghOpts,
					{ affiliations: [], starredAt: planned.starredAt },
				);
				// Apply per-source Min stars / Exclude archived now that we have
				// the detail. Repo survives if at least one source's filter passes.
				const kept = keptAffiliations(planned, full.detail.stars, full.detail.archived);
				if (kept.length === 0) { skipped++; continue; }
				full.affiliations = kept;

				await upsertRepoRow(notion, full, {
					dataSourceId:   REPOS_DATA_SOURCE_ID,
					notionApiToken: NOTION_API_TOKEN,
					readmeMaxBytes: GITHUB_README_MAX_BYTES,
				});
				processed++;
				for (const a of kept) affCounts[a] = (affCounts[a] ?? 0) + 1;
			} catch (e: any) {
				console.error(`repo[${planned.fullName}]: ${e.message}`);
				errorLog.push({ fullName: planned.fullName, message: e.message });
			}
		}

		const errors      = errorLog.length;
		const nextCursor  = cursor + slice.length;
		const moreToFetch = nextCursor < repos.length && slice.length > 0;
		console.log(`cursor=${cursor} total=${repos.length} processed=${processed} errors=${errors}${moreToFetch ? " more" : ""}`);

		// Carry the cycle's newest star timestamp until the last page commits it.
		const cycleNewest = pickNewest(state.cycleNewest ?? state.lastStarredAt ?? null, newestStarredAt);

		// On the final slice of the cycle, write a run-summary log row and
		// commit the new high-water mark.
		if (!moreToFetch) {
			await writeRunSummary(log, runId, started, repos.length, processed, skipped, errorLog, [...warnings, ...config.warnings], affCounts);
		}

		return {
			changes: [buildRunAuditRow(started, runId, cursor, repos.length, processed, errorLog, moreToFetch)],
			hasMore: moreToFetch,
			nextState: moreToFetch
				? { cursor: nextCursor, cycleNewest: cycleNewest ?? undefined, lastStarredAt: state.lastStarredAt }
				: (cycleNewest ? { lastStarredAt: cycleNewest } : undefined),
		};
	},
});

function pickNewest(a: string | null, b: string | null): string | null {
	if (!a) return b;
	if (!b) return a;
	return a > b ? a : b;
}

// ---------- Worker Logs run summary ---------------------------------------

async function writeRunSummary(
	log: WorkerLogTarget,
	runId: string,
	started: Date,
	total: number,
	processed: number,
	skipped: number,
	errorLog: ReadonlyArray<{ fullName: string; message: string }>,
	warnings: ReadonlyArray<string>,
	affCounts: Record<string, number>,
): Promise<void> {
	const errors = errorLog.length;
	const affLine = Object.entries(affCounts)
		.map(([a, n]) => `${a}: ${n}`)
		.join(", ") || "none";

	const detailLines = [
		`Total enumerated: ${total}`,
		`Processed (final slice): ${processed}`,
		`Skipped by filter (final slice): ${skipped}`,
		`Errors (final slice): ${errors}`,
		`By affiliation: ${affLine}`,
	];
	if (warnings.length) {
		detailLines.push(``, `Warnings:`, ...warnings.map((w) => `- ${w}`));
	}
	if (errorLog.length) {
		detailLines.push(``, `Failures:`, ...errorLog.map((e) => `- ${e.fullName}: ${e.message}`));
	}

	// Per-repo failures get their own Error rows for triage; the run summary
	// is a single Info (or Warning, if anything went wrong) row.
	for (const e of errorLog) {
		await writeLog(log, {
			title:      `Repo sync failed: ${e.fullName}`,
			level:      "Error",
			capability: "githubStarsDelta",
			runId,
			message:    `Could not sync ${e.fullName}.`,
			detail:     e.message,
		});
	}

	await writeLog(log, {
		title:      `Sync run ${started.toUTCString()}`,
		level:      errors > 0 ? "Warning" : "Info",
		status:     errors > 0 ? "New" : "Resolved",
		capability: "githubStarsDelta",
		runId,
		message:    `${processed} of ${total} repos synced${errors ? `, ${errors} error(s)` : ""}.`,
		detail:     detailLines.join("\n"),
	});
}

// ---------- Audit-row builder (managed syncRuns DB) -----------------------

function buildRunAuditRow(
	started: Date,
	runId: string,
	cursor: number,
	total: number,
	processed: number,
	errorLog: ReadonlyArray<{ fullName: string; message: string }>,
	moreToFetch: boolean,
) {
	const errors = errorLog.length;
	const status: "Success" | "Partial" | "Failed" =
		errors === 0 ? "Success" : processed > 0 ? "Partial" : "Failed";

	const notes = errors === 0
		? `Repos ${cursor}–${cursor + processed} of ${total} synced${moreToFetch ? " (more pending)" : ""}`
		: `${processed} synced, ${errors} ${errors === 1 ? "error" : "errors"} (offset ${cursor} of ${total})`;

	return {
		type: "upsert" as const,
		key:  runId,
		properties: {
			"Run ID":       Builder.title(runId),
			Started:        Builder.dateTime(started.toISOString()),
			Status:         Builder.select(status),
			"Repos Synced": Builder.number(processed),
			Errors:         Builder.number(errors),
			Notes:          Builder.richText(notes),
		},
		pageContentMarkdown: buildRunBody(started, cursor, total, processed, errorLog, moreToFetch),
	};
}

function buildRunBody(
	started: Date,
	cursor: number,
	total: number,
	processed: number,
	errorLog: ReadonlyArray<{ fullName: string; message: string }>,
	moreToFetch: boolean,
): string {
	const errors = errorLog.length;
	const result = errors === 0
		? `✓ Success · ${processed} repos synced`
		: processed > 0
			? `⚠ Partial · ${processed} synced (${errors} ${errors === 1 ? "error" : "errors"})`
			: `✗ Failed · 0 synced (${errors} ${errors === 1 ? "error" : "errors"})`;

	const lines = [
		`## ${started.toUTCString()}`,
		``,
		`**Result**: ${result}`,
		``,
		`Processed repos ${cursor}–${cursor + processed} of ${total} enumerated.${moreToFetch ? " More pending — the worker will re-invoke automatically." : ""}`,
	];

	if (errorLog.length > 0) {
		lines.push(``, `### Errors`, ``);
		for (const e of errorLog) {
			const short = e.message.length > 200 ? e.message.slice(0, 200) + "…" : e.message;
			lines.push(`- \`${e.fullName}\` — ${short}`);
		}
		lines.push(``, `_These often resolve on the next sync. Notion's API occasionally times out on large READMEs; the worker self-heals duplicates on the next attempt._`);
	}

	return lines.join("\n");
}
