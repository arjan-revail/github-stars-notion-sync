/**
 * One-command setup. Creates the GitHub Stars database, deploys the delta
 * worker, walks the OAuth flow, and runs the initial backfill — all from
 * the user's machine.
 *
 *   npm run setup
 *
 * Resumable: re-running picks up from `.env`. `--force` wipes `.env` and
 * starts over. `--no-deploy` skips every `ntn workers ...` call (useful
 * while iterating locally on the schema + view layout). `--no-backfill`
 * stops before the initial walk.
 *
 * Flow: Notion token → DB + views → worker deploy → GitHub OAuth → pull
 * env (includes OAuth token) → run backfill.
 */

import { Client } from "@notionhq/client";
import * as fs from "node:fs";
import * as readline from "node:readline/promises";

import {
	C, step, info, ok, fail, bail, prompt,
	readDotenv, writeDotenv,
	hasNtn, ntnAuthed, runNtn, workerExists,
	notionClient, Spinner,
} from "./lib.js";
import { runBackfill, configFromEnv } from "./backfill.js";
import { SCHEMA, DB_TITLE, DB_ICON, GITHUB_OAUTH_NAME, viewPayloads } from "../src/repos-schema.js";

const GITHUB_OAUTH_ENV_KEY =
	`OAUTH_${Buffer.from(GITHUB_OAUTH_NAME, "utf8").toString("hex").toUpperCase()}_ACCESS_TOKEN`;

/**
 * Notion's OAuth callback URL is static across all workers — the OAuth
 * `state` parameter routes responses to the correct worker. We hardcode it
 * so we can prompt for GitHub OAuth credentials BEFORE deploying the
 * worker, eliminating the otherwise-required first deploy whose only
 * purpose was to ask `ntn workers oauth show-redirect-url` for this URL.
 */
const NOTION_OAUTH_CALLBACK_URL = "https://www.notion.so/workers/oauth/callback";

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

const FORCE         = process.argv.includes("--force");
const SKIP_DEPLOY   = process.argv.includes("--no-deploy");
const SKIP_BACKFILL = process.argv.includes("--no-backfill");

// ---------- Notion ID parsing ---------------------------------------------

