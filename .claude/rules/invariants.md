# Invariants

Things that *will* break if you change them.

## Setup owns the data DB; the worker writes to it

`scripts/setup.ts` creates the `GitHub Stars` database via `POST /v1/databases` using the schema in `src/repos-schema.ts`. The deployed worker (`src/index.ts`) writes rows via the same direct REST API path (`src/upsert.ts → createPageWithMarkdown`), authenticated by `NOTION_API_TOKEN` from worker env.

The worker DOES declare a managed `syncRuns` audit DB — but only because `worker.sync` requires `database: DatabaseHandle`. That DB stores one rich audit row per invocation. The actual sync data lives in the user-owned `GitHub Stars` DB and never flows through the framework's `changes[]` array.

## Primary key is `ID` (string `owner/repo`)

Stored as `rich_text`. `upsertRepoRow` queries by this property to dedup before deciding create-vs-update; `archiveDuplicates` runs after every create to clean up Notion-edge-504 race duplicates.

## Auto-grow selects via direct API

`Owner`, `Primary Language`, `License` are single-select with `{ options: [] }`. `Languages`, `Topics` are multi-select with `{ options: [] }`. `Owner Type` is select with a predeclared closed list. The open ones grow organically because Notion's direct REST API creates new options on write.

The framework's managed-sync schema *doesn't* auto-grow — it silently drops unknown values. That's the headline reason we don't route data writes through `changes[]`.

## OAuth scope: `read:user repo`

`read:user` covers reading the user's starred list. `repo` is required to **sync and star PRIVATE and ORGANIZATION repositories** (the Owner/Org/Collaborator sources with `visibility=all` / `type=all`, plus `PUT/DELETE /user/starred/{owner}/{repo}` on private repos). This is a deliberate widening from the old `public_repo` scope — be explicit with users that `repo` grants full repo read/write.

Users authorized before this scope was widened must re-run `ntn workers oauth start githubAuth`. If you only ever sync public starred repos, `read:user public_repo` is technically sufficient — but the worker declares `repo` so the multi-source paths work out of the box.

## Affiliation merge-on-update

A repo can come from multiple sources (Starred, Owner, Org, Collaborator). The `Affiliation` multi-select records all of them. Because the primary key is `owner/repo`, a later sync of one source must NOT clobber tags set by another — `upsertRepoRow` UNIONs incoming affiliations with the existing row's (`mergeAffiliations`). Within a single run, sources are deduped/merged before writing so each repo is one upsert carrying all its affiliations.

## Config-driven sources + safe default

`src/sync-config.ts` reads the `Sync Sources` config DB (`SYNC_SOURCES_DATA_SOURCE_ID`) at the start of each run. If that env var is unset, or the DB is empty/unreadable, it falls back to Starred-only and logs a warning — it never crashes. Human-facing run summaries and per-repo failures go to the shared Worker Logs DB (`src/worker-log.ts`, `WORKER_LOGS_DATA_SOURCE_ID`), not the private `syncRuns` audit DB.

## 5 req/s pacer for GitHub

GitHub's secondary rate limits are silent and punitive. Don't raise without good reason. The same pacer covers the read sync, the local backfill script, and the worker tools.

## README body via Notion's markdown POST

`POST /v1/pages` with the `markdown` body param (2026-03-11 only). Notion converts to blocks server-side. Large markdown bodies sometimes 504 at Notion's edge while the upstream completes — `archiveDuplicates` cleans up the resulting duplicate row, and `createPageWithMarkdown` retries 5xx with backoff.

## Worker.tool keys must be unique across the worker

`star_repo` and `unstar_repo` are registered in `src/tools.ts`. Adding a new tool: pick a unique key, register it in `src/tools.ts` (or a new file imported from `src/index.ts`), and document it under "Worker tools" in `README.md`.

## Page body shape

Just the (rewritten) README markdown — no callouts, no notes section, no synthetic content. Users get the raw README and can add their own notes below it.
