/**
 * README markdown URL rewriter.
 *
 * GitHub READMEs use repo-relative paths for images and links. Notion can't
 * resolve those — it sees the page in its own workspace and has no concept
 * of "the repo this came from." We rewrite relative paths to absolute URLs
 * before sending the markdown to Notion's POST /v1/pages markdown endpoint.
 *
 * Rules:
 *   ![alt](path)            → absolute `raw.githubusercontent.com` URL
 *   [text](path)            → absolute `github.com/.../blob/...` URL
 *   absolute URLs (http*)   → unchanged
 *   anchor links (#section) → unchanged
 *   reference defs [r]: url → rewritten
 *
 * HTML tags inside the markdown (common in READMEs for shields/badges) are
 * left alone — they're usually already absolute.
 */

export interface RewriteOptions {
	owner: string;
	repo: string;
	branch: string;
}

const RAW_BASE = (o: string, r: string, b: string) =>
	`https://raw.githubusercontent.com/${o}/${r}/${b}/`;
const BLOB_BASE = (o: string, r: string, b: string) =>
	`https://github.com/${o}/${r}/blob/${b}/`;

function isAbsolute(url: string): boolean {
	return /^([a-z][a-z0-9+.-]*:|\/\/|#|mailto:)/i.test(url);
}

function normalize(path: string): string {
	// Strip a leading `./` and any leading `/` so it becomes a clean repo-rooted path.
	return path.replace(/^\.\//, "").replace(/^\/+/, "");
}

export function rewriteRelativeUrls(markdown: string, opts: RewriteOptions): string {
	const raw = RAW_BASE(opts.owner, opts.repo, opts.branch);
	const blob = BLOB_BASE(opts.owner, opts.repo, opts.branch);

	let out = markdown;

	// Pass 1 — nested linked images `[![alt](imgUrl)](linkUrl)`.
	// Notion's markdown→blocks parser doesn't render these cleanly (shields.io
	// badge-walls at the top of READMEs come through as broken text). Flatten
	// to a plain link `[alt](linkUrl)` — drops the badge image but preserves
	// click-through, which is the part anyone actually uses in Notion.
	out = out.replace(
		/\[!\[([^\]]*)\]\([^)]*\)\]\(([^)\s]+)(\s+"[^"]*")?\)/g,
		(_m, alt: string, linkUrl: string, linkTitle: string = "") => {
			const text = alt.trim() || "link";
			const finalUrl = isAbsolute(linkUrl) ? linkUrl : `${blob}${normalize(linkUrl)}`;
			return `[${text}](${finalUrl}${linkTitle})`;
		},
	);

	// Pass 2 — standalone images `![alt](url)`.
	out = out.replace(/(!\[[^\]]*\])\(([^)\s]+)(\s+"[^"]*")?\)/g, (_m, alt, url, title = "") => {
		if (isAbsolute(url)) return `${alt}(${url}${title})`;
		return `${alt}(${raw}${normalize(url)}${title})`;
	});

	// Pass 3 — regular links `[text](url)` — skip when preceded by `!`
	// (image, already handled).
	out = out.replace(/(?<!\!)(\[[^\]]+\])\(([^)\s]+)(\s+"[^"]*")?\)/g, (_m, text, url, title = "") => {
		if (isAbsolute(url)) return `${text}(${url}${title})`;
		return `${text}(${blob}${normalize(url)}${title})`;
	});

	// Pass 4 — reference-style definitions `[label]: url` at line start.
	out = out.replace(/^(\s*\[[^\]]+\]:\s*)(\S+)/gm, (_m, prefix, url) => {
		if (isAbsolute(url)) return `${prefix}${url}`;
		// Heuristic: treat as link by default — if it's an image-only ref, falling
		// through to a blob URL still renders in Notion (just routes through GH).
		return `${prefix}${blob}${normalize(url)}`;
	});

	return out;
}

/**
 * Truncate raw markdown bytes (UTF-8) to at most `maxBytes`, appending a
 * footer that links back to the canonical README. Used so Notion's ~20k-block
 * ceiling and our own sanity cap don't blow up on pathological READMEs.
 */
export function truncateMarkdown(
	markdown: string,
	maxBytes: number,
	opts: RewriteOptions,
): { markdown: string; truncated: boolean } {
	const enc = new TextEncoder();
	const buf = enc.encode(markdown);
	if (buf.byteLength <= maxBytes) return { markdown, truncated: false };

	// Cut at a UTF-8 boundary just under the limit, then trim back to a newline
	// so we don't slice a code block or list item in half.
	let cut = maxBytes;
	while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
	const head = new TextDecoder().decode(buf.subarray(0, cut));
	const lastNl = head.lastIndexOf("\n");
	const trimmed = lastNl > 0 ? head.slice(0, lastNl) : head;

	const footer = `\n\n---\n\n_README truncated — [view full README on GitHub](https://github.com/${opts.owner}/${opts.repo}#readme)._\n`;
	return { markdown: trimmed + footer, truncated: true };
}
