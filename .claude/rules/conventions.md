# Conventions

## TypeScript

- `strict` is on. `npm run check` must pass.
- **Tabs** for indentation (matches `ntn` CLI scaffolds).
- Avoid `as any`. Bounded exceptions:
  - `buildRepoProps` returns `Record<string, unknown>` — Notion's REST property shapes aren't tightly typeable as a union.
  - Notion API responses parsed as `any` in scripts where we only read a couple of fields.

## File layout

| Concern | File |
|---|---|
| Notion REST DB shape (properties, views, options) | `src/repos-schema.ts` |
| Raw Notion property payload builders | `src/repo-props.ts` |
| Upsert + post-create dedup | `src/upsert.ts` |
| Paginated row iterator (used by upsert + dedup script) | `src/query.ts` |
| GitHub REST client (read + star/unstar) | `src/github.ts` |
| Markdown URL rewrite + truncate | `src/markdown.ts` |
| Daily delta worker | `src/index.ts` |
| Notion AI agent tools | `src/tools.ts` |
| Setup wizard | `scripts/setup.ts` |
| Full backfill | `scripts/backfill.ts` |
| One-shot dedup | `scripts/dedup.ts` |
| Shared CLI helpers (colors, env, spinner, ntn shell-outs) | `scripts/lib.ts` |
| Shared constants (`NOTION_VERSION`, `GITHUB_OAUTH_NAME`) | `src/repos-schema.ts` |

## Notion REST API

Pin **`Notion-Version: 2026-03-11`** everywhere. Exported as `NOTION_VERSION` from `src/repos-schema.ts`. Don't hardcode the version string in more than one place.

Select / multi-select auto-grow: Notion's direct REST API creates new option names on write. Schema declares `{ select: { options: [] } }` and we never have to PATCH the options list. (This is why we use the direct API instead of the framework's managed schema, which is closed-vocab.)

## GitHub REST API

`src/github.ts` is the single client. It handles:

- Retry (3 attempts, `[1s, 2s]` backoff, honors `Retry-After`, retries on `{408, 429, 5xx}`)
- Pacer hook (`opts.wait?: () => Promise<void>`)
- 15s per-request timeout

Use the exported helpers (`getStarredPage`, `fetchFullRepo`, `starRepo`, `unstarRepo`). Don't `fetch` GitHub directly elsewhere.

## Error handling

- **Scripts**: `bail()` from `scripts/lib.ts` (process.exit) on fatal errors, with a one-line fix hint.
- **Backfill**: per-repo failures are captured into a `Failure[]` array and reported as a transparent summary at the end. No silent counts.
- **Worker**: per-repo failures land in `console.error` (visible via `ntn workers runs logs <id>`) and in the audit row's body markdown. The sync continues.

## Useful Notion docs

- [Workers overview](https://developers.notion.com/workers/get-started/overview)
- [Workers tools](https://developers.notion.com/workers/guides/tools)
- [Workers OAuth](https://developers.notion.com/workers/guides/oauth)
- [Markdown content API](https://developers.notion.com/guides/data-apis/working-with-markdown-content)
- [Views API](https://developers.notion.com/guides/data-apis/working-with-views)
- [`ntn` CLI](https://developers.notion.com/cli/get-started/overview)
