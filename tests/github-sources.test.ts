/**
 * Tests for the multi-source list fetchers (owned / org / collaborator).
 *
 * These hit `fetch`, so we stub `globalThis.fetch` with a canned response
 * keyed by URL. No network. Verifies URL shape, pagination via the `Link`
 * header, and the parsed `OwnedRepoMinimal` shape.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { listOwnedRepos, listOrgRepos, listCollaboratorRepos } from "../src/github.js";

const realFetch = globalThis.fetch;

interface CannedPage {
	body: unknown;
	link?: string;
}

function repoObj(owner: string, name: string) {
	return { name, full_name: `${owner}/${name}`, owner: { login: owner } };
}

/** Install a fetch stub that returns canned JSON per URL. Records requested URLs. */
function installFetch(pages: Record<string, CannedPage>): { urls: string[] } {
	const urls: string[] = [];
	(globalThis as any).fetch = async (url: string) => {
		urls.push(url);
		const page = pages[url];
		if (!page) throw new Error(`unexpected URL: ${url}`);
		return {
			ok: true,
			status: 200,
			headers: { get: (h: string) => (h.toLowerCase() === "link" ? page.link ?? null : null) },
			async json() { return page.body; },
			async text() { return JSON.stringify(page.body); },
		} as any;
	};
	return { urls };
}

beforeEach(() => {});
afterEach(() => { (globalThis as any).fetch = realFetch; });

const opts = { token: "t" };

test("listOwnedRepos hits affiliation=owner&visibility=all and parses repos", async () => {
	const url = "https://api.github.com/user/repos?affiliation=owner&visibility=all&per_page=100&page=1";
	const { urls } = installFetch({
		[url]: { body: [repoObj("octocat", "a"), repoObj("octocat", "private-b")] },
	});
	const repos = await listOwnedRepos(opts);
	assert.equal(urls[0], url);
	assert.deepEqual(repos, [
		{ owner: "octocat", repo: "a", fullName: "octocat/a" },
		{ owner: "octocat", repo: "private-b", fullName: "octocat/private-b" },
	]);
});

test("listOrgRepos hits /orgs/{org}/repos?type=all and paginates via Link", async () => {
	const p1 = "https://api.github.com/orgs/acme/repos?type=all&per_page=100&page=1";
	const p2 = "https://api.github.com/orgs/acme/repos?type=all&per_page=100&page=2";
	const { urls } = installFetch({
		[p1]: { body: [repoObj("acme", "one")], link: `<${p2}>; rel="next"` },
		[p2]: { body: [repoObj("acme", "two")] },
	});
	const repos = await listOrgRepos("acme", opts);
	assert.deepEqual(urls, [p1, p2]);
	assert.deepEqual(repos.map((r) => r.fullName), ["acme/one", "acme/two"]);
});

test("listCollaboratorRepos hits affiliation=collaborator", async () => {
	const url = "https://api.github.com/user/repos?affiliation=collaborator&visibility=all&per_page=100&page=1";
	const { urls } = installFetch({ [url]: { body: [repoObj("someorg", "shared")] } });
	const repos = await listCollaboratorRepos(opts);
	assert.equal(urls[0], url);
	assert.deepEqual(repos, [{ owner: "someorg", repo: "shared", fullName: "someorg/shared" }]);
});

test("org name is URL-encoded", async () => {
	const url = "https://api.github.com/orgs/my%20org/repos?type=all&per_page=100&page=1";
	const { urls } = installFetch({ [url]: { body: [] } });
	await listOrgRepos("my org", opts);
	assert.equal(urls[0], url);
});
