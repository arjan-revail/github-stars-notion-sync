import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { buildRepoProps, buildRepoIcon } from "../src/repo-props.js";
import { sanitizeOptionName } from "../src/repos-schema.js";
import type { FullRepoRecord, RepoDetail } from "../src/github.js";

const fixturePath = path.join("tests", "fixtures", "repo-detail.json");
const raw = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

const detail: RepoDetail = {
	id:              raw.id,
	nodeId:          raw.node_id,
	owner:           raw.owner.login,
	repo:            raw.name,
	fullName:        raw.full_name,
	description:     raw.description,
	homepage:        raw.homepage,
	htmlUrl:         raw.html_url,
	ownerUrl:        raw.owner.html_url,
	ownerType:       raw.owner.type,
	primaryLanguage: raw.language,
	topics:          raw.topics,
	license:         raw.license.spdx_id,
	defaultBranch:   raw.default_branch,
	archived:        raw.archived,
	stars:           raw.stargazers_count,
	forks:           raw.forks_count,
	watchers:        raw.watchers_count,
};

const sampleRecord: FullRepoRecord = {
	owner:        "octocat",
	repo:         "example-repo",
	fullName:     "octocat/example-repo",
	affiliations: ["Starred"],
	starredAt:    "2026-04-15T08:00:00Z",
	detail,
	languages:    ["TypeScript", "JavaScript", "CSS"],
	readme:       "# Example\n\nA toy repo.",
};

test("buildRepoProps emits raw Notion API shape", () => {
	const props = buildRepoProps(sampleRecord) as any;
	// Title with link annotation
	assert.equal(props.Repo.title[0].text.content, "octocat/example-repo");
	assert.equal(props.Repo.title[0].text.link.url, "https://github.com/octocat/example-repo");
	// ID rich_text
	assert.equal(props.ID.rich_text[0].text.content, "octocat/example-repo");
	// URL
	assert.equal(props.URL.url, "https://github.com/octocat/example-repo");
});

test("Owner / Primary Language / License are select with a name", () => {
	const props = buildRepoProps(sampleRecord) as any;
	assert.deepEqual(props.Owner,             { select: { name: "octocat" } });
	assert.deepEqual(props["Owner Type"],     { select: { name: "User" } });
	assert.deepEqual(props["Primary Language"], { select: { name: "TypeScript" } });
	assert.deepEqual(props.License,           { select: { name: "MIT" } });
});

test("Languages / Topics are multi_select arrays", () => {
	const props = buildRepoProps(sampleRecord) as any;
	assert.deepEqual(props.Languages.multi_select, [
		{ name: "TypeScript" }, { name: "JavaScript" }, { name: "CSS" },
	]);
	assert.deepEqual(props.Topics.multi_select, [
		{ name: "cli" }, { name: "notion" }, { name: "github-api" },
	]);
});

test("Affiliation is a multi_select carrying every source tag", () => {
	const props = buildRepoProps(sampleRecord) as any;
	assert.deepEqual(props.Affiliation.multi_select, [{ name: "Starred" }]);

	const multi = buildRepoProps({ ...sampleRecord, affiliations: ["Owner", "Org"] }) as any;
	assert.deepEqual(multi.Affiliation.multi_select, [{ name: "Owner" }, { name: "Org" }]);
});

test("Starred At is null when the repo wasn't starred", () => {
	const props = buildRepoProps({ ...sampleRecord, starredAt: null }) as any;
	assert.deepEqual(props["Starred At"], { date: null });
});

test("Numbers / dates / checkbox use correct shapes", () => {
	const props = buildRepoProps(sampleRecord) as any;
	assert.equal(props.Stars.number, 1234);
	assert.equal(props.Archived.checkbox, false);
	assert.equal(props["Starred At"].date.start, "2026-04-15");
});

test("nullable fields use null payloads (not omitted)", () => {
	const stripped: FullRepoRecord = {
		...sampleRecord,
		detail: { ...detail, description: null, homepage: null, license: null, primaryLanguage: null },
	};
	const props = buildRepoProps(stripped) as any;
	assert.deepEqual(props.Description.rich_text, []);
	assert.equal(props.Homepage.url, null);
	assert.deepEqual(props.License, { select: null });
	assert.deepEqual(props["Primary Language"], { select: null });
});

test("dropped properties are not written", () => {
	const props = buildRepoProps(sampleRecord) as any;
	for (const key of ["Open Issues", "Subscribers", "Latest Tag", "Last Release", "Last Pushed"]) {
		assert.ok(!(key in props), `${key} should not be written (property was dropped)`);
	}
});

test("buildRepoIcon points at the owner avatar", () => {
	const icon = buildRepoIcon("octocat");
	assert.deepEqual(icon, {
		type: "external",
		external: { url: "https://github.com/octocat.png?size=200" },
	});
});

test("sanitizeOptionName replaces commas and trims to 100 chars", () => {
	assert.equal(sanitizeOptionName("a, b, c"), "a; b; c");
	const long = "x".repeat(150);
	assert.equal(sanitizeOptionName(long).length, 100);
});
