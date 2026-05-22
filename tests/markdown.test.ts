import { test } from "node:test";
import assert from "node:assert/strict";

import { rewriteRelativeUrls, truncateMarkdown } from "../src/markdown.js";

const opts = { owner: "octocat", repo: "example", branch: "main" };

test("rewrites relative image src to raw.githubusercontent.com", () => {
	const md = "![logo](docs/logo.png)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "![logo](https://raw.githubusercontent.com/octocat/example/main/docs/logo.png)");
});

test("rewrites relative links to github.com blob URLs", () => {
	const md = "See [contributing](CONTRIBUTING.md) for details.";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "See [contributing](https://github.com/octocat/example/blob/main/CONTRIBUTING.md) for details.");
});

test("strips leading ./ from relative paths", () => {
	const md = "![hero](./hero.png)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "![hero](https://raw.githubusercontent.com/octocat/example/main/hero.png)");
});

test("strips leading / from root-relative paths", () => {
	const md = "![hero](/assets/hero.png)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "![hero](https://raw.githubusercontent.com/octocat/example/main/assets/hero.png)");
});

test("leaves absolute http(s) URLs unchanged", () => {
	const md = "![badge](https://img.shields.io/badge/test-passing-green)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, md);
});

test("leaves anchor links unchanged", () => {
	const md = "Jump to [Install](#install).";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, md);
});

test("rewrites reference-style link definitions", () => {
	const md = "[home][h]\n\n[h]: docs/index.md";
	const out = rewriteRelativeUrls(md, opts);
	assert.match(out, /\[h\]: https:\/\/github\.com\/octocat\/example\/blob\/main\/docs\/index\.md/);
});

test("preserves image title attributes", () => {
	const md = '![alt](docs/x.png "Title text")';
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, '![alt](https://raw.githubusercontent.com/octocat/example/main/docs/x.png "Title text")');
});

test("truncates markdown over byte cap with footer", () => {
	const big = "x".repeat(2048);
	const { markdown, truncated } = truncateMarkdown(big, 1024, opts);
	assert.equal(truncated, true);
	assert.ok(markdown.includes("README truncated"));
	assert.ok(markdown.length < big.length);
});

test("leaves small markdown unchanged", () => {
	const small = "# Hello\n\nWorld";
	const { markdown, truncated } = truncateMarkdown(small, 1024, opts);
	assert.equal(truncated, false);
	assert.equal(markdown, small);
});

test("flattens nested linked-image (shields.io badge) to a plain link", () => {
	const md = "[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://opensource.org/licenses/MIT)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "[License: MIT](https://opensource.org/licenses/MIT)");
});

test("flattens nested linked-image with relative link URL", () => {
	const md = "[![Validate PRs](https://img.shields.io/badge/ci-passing-green.svg)](actions/workflows/ci.yml)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "[Validate PRs](https://github.com/octocat/example/blob/main/actions/workflows/ci.yml)");
});

test("flattens nested linked-image with empty alt text uses 'link' fallback", () => {
	const md = "[![](https://example.com/img.png)](https://example.com)";
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "[link](https://example.com)");
});

test("badge wall (multiple consecutive linked images) all flatten", () => {
	const md = [
		"[![A](https://a.com/a.svg)](https://a.com)",
		"[![B](https://b.com/b.svg)](https://b.com)",
	].join("\n");
	const out = rewriteRelativeUrls(md, opts);
	assert.equal(out, "[A](https://a.com)\n[B](https://b.com)");
});
