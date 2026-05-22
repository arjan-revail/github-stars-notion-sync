/**
 * Daily delta sync — pulls newly-starred GitHub repos into the user-owned
 * Notion database the local setup script created.
 *
 * The `@notionhq/workers` framework requires `worker.sync` to bind to a
 * managed database. We declare a one-property heartbeat DB (`Run ID`) just
 * to satisfy that requirement — diagnostic info lives in `ntn workers runs
 * logs <id>`, not in the Notion DB.
 *
 * Data writes go directly to the user-owned database referenced by
 * `REPOS_DATA_SOURCE_ID`. State carries `lastStarredAt` plus an optional
 * `page` cursor when chained via `hasMore: true`. Each invocation processes
 * exactly one GitHub page to keep response sizes bounded under the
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
import { getStarredPage, fetchFullRepo } from "./github.js";
import { upsertRepoRow } from "./upsert.js";
import { registerStarringTools } from "./tools.js";

// ---------- Config ---------------------------------------------------------

const NOTION_API_TOKEN        = process.env.NOTION_API_TOKEN     ?? "";
const REPOS_DATA_SOURCE_ID    = process.env.REPOS_DATA_SOURCE_ID ?? "";
const GITHUB_CLIENT_ID        = process.env.GITHUB_CLIENT_ID     ?? "";
const GITHUB_CLIENT_SECRET    = process.env.GITHUB_CLIENT_SECRET ?? "";
const GITHUB_PER_PAGE         = Math.min(100, Math.max(1, Number(process.env.GITHUB_PER_PAGE ?? "10")));
const GITHUB_README_MAX_BYTES = Number(process.env.GITHUB_README_MAX_BYTES ?? "102400");

function assertEnv() {
	const missing = (
		["NOTION_API_TOKEN", "REPOS_DATA_SOURCE_ID", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"] as const
	).filter((n) => !process.env[n]);
	if (missing.length) {
		throw new Error(`Missing env: ${missing.join(", ")}. Run \`npm run setup\`.`);
	}
}

// ---------- Worker shell --------------------------------------------------

const worker = new Worker();
export default worker;

// ---------- Sync-runs DB (framework requires `worker.sync` to bind to one) -
//
// We can't drop the DB declaration — the framework requires it — so make it
// useful. Each invocation upserts a row with start time, status, repo
// counts, and a markdown body listing any per-repo errors.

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
	// `read:user` covers reading starred repos; `public_repo` is required by
	// GitHub for the star/unstar write operations exposed via worker tools.
	// Users who authorized before this scope was added must re-run
	// `ntn workers oauth start githubAuth`.
	scope:                 "read:user public_repo",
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
	lastStarredAt?: string;
	page?:          number;
	cycleNewest?:   string;
}

// ---------- Sync ----------------------------------------------------------

worker.sync("githubStarsDelta", {
	database: syncRuns,
	mode:     "incremental",
	schedule: "1d",
	execute:  async (rawState: DeltaState | undefined) => {
		// env / oauth / github page-fetch failures propagate to the framework —
		// they appear in `ntn workers runs logs <id>` and the run is recorded
		// as failed. Per-item failures inside the loop are caught + counted +
		// logged so a single broken repo doesn't take down the whole page.
		const started = new Date();
		assertEnv();
		const token  = await githubAuth.accessToken();
		const state  = rawState ?? {};
		const ghOpts = { token, wait: () => github.wait() };
		const notion = new Client({ auth: NOTION_API_TOKEN, notionVersion: NOTION_VERSION });

		const lastStarredAt = state.lastStarredAt ?? "";
		const page          = state.page          ?? 1;
		let   newestSeen    = state.cycleNewest   ?? lastStarredAt;

		const pageResult = await getStarredPage(page, GITHUB_PER_PAGE, ghOpts);

		const errorLog: Array<{ fullName: string; message: string }> = [];
		let added = 0, stopped = false;
		for (const star of pageResult.items) {
			if (lastStarredAt && star.starredAt <= lastStarredAt) { stopped = true; break; }
			try {
				const full = await fetchFullRepo(star, ghOpts);
				await upsertRepoRow(notion, full, {
					dataSourceId:   REPOS_DATA_SOURCE_ID,
					notionApiToken: NOTION_API_TOKEN,
					readmeMaxBytes: GITHUB_README_MAX_BYTES,
				});
				added++;
				if (star.starredAt > newestSeen) newestSeen = star.starredAt;
			} catch (e: any) {
				console.error(`repo[${star.fullName}]: ${e.message}`);
				errorLog.push({ fullName: star.fullName, message: e.message });
			}
		}
		const errors      = errorLog.length;
		const moreToFetch = !stopped && pageResult.hasNextPage && pageResult.items.length > 0;
		console.log(`p${page} items=${pageResult.items.length} added=${added} errors=${errors}${stopped ? " stopped" : ""}`);

		return {
			changes:   [buildRunAuditRow(started, page, pageResult.items.length, added, errorLog, moreToFetch)],
			hasMore:   moreToFetch,
			nextState: moreToFetch
				? { lastStarredAt, page: page + 1, cycleNewest: newestSeen }
				: (newestSeen ? { lastStarredAt: newestSeen } : undefined),
		};
	},
});

// ---------- Audit-row builder ---------------------------------------------

function buildRunAuditRow(
	started: Date,
	page: number,
	pageItemCount: number,
	added: number,
	errorLog: ReadonlyArray<{ fullName: string; message: string }>,
	moreToFetch: boolean,
) {
	const runId  = `run-${started.toISOString().replace(/[:.]/g, "-")}`;
	const errors = errorLog.length;
	const status: "Success" | "Partial" | "Failed" =
		errors === 0 ? "Success" : added > 0 ? "Partial" : "Failed";

	const notes = errors === 0
		? `Page ${page}: ${added} of ${pageItemCount} synced${moreToFetch ? " (more pages pending)" : ""}`
		: `Page ${page}: ${added} of ${pageItemCount} synced, ${errors} ${errors === 1 ? "error" : "errors"}`;

	return {
		type: "upsert" as const,
		key:  runId,
		properties: {
			"Run ID":       Builder.title(runId),
			Started:        Builder.dateTime(started.toISOString()),
			Status:         Builder.select(status),
			"Repos Synced": Builder.number(added),
			Errors:         Builder.number(errors),
			Notes:          Builder.richText(notes),
		},
		pageContentMarkdown: buildRunBody(started, page, pageItemCount, added, errorLog, moreToFetch),
	};
}

function buildRunBody(
	started: Date,
	page: number,
	pageItemCount: number,
	added: number,
	errorLog: ReadonlyArray<{ fullName: string; message: string }>,
	moreToFetch: boolean,
): string {
	const errors = errorLog.length;
	const result = errors === 0
		? `✓ Success · ${added} of ${pageItemCount} new repos synced`
		: added > 0
			? `⚠ Partial · ${added} of ${pageItemCount} synced (${errors} ${errors === 1 ? "error" : "errors"})`
			: `✗ Failed · 0 of ${pageItemCount} synced (${errors} ${errors === 1 ? "error" : "errors"})`;

	const lines = [
		`## ${started.toUTCString()}`,
		``,
		`**Result**: ${result}`,
		``,
		`Processed GitHub starred list page ${page}.${moreToFetch ? " More pages pending — the worker will re-invoke automatically." : ""}`,
	];

	if (errorLog.length > 0) {
		lines.push(``, `### Errors`, ``);
		for (const e of errorLog) {
			// Truncate each error message so a giant 504 HTML response doesn't
			// blow past the markdown body's practical limits.
			const short = e.message.length > 200 ? e.message.slice(0, 200) + "…" : e.message;
			lines.push(`- \`${e.fullName}\` — ${short}`);
		}
		lines.push(``, `_These often resolve on the next sync. Notion's API occasionally times out on large READMEs; the worker self-heals duplicates on the next attempt._`);
	}

	return lines.join("\n");
}
