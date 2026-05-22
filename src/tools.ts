/**
 * Worker tools — RPC endpoints a Notion custom agent can invoke.
 *
 * Two tools today, both acting on the user's GitHub starred list:
 *   - `star_repo`   — add a star to a repo (PUT /user/starred/{owner}/{repo})
 *   - `unstar_repo` — remove a star    (DELETE /user/starred/{owner}/{repo})
 *
 * The agent supplies a single `fullName` string in `owner/repo` format —
 * matches the `ID` property in the GitHub Stars database, so an agent built
 * on top of the DB can pass row values straight through.
 *
 * Auth comes from the same `worker.oauth("githubAuth", ...)` declared in
 * `src/index.ts`. The OAuth scope must include `public_repo` (declared in
 * the worker) for writes to succeed; users who authorized before the scope
 * was widened need to re-run `ntn workers oauth start githubAuth`.
 *
 * Tools docs: https://developers.notion.com/workers/guides/tools
 */

import type { OAuthCapability, PacerHandle, Worker } from "@notionhq/workers";
import { j } from "@notionhq/workers/schema-builder";

import { starRepo, unstarRepo } from "./github.js";

export function registerStarringTools(
	worker: Worker,
	githubAuth: OAuthCapability,
	github: PacerHandle,
): void {
	const ghOpts = async () => ({
		token: await githubAuth.accessToken(),
		wait:  () => github.wait(),
	});

	worker.tool<{ fullName: string }, string>("star_repo", {
		title:       "Star a GitHub repository",
		description:
			"Add a star to a public GitHub repository on behalf of the authenticated user. " +
			"Pass `fullName` as `owner/repo` (e.g., `kepano/defuddle`). " +
			"Returns a short string describing the outcome.",
		schema:      j.object({ fullName: j.string() }),
		execute:     async ({ fullName }) => {
			const parsed = splitFullName(fullName);
			if ("error" in parsed) return parsed.error;
			try {
				await starRepo(parsed.owner, parsed.repo, await ghOpts());
				return `Starred ${fullName}.`;
			} catch (e: any) {
				return `Failed to star ${fullName}: ${e.message}`;
			}
		},
	});

	worker.tool<{ fullName: string }, string>("unstar_repo", {
		title:       "Unstar a GitHub repository",
		description:
			"Remove a star from a GitHub repository on behalf of the authenticated user. " +
			"Useful for bulk-cleaning archived, stale, or unwanted starred repos. " +
			"Pass `fullName` as `owner/repo` (e.g., `kepano/defuddle`). " +
			"Returns a short string describing the outcome.",
		schema:      j.object({ fullName: j.string() }),
		execute:     async ({ fullName }) => {
			const parsed = splitFullName(fullName);
			if ("error" in parsed) return parsed.error;
			try {
				await unstarRepo(parsed.owner, parsed.repo, await ghOpts());
				return `Unstarred ${fullName}.`;
			} catch (e: any) {
				return `Failed to unstar ${fullName}: ${e.message}`;
			}
		},
	});
}

function splitFullName(fullName: string): { owner: string; repo: string } | { error: string } {
	const [owner, repo, ...rest] = String(fullName ?? "").trim().split("/");
	if (!owner || !repo || rest.length > 0) {
		return { error: `Invalid fullName: "${fullName}". Expected exactly "owner/repo".` };
	}
	return { owner, repo };
}
