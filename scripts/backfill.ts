/**
 * Walk every page of the user's GitHub starred repos and upsert each row
 * into the user-owned Notion database via direct REST API.
 *
 *   npm run backfill
 *
 * Idempotent: queries existing rows once at the start, only creates pages
 * for IDs not yet present, and updates existing rows' properties.
 *
 * Auth: GitHub via the OAuth access token Notion stored after the worker
 * authorized — pulled into `.env` as `OAUTH_<hex>_ACCESS_TOKEN`. Set
 * `GITHUB_TOKEN` in `.env` for a fallback PAT (handy during dev).
 */

import { C, notionClient, requireEnv, readDotenv, bail, Spinner } from "./lib.js";
import { GITHUB_OAUTH_NAME } from "../src/repos-schema.js";
import { getStarredPage, fetchFullRepo } from "../src/github.js";
import { upsertRepoRow, readExistingIds } from "../src/upsert.js";

export interface BackfillConfig {
	notionToken:    string;
	dataSourceId:   string;
	githubToken:    string;
	perPage:        number;
	readmeMaxBytes: number;
}

/**
 * Resolves a GitHub token from a given env-shape object.
 *
 * Prefers `GITHUB_TOKEN` (PAT) for dev; falls back to the OAuth access
 * token Notion stored under a deterministic key derived from the OAuth
 * capability name. Centralizing the key derivation in `repos-schema.ts`
 * keeps the worker and the script honest about the same convention.
 */
export function pickGithubToken(env: Record<string, string | undefined>): string {
	if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
	const oauthKey = `OAUTH_${Buffer.from(GITHUB_OAUTH_NAME, "utf8").toString("hex").toUpperCase()}_ACCESS_TOKEN`;
	if (env[oauthKey]) return env[oauthKey]!;
	bail(`No GitHub token found. Set GITHUB_TOKEN in .env (PAT) or run \`ntn workers env pull --yes\` after authorizing the worker.`);
}

/** Build a config from a plain env map. */
export function configFromEnv(env: Record<string, string | undefined>): BackfillConfig {
	return {
		notionToken:    env.NOTION_API_TOKEN     ?? requireEnv("NOTION_API_TOKEN"),
		dataSourceId:   env.REPOS_DATA_SOURCE_ID ?? requireEnv("REPOS_DATA_SOURCE_ID"),
		githubToken:    pickGithubToken(env),
		perPage:        Math.min(100, Math.max(1, Number(env.GITHUB_PER_PAGE ?? "30"))),
		readmeMaxBytes: Number(env.GITHUB_README_MAX_BYTES ?? "102400"),
	};
}

class Pacer {
	private last = 0;
	constructor(private intervalMs: number) {}
	async wait(): Promise<void> {
		const remain = this.intervalMs - (Date.now() - this.last);
		if (remain > 0) await new Promise((r) => setTimeout(r, remain));
		this.last = Date.now();
	}
}

interface Failure { fullName: string; reason: string; }

export async function runBackfill(cfg: BackfillConfig): Promise<void> {
	const notion  = notionClient(cfg.notionToken);
	const spinner = new Spinner();

	spinner.start("Reading existing rows from Notion");
	const existing = await readExistingIds(notion, cfg.dataSourceId);
	spinner.stop(`${existing.size} ${existing.size === 1 ? "row" : "rows"} already in Notion`);

	const pacer  = new Pacer(200); // 5 req/s
	const ghOpts = { token: cfg.githubToken, wait: () => pacer.wait() };

	const failures: Failure[] = [];
	let page = 1, created = 0, updated = 0;

	const labelFor = (p: number) => {
		const synced = created + updated;
		const errs   = failures.length > 0 ? `, ${failures.length} ${failures.length === 1 ? "error" : "errors"}` : "";
		return `Syncing — page ${p} · ${synced} ${synced === 1 ? "repo" : "repos"} processed${errs}`;
	};

	spinner.start(labelFor(page));
	while (true) {
		let pageResult;
		try {
			pageResult = await getStarredPage(page, cfg.perPage, ghOpts);
		} catch (e: any) {
			failures.push({ fullName: `(page ${page})`, reason: e.message });
			break;
		}
		if (pageResult.items.length === 0) break;

		for (const star of pageResult.items) {
			try {
				const full   = await fetchFullRepo(star, ghOpts, {
					affiliations: ["Starred"],
					starredAt:    star.starredAt,
				});
				const result = await upsertRepoRow(notion, full, {
					dataSourceId:   cfg.dataSourceId,
					notionApiToken: cfg.notionToken,
					readmeMaxBytes: cfg.readmeMaxBytes,
				});
				if (result === "created") { created++; existing.set(star.fullName, "new"); }
				else                      { updated++; }
			} catch (e: any) {
				failures.push({ fullName: star.fullName, reason: e.message });
			}
			spinner.update(labelFor(page));
		}

		if (!pageResult.hasNextPage) break;
		page++;
	}

	const summary = `Backfill complete — ${C.bold(`${created} created, ${updated} updated`)}` +
		(failures.length > 0 ? `, ${C.dim(`${failures.length} failed`)}` : "");
	spinner.stop(summary);

	if (failures.length > 0) reportFailures(failures);
}

function reportFailures(failures: ReadonlyArray<Failure>): void {
	console.log();
	console.log(`  ${C.red("⚠")} ${C.bold(`${failures.length} ${failures.length === 1 ? "repo" : "repos"} could not be synced:`)}`);
	console.log();
	for (const f of failures) {
		const short = f.reason.length > 140 ? f.reason.slice(0, 140) + "…" : f.reason;
		console.log(`    ${C.bold(f.fullName)}`);
		console.log(`      ${C.dim(short)}`);
	}
	console.log();
	console.log(C.dim(`  Re-run ${C.bold("npm run backfill")} to retry — most failures are transient Notion 504s on large READMEs.`));
}

// Run when invoked directly (npm run backfill), not when imported by setup.
const isMain = process.argv[1] && (process.argv[1].endsWith("backfill.ts") || process.argv[1].endsWith("backfill.js"));
if (isMain) {
	// `npm run backfill` uses --env-file-if-exists, so process.env already
	// contains .env values. Pull from there + readDotenv as belt-and-suspenders
	// for any keys env-file didn't surface (rare, but safer).
	const env = { ...readDotenv(".env"), ...process.env } as Record<string, string | undefined>;
	runBackfill(configFromEnv(env)).catch((err) => { console.error(err); process.exit(1); });
}