function extractNotionId(input: string): string | null {
	const m = input.trim().match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
	if (!m) return null;
	const hex = m[1].replace(/-/g, "").toLowerCase();
	if (hex.length !== 32) return null;
	return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

// ---------- DB + view creation --------------------------------------------

interface DatabaseHandles {
	databaseId:   string;
	dataSourceId: string;
	databaseUrl:  string;
}

async function createDatabase(notion: Client, parent: any): Promise<DatabaseHandles> {
	const db = await notion.request<any>({
		path: "databases", method: "post",
		body: {
			parent,
			title:               [{ type: "text", text: { content: DB_TITLE } }],
			icon:                DB_ICON,
			initial_data_source: { properties: SCHEMA },
		},
	});
	const dataSourceId = db.data_sources?.[0]?.id;
	if (!dataSourceId) bail(`Notion created the database but didn't return a data source ID.`);
	return {
		databaseId:  db.id,
		dataSourceId,
		databaseUrl: db.url ?? `https://www.notion.so/${db.id.replace(/-/g, "")}`,
	};
}

async function createViews(notion: Client, databaseId: string, dataSourceId: string): Promise<void> {
	const ds = await notion.request<any>({ path: `data_sources/${dataSourceId}`, method: "get" });
	const propIds: Record<string, string> = {};
	for (const [name, def] of Object.entries((ds?.properties ?? {}) as Record<string, any>)) {
		if (def?.id) propIds[name] = def.id;
	}

	const ourViewIds = new Set<string>();
	for (const v of viewPayloads(databaseId, dataSourceId, propIds)) {
		try {
			const created = await notion.request<any>({ path: "views", method: "post", body: v });
			if (created?.id) ourViewIds.add(created.id);
			ok(`View "${v.name}"`);
		} catch (e: any) {
			fail(`View "${v.name}" failed: ${e.message}`);
		}
	}

	// Remove the auto-created default view so users land on "All Repos".
	try {
		const listed = await notion.request<any>({ path: `views?database_id=${databaseId}`, method: "get" });
		for (const v of (listed?.results ?? []) as Array<{ id: string; name?: string }>) {
			if (ourViewIds.has(v.id)) continue;
			await notion.request({ path: `views/${v.id}`, method: "delete" });
			ok(`Removed default view`);
		}
	} catch { /* non-fatal */ }
}

// ---------- Env-state builder ---------------------------------------------

/**
 * Single source of truth for the `.env` shape. Merge prior values with
 * fresh ones — anything blank stays blank (writeDotenv filters empties).
 */
function buildEnv(prior: Record<string, string>, fresh: Partial<Record<EnvKey, string>>): Record<string, string> {
	const defaults: Record<EnvKey, string> = {
		NOTION_API_TOKEN:            "",
		REPOS_DATABASE_ID:           "",
		REPOS_DATA_SOURCE_ID:        "",
		GITHUB_CLIENT_ID:            "",
		GITHUB_CLIENT_SECRET:        "",
		GITHUB_PER_PAGE:             "10",
		GITHUB_README_MAX_BYTES:     "102400",
		SYNC_SOURCES_DATA_SOURCE_ID: "",
		WORKER_LOGS_DATA_SOURCE_ID:  "",
		WORKER_REGISTRY_PAGE_ID:     "",
		WORKER_NAME:                 "github-stars-sync",
	};
	const out: Record<string, string> = { ...defaults };
	for (const k of Object.keys(defaults) as EnvKey[]) {
		out[k] = fresh[k] ?? prior[k] ?? defaults[k];
	}
	return out;
}

type EnvKey =
	| "NOTION_API_TOKEN"
	| "REPOS_DATABASE_ID"
	| "REPOS_DATA_SOURCE_ID"
	| "GITHUB_CLIENT_ID"
	| "GITHUB_CLIENT_SECRET"
	| "GITHUB_PER_PAGE"
	| "GITHUB_README_MAX_BYTES"
	| "SYNC_SOURCES_DATA_SOURCE_ID"
	| "WORKER_LOGS_DATA_SOURCE_ID"
	| "WORKER_REGISTRY_PAGE_ID"
	| "WORKER_NAME";

// ---------- Main ----------------------------------------------------------

async function main() {
	console.log(C.bold("\nGitHub Stars → Notion setup"));
	console.log(C.dim("───────────────────────────"));

	if (!hasNtn()) bail(
		`The "ntn" CLI is required and not found in PATH.\n` +
		`Install it with:\n\n    curl -fsSL https://ntn.dev | bash\n\nThen re-run \`npm run setup\`.`,
	);
	if (!ntnAuthed()) runNtn(["login"]);

	if (FORCE && fs.existsSync(".env")) {
		fs.unlinkSync(".env");
		ok(`Removed existing .env (--force)`);
	}

	const prior = readDotenv(".env");
	const rl    = readline.createInterface({ input: process.stdin, output: process.stdout });

	// ---------- Notion access token ----------
	step("Notion access token");
	console.log(C.dim(`  https://notion.so/developers/tokens → New personal access token`));
	console.log(C.dim(`  → tick Notion API + Workers → Create → copy`));
	let notionToken = prior.NOTION_API_TOKEN ?? "";
	if (!notionToken) notionToken = await prompt(rl, "Token");
	if (!notionToken.startsWith("ntn_")) bail(`Token doesn't look right — should start with "ntn_".`);

	const notion = notionClient(notionToken);
	let tokenIsPat = false;
	try {
		const me = await notion.request<any>({ path: "users/me", method: "get" });
		tokenIsPat = me?.bot?.owner?.type === "user";
		ok(`Authenticated`);
	} catch (e: any) {
		bail(`Notion didn't accept that token (${e.message}). Try a fresh one.`);
	}

	// ---------- Database + views ----------
	step("GitHub Stars database");
	let handles: DatabaseHandles = {
		databaseId:   prior.REPOS_DATABASE_ID    ?? "",
		dataSourceId: prior.REPOS_DATA_SOURCE_ID ?? "",
		databaseUrl:  "",
	};

	if (handles.databaseId) {
		try {
			const db = await notion.request<any>({ path: `databases/${handles.databaseId}`, method: "get" });
			handles.dataSourceId = db.data_sources?.[0]?.id ?? handles.dataSourceId;
			handles.databaseUrl  = db.url ?? "";
			ok(`Reusing existing database (from .env)`);
		} catch {
			bail(`.env has REPOS_DATABASE_ID=${handles.databaseId} but Notion can't find it. Run with --force to start over.`);
		}
	} else {
		const parent = await resolveParent(rl, notion, tokenIsPat);
		handles = await createDatabase(notion, parent);
		ok(`Created ${C.bold(DB_TITLE)} (${Object.keys(SCHEMA).length} properties)`);
		writeDotenv(".env", buildEnv(prior, {
			NOTION_API_TOKEN:     notionToken,
			REPOS_DATABASE_ID:    handles.databaseId,
			REPOS_DATA_SOURCE_ID: handles.dataSourceId,
		}));
		await createViews(notion, handles.databaseId, handles.dataSourceId);
	}

	// ---------- GitHub OAuth app (prompted BEFORE deploy) ----------
	step("GitHub OAuth app");
	const { clientId, clientSecret } = await promptGithubOAuth(rl, prior);
	rl.close();

	if (SKIP_DEPLOY) {
		info(`--no-deploy: stopping before \`ntn workers ...\` calls`);
		console.log(`\n  Your database: ${C.bold(handles.databaseUrl)}\n`);
		return;
	}

	// ---------- Deploy (single) ----------
	step("Worker deploy");
	// `workers.json` may exist but point at a worker that's been deleted
	// server-side (e.g., the user ran `ntn workers delete` and re-ran setup).
	// Validate before assuming it's usable.
	if (fs.existsSync("workers.json") && !workerExists()) {
		fs.unlinkSync("workers.json");
		ok(`Cleared stale workers.json (worker no longer exists in Notion)`);
	}
	if (!fs.existsSync("workers.json")) {
		runNtn(["workers", "create", "--name", "github-stars-notion-sync"]);
	}
	writeDotenv(".env", buildEnv(prior, {
		NOTION_API_TOKEN:     notionToken,
		REPOS_DATABASE_ID:    handles.databaseId,
		REPOS_DATA_SOURCE_ID: handles.dataSourceId,
		GITHUB_CLIENT_ID:     clientId,
		GITHUB_CLIENT_SECRET: clientSecret,
	}));
	runNtn(["workers", "deploy"]);
	runNtn(["workers", "env", "push", "--yes"]);
	ok(`Worker deployed with OAuth credentials`);

	step("Authorizing GitHub");
	console.log(C.dim(`  A browser will open — approve "read:user" access, then come back here.`));
	runNtn(["workers", "oauth", "start", "githubAuth"]);

	// `ntn workers oauth start` returns as soon as the browser opens — it
	// doesn't block on the user. Wait for explicit confirmation, then poll
	// `env pull` until Notion has actually stored the token (small propagation
	// lag is normal even after the user finishes the browser flow).
	const oauthRl = readline.createInterface({ input: process.stdin, output: process.stdout });
	await oauthRl.question(`  ${C.bold("Press Enter once you've approved the authorization in your browser…")} `);
	oauthRl.close();

	const spinner = new Spinner();
	spinner.start("Fetching the OAuth access token from Notion");
	let env: Record<string, string> = {};
	const MAX_ATTEMPTS = 6;
	for (let i = 0; i < MAX_ATTEMPTS; i++) {
		runNtn(["workers", "env", "pull", "--yes"], { quiet: true });
		env = readDotenv(".env");
		if (env[GITHUB_OAUTH_ENV_KEY]) break;
		if (i < MAX_ATTEMPTS - 1) await sleep(2_000);
	}
	if (!env[GITHUB_OAUTH_ENV_KEY]) {
		spinner.stop();
		bail(`OAuth token didn't propagate after ${MAX_ATTEMPTS} attempts. Wait a moment, then run \`npm run backfill\` manually.`);
	}
	spinner.stop("GitHub authorized · OAuth token captured");

	// ---------- Initial backfill ----------
	if (SKIP_BACKFILL) {
		console.log();
		console.log(C.dim(`  --no-backfill: skipping. Run ${C.bold("npm run backfill")} when ready.`));
		return;
	}
	step("Initial backfill");
	await runBackfill(configFromEnv(env));

	console.log(`\n${C.bold(C.green("Setup complete."))}`);
	console.log();
	console.log(C.dim(`  Your database:    ${C.bold(handles.databaseUrl)}`));
	console.log(C.dim(`  Re-run backfill:  ${C.bold("npm run backfill")}`));
	console.log(C.dim(`  Monitor worker:   ${C.bold("ntn workers runs list")}`));
	console.log();
}

async function resolveParent(rl: readline.Interface, notion: Client, tokenIsPat: boolean): Promise<any> {
	if (tokenIsPat) return { type: "workspace", workspace: true };

	console.log(C.dim(`  Your integration can't create databases at the workspace root.`));
	console.log(C.dim(`  Open any page, click ⋯ → Connections → Add your integration,`));
	console.log(C.dim(`  then paste the page URL here.`));
	while (true) {
		const raw    = await prompt(rl, "Parent page URL");
		const parsed = extractNotionId(raw);
		if (!parsed) { fail("Couldn't find a Notion ID in that. Try again."); continue; }
		try {
			await notion.request({ path: `pages/${parsed}`, method: "get" });
			return { type: "page_id", page_id: parsed };
		} catch (e: any) {
			fail(`Can't read that page (${e.message}). Did you add the integration via Connections?`);
		}
	}
}

async function promptGithubOAuth(rl: readline.Interface, prior: Record<string, string>): Promise<{ clientId: string; clientSecret: string }> {
	let clientId     = prior.GITHUB_CLIENT_ID     ?? "";
	let clientSecret = prior.GITHUB_CLIENT_SECRET ?? "";
	if (clientId && clientSecret) {
		ok(`Reusing GitHub OAuth credentials from .env`);
		return { clientId, clientSecret };
	}

	console.log();
	console.log(C.dim(`  1. Open ${C.bold("https://github.com/settings/applications/new")}`));
	console.log(C.dim(`  2. Application name:  gh-stars-notion-sync`));
	console.log(C.dim(`  3. Homepage URL:      https://github.com`));
	console.log(C.dim(`  4. Authorization callback URL:`));
	console.log(C.dim(`        ${C.bold(NOTION_OAUTH_CALLBACK_URL)}`));
	console.log(C.dim(`  5. Register → generate client secret → paste both here.`));
	console.log();
	while (!clientId)     clientId     = await prompt(rl, "GitHub OAuth Client ID");
	while (!clientSecret) clientSecret = await prompt(rl, "GitHub OAuth Client Secret");
	ok(`Got credentials`);
	return { clientId, clientSecret };
}

main().catch((err) => { console.error(err); process.exit(1); });
