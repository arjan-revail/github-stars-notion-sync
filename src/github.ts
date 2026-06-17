/**
 * Minimal GitHub REST client used by both the worker and standalone scripts.
 *
 * Endpoints:
 *   GET /user/starred       — paginated stars list with starred_at (vnd.star+json)
 *   GET /repos/{o}/{r}      — repo metadata
 *   GET /repos/{o}/{r}/languages
 *   GET /repos/{o}/{r}/readme (raw markdown)
 *   GET /repos/{o}/{r}/releases/latest
 *
 * Auth via Bearer token — supplied by Workers OAuth (`githubAuth.accessToken()`)
 * in the worker, or by a PAT in `GITHUB_TOKEN` for local scripts.
 *
 * Retry + pacer pattern matches x-notion-sync's `src/x/client.ts`:
 *   - 3 attempts total, backoffs [1s, 2s]
 *   - Retry on {408, 429, 500, 502, 503, 504}
 *   - Honor Retry-After + X-RateLimit-Reset on 429/403-with-rate-limit
 *   - 15s per-request timeout via AbortSignal
 */

const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [1000, 2000];
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export interface GitHubClientOptions {
	token: string;
	wait?: () => Promise<void>;
	log?: (event: string, data: Record<string, unknown>) => void;
}

export interface RateLimitSnapshot {
	remaining: number | null;
	reset: number | null;
}

interface RequestOptions {
	method?: "GET" | "PUT" | "POST" | "DELETE" | "PATCH";
	accept?: string;
}

export interface GitHubError {
	status: number;
	message: string;
}

