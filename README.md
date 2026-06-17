<img width="3370" height="2476" alt="Screen Shot 2026-05-22 at 16 11 18@2x" src="https://github.com/user-attachments/assets/9fbb3721-06d6-4662-84e4-9167067f8d33" />


# GitHub → Notion

Sync your GitHub repos into a Notion database from **multiple sources** — repos you've **starred**, repos you **own** (including private), repos in your **organizations**, and repos you're a **collaborator** on. Every repo becomes a Notion page with rich metadata (description, stars, topics, languages, license, owner avatar) and the README rendered into the page body — fully searchable inside Notion. A daily delta sync keeps it current.

Which sources run is controlled by an admin-editable **`Sync Sources`** config DB in Notion — toggle sources on/off, add orgs, set `Min stars` / `Exclude archived` filters, all without a redeploy. Each repo row carries an **`Affiliation`** multi-select (`Starred` / `Owner` / `Org` / `Collaborator`); a repo that shows up from several sources is a single row with all of its tags.

The worker also exposes two tools so a Notion AI agent can star and unstar repos on your behalf — useful for prompts like *"unstar every archived repo"* or *"unstar all repos from owner X"*.

Runs on [Notion Workers](https://www.notion.so/developers/workers) — no server, no cron.

## Setup

Install the Notion CLI:

```bash
curl -fsSL https://ntn.dev | bash
```

```bash
ntn login
```

Clone and run setup:

```bash
git clone https://github.com/brianlovin/github-stars-notion-sync.git
```

```bash
cd github-stars-notion-sync && npm install && npm run setup
```

Setup asks for a Notion [Personal Access Token](https://www.notion.so/developers/tokens), walks you through registering a GitHub OAuth app, creates the `GitHub Repos` database (with views for All Repos / Active / Archived / By Owner / By Language), deploys the worker, then runs an initial backfill.

For the GitHub OAuth app at [github.com/settings/applications/new](https://github.com/settings/applications/new), the only field that matters is the **Authorization callback URL**: `https://www.notion.so/workers/oauth/callback`.

### OAuth scope (`repo`)

The worker requests `read:user repo`. The **`repo`** scope is required to sync and star **private** and **organization** repositories. If you were authorized under the older `public_repo` scope, re-run:

```bash
ntn workers oauth start githubAuth
```

`repo` grants full read/write on repositories the authenticated user can access. If you only sync public starred repos you can narrow the scope to `read:user public_repo` in `src/index.ts`, but the multi-source paths need `repo`.

## Sources & the `Sync Sources` config DB

The worker reads an admin-editable **`Sync Sources`** Notion DB at the start of every run and syncs only the **enabled** rows — live, no redeploy needed. Each row:

| Property | Type | Meaning |
|---|---|---|
| `Source` | title | Label for the row |
| `Enabled` | checkbox | Only enabled rows are synced |
| `Type` | select | `Starred` · `Owner` · `Org` · `Collaborator` |
| `Org / Owner` | text | Org login (for `Org`) or owner login (for `Owner`) |
| `Include private` | checkbox | Surface private repos (needs `repo` scope) |
| `Min stars` | number | Drop repos with fewer stars |
| `Exclude archived` | checkbox | Drop archived repos |
| `Notes` | text | Free-form notes |

Point the worker at the DB with `SYNC_SOURCES_DATA_SOURCE_ID`. **Safe default:** if that env var is unset, or the DB is empty/unreadable, the worker falls back to **Starred-only** and logs a warning — it never crashes.

Each repo row gets an **`Affiliation`** multi-select recording every source it came from. A later sync of one source never clobbers another source's tags — affiliations are unioned on update.

## Worker Logs

Run summaries and per-repo failures are written to a shared **`Worker Logs`** Notion DB (point the worker at it with `WORKER_LOGS_DATA_SOURCE_ID`; the `Worker (link)` relation is set from `WORKER_REGISTRY_PAGE_ID`). Errors land as `Level=Error`, `Status=New`; the per-run summary is a single `Info`/`Warning` row. If `WORKER_LOGS_DATA_SOURCE_ID` is unset, logging is a no-op and failures still surface in `ntn workers runs logs <id>`.

## Worker tools

After deploy, two tools are available to any [Notion AI agent](https://www.notion.so/help/notion-ai) connected to the worker:

- **Star a GitHub repository** — adds a star
- **Unstar a GitHub repository** — removes a star

Pair the agent with the `GitHub Repos` database and try prompts like:

- *"Unstar every repo where Archived is true."*
- *"Unstar all repos from owner {owner}."*
- *"Star {owner/repo}."*

The agent finds candidates in Notion and calls the tools. Each action goes through GitHub's API using the same OAuth grant the sync uses.

## Maintenance

```bash
npm run backfill                              # idempotent full re-sync
npm run dedup                                 # archive duplicate rows (recovery only)
ntn workers sync trigger githubStarsDelta     # force a delta sync now
ntn workers sync status                       # health check
ntn workers runs list                         # recent runs + audit detail
```

Change `schedule: "1d"` in `src/index.ts` (valid `5m` … `7d`) and run `ntn workers deploy` to adjust the cadence.

## Environment

`npm run setup` writes these to `.env` and pushes them to the worker. See [`.env.example`](./.env.example) for the full annotated template.

| Var | Purpose |
|---|---|
| `NOTION_API_TOKEN` | Notion PAT the worker writes rows with |
| `REPOS_DATABASE_ID` / `REPOS_DATA_SOURCE_ID` | The user-owned `GitHub Repos` DB |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth app credentials |
| `SYNC_SOURCES_DATA_SOURCE_ID` | `Sync Sources` config DB (Starred-only fallback if unset) |
| `WORKER_LOGS_DATA_SOURCE_ID` | Shared `Worker Logs` DB (logging is a no-op if unset) |
| `WORKER_REGISTRY_PAGE_ID` | Workers-registry page for the `Worker (link)` relation |
| `WORKER_NAME` | Logical worker name used in logs |
| `GITHUB_PER_PAGE` | Repos processed per worker invocation (max 100) |
| `GITHUB_README_MAX_BYTES` | Cap on README bytes rendered into the page body |

## Development

```bash
npm run check    # type-check (no emit)
npm test         # unit tests (~200ms, no network)
```

## License

MIT — see [LICENSE](./LICENSE).
