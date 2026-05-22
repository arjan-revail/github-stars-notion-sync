# Common tasks

## Add a property to the GitHub Stars DB

1. Add it to `SCHEMA` in `src/repos-schema.ts` using the raw Notion REST shape (`{ rich_text: {} }`, `{ select: { options: [] } }`, `{ number: { format: ... } }`, etc.).
2. Insert it at the desired position — `SCHEMA` order is also the default column order in every view.
3. Populate it in `buildRepoProps()` in `src/repo-props.ts` using one of the small typed helpers (`richTextProp`, `selectProp`, `multiSelectProp`, `numberProp`, `dateProp`, `urlProp`, `checkboxProp`).
4. Update `tests/github.test.ts` if the property has a non-obvious shape.
5. For an existing live database: re-run `npm run setup` (with `REPOS_DATABASE_ID` and `REPOS_DATA_SOURCE_ID` cleared from `.env`) to create a fresh DB with the new schema — Notion can't add properties via API in a way that preserves view column order. For a fresh setup, `npm run setup` handles it end-to-end.

## Change the sync schedule

`src/index.ts` → `schedule: "1d"` on `githubStarsDelta`. Valid: `5m`, `15m`, `30m`, `1h`, `1d`, … up to `7d`. Run `ntn workers deploy` after.

## Redo the full backfill

```bash
npm run backfill
```

Idempotent — queries existing rows once, then for each starred repo either updates the existing row or creates a new one. Re-running covers transient failures (Notion 504s).

## Add a new agent tool

1. Add a wrapper in `src/github.ts` (or wherever the underlying capability lives).
2. Register the tool in `src/tools.ts` via `worker.tool<Input, Output>(key, { title, description, schema, execute })`. Use `j.object({...})` from `@notionhq/workers/schema-builder` for the input schema.
3. Pick a unique tool key — it appears in the Notion AI agent UI.
4. Document it in `README.md → Worker tools` with a sample prompt.

## Rotate the OAuth app

1. Delete the old app at https://github.com/settings/applications.
2. Create a new one with callback URL `https://www.notion.so/workers/oauth/callback`.
3. `ntn workers env set GITHUB_CLIENT_ID=new GITHUB_CLIENT_SECRET=new`
4. `ntn workers deploy`
5. `ntn workers oauth start githubAuth` (re-authorize in browser)

## Debug a sync

```bash
ntn workers sync status                                                            # health
ntn workers runs list --plain | head -n1 | cut -f1 | xargs -I{} ntn workers runs logs {}
```

Or click into the most recent row in the `GitHub Stars sync runs` Notion DB — each row's body has a markdown summary with per-repo errors.

## Recover from a stale `workers.json`

If `ntn workers delete` is run out-of-band, `workers.json` will point at a deleted worker and subsequent deploys 404. `scripts/setup.ts` detects this via `workerExists()` and clears the file. Manual workaround: `rm workers.json` and re-run setup.