async function githubRequest(
	path: string,
	opts: GitHubClientOptions,
	req: RequestOptions = {},
): Promise<{ res: Response; rateLimit: RateLimitSnapshot }> {
	const url = path.startsWith("http") ? path : `${GITHUB_API}${path}`;
	const headers: Record<string, string> = {
		Authorization:        `Bearer ${opts.token}`,
		Accept:               req.accept ?? "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent":         "github-stars-notion-sync",
	};

	let lastErr: Error | null = null;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		await opts.wait?.();
		let res: Response;
		try {
			res = await fetch(url, {
				method: req.method ?? "GET",
				headers,
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (e: any) {
			lastErr = e;
			if (attempt < MAX_ATTEMPTS) {
				opts.log?.("github.network_retry", { attempt, url, message: e.message });
				await sleep(BACKOFF_MS[attempt - 1]);
				continue;
			}
			throw new Error(`GitHub ${path} failed (network, ${attempt} attempts): ${e.message}`);
		}

		const rateLimit: RateLimitSnapshot = {
			remaining: parseIntOrNull(res.headers.get("x-ratelimit-remaining")),
			reset:     parseIntOrNull(res.headers.get("x-ratelimit-reset")),
		};

		if (res.ok) return { res, rateLimit };

		const retryable = RETRY_STATUSES.has(res.status);
		opts.log?.("github.error", { url, status: res.status, retryable, attempt, rateLimit });

		if (!retryable || attempt >= MAX_ATTEMPTS) {
			const body = await res.text();
			const e = new Error(`GitHub ${path} → ${res.status}: ${body.slice(0, 200)}`) as Error & GitHubError;
			(e as any).status = res.status;
			throw e;
		}

		const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
		const rateReset = rateLimit.reset != null ? Math.max(0, rateLimit.reset * 1000 - Date.now()) : null;
		const waitMs = retryAfter ?? rateReset ?? BACKOFF_MS[attempt - 1];
		opts.log?.("github.retry", { attempt, waitMs, status: res.status });
		await sleep(Math.min(waitMs, 60_000)); // cap at 60s — anything longer means caller should give up
	}

	throw lastErr ?? new Error(`GitHub ${path} failed (exhausted retries)`);
}

// ---------- Stars list ----------------------------------------------------

export interface StarredRepoMinimal {
	starredAt: string; // ISO
	owner: string;
	repo: string;
	fullName: string;  // "owner/repo"
}

export interface StarredPage {
	items: StarredRepoMinimal[];
	hasNextPage: boolean;
	rateLimit: RateLimitSnapshot;
}

export async function getStarredPage(
	page: number,
	perPage: number,
	opts: GitHubClientOptions,
): Promise<StarredPage> {
	const path = `/user/starred?per_page=${perPage}&page=${page}&sort=created&direction=desc`;
	const { res, rateLimit } = await githubRequest(path, opts, {
		accept: "application/vnd.github.star+json",
	});
	const items = (await res.json()) as Array<{
		starred_at: string;
		repo: { name: string; owner: { login: string }; full_name: string };
	}>;
	const link = res.headers.get("link") ?? "";
	const hasNextPage = /rel="next"/.test(link);
	return {
		items: items.map((s) => ({
			starredAt: s.starred_at,
			owner:     s.repo.owner.login,
			repo:      s.repo.name,
			fullName:  s.repo.full_name,
		})),
		hasNextPage,
		rateLimit,
	};
}

// ---------- Owned / org / collaborator lists ------------------------------
//
// These three endpoints return full repo objects (not the star+json wrapper),
// so a single page gives us most of what `getRepo` would. We still re-fetch
// the full detail per repo in `fetchFullRepo` for languages + README, but the
// list itself is enough to enumerate which repos exist for a source.
//
// All paginate via the `Link` header, same as the stars list, and run through
// the shared retry + pacer + timeout machinery in `githubRequest`.

export interface OwnedRepoMinimal {
	owner: string;
	repo: string;
	fullName: string;
}

interface RepoListPage {
	items: OwnedRepoMinimal[];
	hasNextPage: boolean;
}

async function getRepoListPage(path: string, opts: GitHubClientOptions): Promise<RepoListPage> {
	const { res } = await githubRequest(path, opts);
	const items = (await res.json()) as Array<{
		name: string;
		full_name: string;
		owner: { login: string };
	}>;
	const link = res.headers.get("link") ?? "";
	return {
		items: items.map((r) => ({
			owner:    r.owner.login,
			repo:     r.name,
			fullName: r.full_name,
		})),
		hasNextPage: /rel="next"/.test(link),
	};
}

/** Walk every page of a `Link`-paginated repo list endpoint. */
async function listAllRepos(
	pathFor: (page: number) => string,
	perPage: number,
	opts: GitHubClientOptions,
): Promise<OwnedRepoMinimal[]> {
	const out: OwnedRepoMinimal[] = [];
	let page = 1;
	while (true) {
		const result = await getRepoListPage(pathFor(page), opts);
		out.push(...result.items);
		if (!result.hasNextPage || result.items.length === 0) break;
		page++;
	}
	return out;
}

/**
 * Repos the authenticated user owns. `affiliation=owner` + `visibility=all`
 * includes private repos when the OAuth scope is `repo` (the `public_repo`
 * scope only surfaces public ones).
 */
export async function listOwnedRepos(
	opts: GitHubClientOptions,
	perPage = 100,
): Promise<OwnedRepoMinimal[]> {
	return listAllRepos(
		(page) => `/user/repos?affiliation=owner&visibility=all&per_page=${perPage}&page=${page}`,
		perPage,
		opts,
	);
}

/** Repos the authenticated user is a collaborator on (but doesn't own). */
export async function listCollaboratorRepos(
	opts: GitHubClientOptions,
	perPage = 100,
): Promise<OwnedRepoMinimal[]> {
	return listAllRepos(
		(page) => `/user/repos?affiliation=collaborator&visibility=all&per_page=${perPage}&page=${page}`,
		perPage,
		opts,
	);
}

/**
 * Repos belonging to an organization. `type=all` includes private org repos
 * when the OAuth scope (`repo`) and org membership allow it.
 */
export async function listOrgRepos(
	org: string,
	opts: GitHubClientOptions,
	perPage = 100,
): Promise<OwnedRepoMinimal[]> {
	return listAllRepos(
		(page) => `/orgs/${encodeURIComponent(org)}/repos?type=all&per_page=${perPage}&page=${page}`,
		perPage,
		opts,
	);
}

// ---------- Repo detail ---------------------------------------------------

export interface RepoDetail {
	id: number;
	nodeId: string;
	owner: string;
	repo: string;
	fullName: string;
	description: string | null;
	homepage: string | null;
	htmlUrl: string;
	ownerUrl: string;
	ownerType: "User" | "Organization";
	primaryLanguage: string | null;
	topics: string[];
	license: string | null;
	defaultBranch: string;
	archived: boolean;
	stars: number;
	forks: number;
	watchers: number;
}

export async function getRepo(
	owner: string,
	repo: string,
	opts: GitHubClientOptions,
): Promise<RepoDetail> {
	const { res } = await githubRequest(`/repos/${owner}/${repo}`, opts);
	const r = (await res.json()) as any;
	return {
		id:              r.id,
		nodeId:          r.node_id,
		owner:           r.owner.login,
		repo:            r.name,
		fullName:        r.full_name,
		description:     r.description ?? null,
		homepage:        r.homepage || null,
		htmlUrl:         r.html_url,
		ownerUrl:        r.owner.html_url,
		ownerType:       r.owner.type === "Organization" ? "Organization" : "User",
		primaryLanguage: r.language ?? null,
		topics:          Array.isArray(r.topics) ? r.topics : [],
		license:         r.license?.spdx_id ?? r.license?.name ?? null,
		defaultBranch:   r.default_branch ?? "main",
		archived:        !!r.archived,
		stars:           r.stargazers_count ?? 0,
		forks:           r.forks_count ?? 0,
		watchers:        r.watchers_count ?? 0,
	};
}

// ---------- Languages -----------------------------------------------------

export async function getLanguages(
	owner: string,
	repo: string,
	opts: GitHubClientOptions,
): Promise<string[]> {
	const { res } = await githubRequest(`/repos/${owner}/${repo}/languages`, opts);
	const r = (await res.json()) as Record<string, number>;
	return Object.entries(r)
		.sort((a, b) => b[1] - a[1]) // by byte count desc
		.map(([name]) => name);
}

// ---------- Star / unstar (write operations) ------------------------------

/**
 * Star a repository on behalf of the authenticated user.
 * Requires OAuth scope `public_repo` (public repos) or `repo` (private too).
 * GitHub returns 204 No Content on success.
 */
export async function starRepo(owner: string, repo: string, opts: GitHubClientOptions): Promise<void> {
	await githubRequest(`/user/starred/${owner}/${repo}`, opts, { method: "PUT" });
}

/** Remove a star from a repository. Same scope requirements as `starRepo`. */
export async function unstarRepo(owner: string, repo: string, opts: GitHubClientOptions): Promise<void> {
	await githubRequest(`/user/starred/${owner}/${repo}`, opts, { method: "DELETE" });
}

// ---------- README --------------------------------------------------------

export async function getReadme(
	owner: string,
	repo: string,
	opts: GitHubClientOptions,
): Promise<string | null> {
	try {
		const { res } = await githubRequest(`/repos/${owner}/${repo}/readme`, opts, {
			accept: "application/vnd.github.raw",
		});
		return await res.text();
	} catch (e: any) {
		if (e.status === 404) return null;
		throw e;
	}
}

// ---------- Helpers -------------------------------------------------------

function parseRetryAfter(raw: string | null): number | null {
	if (raw == null) return null;
	const asSeconds = Number.parseInt(raw, 10);
	if (Number.isFinite(asSeconds)) return asSeconds * 1000;
	const asDate = Date.parse(raw);
	if (Number.isFinite(asDate)) return Math.max(0, asDate - Date.now());
	return null;
}

function parseIntOrNull(raw: string | null): number | null {
	if (raw == null) return null;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) ? n : null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Affiliations --------------------------------------------------

/** Where a repo entered the sync from. A repo can carry several. */
export type Affiliation = "Starred" | "Owner" | "Org" | "Collaborator";

// ---------- Convenience: full record assembly ----------------------------

export interface FullRepoRecord {
	/** owner/repo coordinates — present for every source. */
	owner: string;
	repo: string;
	fullName: string;
	/** Sources this repo came from in the current run. */
	affiliations: Affiliation[];
	/** ISO date the user starred it — only set for the Starred source. */
	starredAt: string | null;
	detail: RepoDetail;
	languages: string[];
	readme: string | null;
}

/** Minimal coordinates shared by every source's list shape. */
export interface RepoRef {
	owner: string;
	repo: string;
	fullName: string;
}

/**
 * Fetches everything we need to render one repo into Notion. Three API
 * calls per repo (detail, languages, readme). Returns null/empty where a
 * sub-fetch failed but the core detail succeeded — better to land an
 * incomplete row than skip the repo entirely.
 *
 * `affiliations` records which source(s) surfaced this repo; `starredAt`
 * carries the star timestamp when the Starred source produced it.
 */
export async function fetchFullRepo(
	ref: RepoRef,
	opts: GitHubClientOptions,
	meta: { affiliations: Affiliation[]; starredAt?: string | null } = { affiliations: ["Starred"] },
): Promise<FullRepoRecord> {
	const detail = await getRepo(ref.owner, ref.repo, opts);
	const [languages, readme] = await Promise.all([
		getLanguages(ref.owner, ref.repo, opts).catch(() => [] as string[]),
		getReadme(ref.owner, ref.repo, opts).catch(() => null),
	]);
	return {
		owner:        ref.owner,
		repo:         ref.repo,
		fullName:     ref.fullName,
		affiliations: meta.affiliations,
		starredAt:    meta.starredAt ?? null,
		detail,
		languages,
		readme,
	};
}
