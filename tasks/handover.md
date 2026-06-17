# Handover — review & deploy (multi-source github-stars-sync)

For an agent or engineer picking this up **on a local machine**. The work was done by a cloud agent that cannot deploy (no `ntn` CLI, no secrets, no token popup). You have those, so you finish it.

Two jobs: **(1) review the code**, **(2) deploy the worker**.

---

## Current state

- Branch **`claude/notion-github-integration-txvang`**, open as **PR #1**.
- `npm run check` clean · `npm test` **39/39** pass. **Not deployed yet.**
- The worker was extended from starred-only to **multi-source** (Starred / Owner / Org / Collaborator) with an `Affiliation` multi-select, config-driven via a `Sync Sources` Notion DB, logging to a shared `Worker Logs` DB.
- **Notion is already prepared** (don't recreate these):

| Database | URL | Data source id |
|---|---|---|
| Workers (registry) | app.notion.com/p/b5adae440afa4cdfb092e45be7da7223 | `67f9b265-ba96-4782-b48c-2b4ac4391ccd` |
| Worker Logs | app.notion.com/p/7ba79616af9048409dd939ddc22973bd | `0e9600f0-e3b5-4a5a-adb1-9895c69f35c1` |
| Sync Sources (config) | app.notion.com/p/57e2fc277c6e45a6b1e9b796bccbfc65 | `638be4b0-0efd-4c18-9733-145fe6065bda` |

- `Sync Sources` has **two enabled rows**: `Starred` and `Owner` (Owner incl. private). Add `Org` / `Collaborator` rows later if wanted.
- The worker is registered in `Workers` as **`github-stars-sync`** (Status = **Planned**), page id `38273894-f720-8106-a9d3-d16783cd317d`. Flip it to **Active** after a successful deploy.
- `GitHub Repos` data DB does **not** exist yet — `npm run setup` creates it (see below).

---

## Job 1 — Review the code

Review the diff (`git diff main...claude/notion-github-integration-txvang`, or PR #1). Confirm correctness and the project's own rules in `CLAUDE.md` / `.claude/rules/*`. Focus areas:

- **`src/github.ts`** — new `listOwnedRepos` / `listOrgRepos` / `listCollaboratorRepos`. Check full pagination via the `Link` header, that they reuse the existing retry/pacer/timeout `githubRequest`, and the `visibility=all` / `type=all` / `affiliation=` params are right for private + org repos.
- **`src/upsert.ts`** — `mergeAffiliations(existing, incoming)`: union, dedup, no clobber of another source's tags. This is the load-bearing invariant.
- **`src/index.ts`** — the multi-source loop: sources merged to one `PlannedRepo` per `owner/repo` before upsert; one failing source does not abort the rest.
- **`src/sync-config.ts`** — never throws; Starred-only fallback when the DB is unset/empty/unreadable; `Min stars` / `Exclude archived` applied after the detail fetch (a repo survives if it passes **at least one** contributing source — a deliberate choice, see below).
- **`src/worker-log.ts`** — best-effort (never throws, never aborts a sync); correct mapping to the Dutch Worker Logs property names and the `Worker (link)` relation.
- **OAuth scope** widened to `read:user repo` (needed for private/org). Confirm the scope string and the README/invariants note.
- **Tests** — `tests/github-sources.test.ts`, `tests/sync-config.test.ts`, plus extended `github.test.ts` / `upsert.test.ts`. Judge coverage of the merge and the fetchers.

Fix anything blocking; push fixes to the same branch (updates PR #1). Re-run `npm run check && npm test`.

---

## Job 2 — Deploy

### Prereqs
```bash
curl -fsSL https://ntn.dev | bash      # install the Notion CLI
ntn login
npm install
```

### 1. Notion integration access
The worker writes via a Notion PAT (`NOTION_API_TOKEN`). In Notion, open **Sync Sources** and **Worker Logs**, and via `•••` → **Connections** add the integration that owns that PAT. (The `GitHub Repos` DB is created by setup under the same token, so it's covered automatically.)

### 2. Environment
The repo ships `.env.example` with the real config/logging IDs already filled in. Copy it and add the secrets:
```bash
cp .env.example .env
# fill in: NOTION_API_TOKEN, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
# leave REPOS_DATABASE_ID / REPOS_DATA_SOURCE_ID empty — setup fills them
```
The pre-filled vars (`SYNC_SOURCES_DATA_SOURCE_ID`, `WORKER_LOGS_DATA_SOURCE_ID`, `WORKER_REGISTRY_PAGE_ID`, `WORKER_NAME`) already point at the DBs above. Verify they match the table.

### 3. Create the data DB + deploy + initial backfill
```bash
npm run setup
```
This wizard asks for the Notion PAT, walks you through registering the GitHub OAuth app (callback URL `https://www.notion.so/workers/oauth/callback`), **creates the `GitHub Repos` DB** (with the `Affiliation` column and the standard views), deploys the worker, and runs an initial backfill. It writes `.env` and pushes the env to the worker.

### 4. Authorize the widened scope
```bash
ntn workers oauth start githubAuth
```
Authorize in the browser. The scope is now `read:user repo` (required for private + org). If you skip this, private/org syncing and starring fail.

### 5. Verify the first run
```bash
ntn workers sync trigger githubStarsDelta     # force a delta now
ntn workers runs list                         # find the run id
ntn workers runs logs <id>                    # confirm a clean run
```
Then open **Worker Logs** in Notion: there should be an `Info` summary row linked to the `github-stars-sync` worker, and no `Error` rows. Spot-check `GitHub Repos`: rows should carry `Affiliation` tags, and a repo you both own and starred should be a single row with both tags.

### 6. Flip status to Active
In the **Workers** registry, set the `github-stars-sync` row (page `38273894-f720-8106-a9d3-d16783cd317d`) `Status` → **Active**, and optionally stamp `Last run`.

---

## Design decisions already made (change only if you disagree)

1. **Multi-source filtering** — a repo merged from several sources survives if it passes **at least one** contributing source's `Min stars` / `Exclude archived` filter. Stricter "must pass all sources" would let one strict source hide a repo you want via another.
2. **Run summary counts** reflect the **final slice** of a sync cycle (matches the pre-existing per-invocation audit behavior), labeled as such. Full-cycle aggregation was left out to avoid extra state.
3. **No separate "By Affiliation" view** — the `Affiliation` column shows in all existing table views; multi-select doesn't group cleanly.

## Notes
- Cadence is `schedule: "1d"` in `src/index.ts`. Change + `ntn workers deploy` to adjust.
- To also sync org repos: add an `Org` row to `Sync Sources` with the org login in `Org / Owner`, `Enabled` on.
- `tasks/preflight.md` has the full pre/post-deploy checklist with the agent-vs-human split.
