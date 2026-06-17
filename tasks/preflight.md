# Preflight — multi-source sync + config DB

Pre/post-deployment checklist for the multi-source + config-driven changes. Two
columns of responsibility: **🧑 Human** does what requires credentials, a
browser, or a judgement call; **🤖 Agent** does what can be verified or executed
from the repo + MCP/CLI. The agent uses this doc to *help* the human — it runs
its own checks first and tells the human exactly what is left for them.

> Legend: ☐ todo · 🧑 human-only · 🤖 agent-can-do · 🤖→🧑 agent verifies, human acts on the result

---

## A. Pre-deployment

### A1. Code gates (🤖 agent)
- ☐ 🤖 `npm run check` passes (type-check, no emit)
- ☐ 🤖 `npm test` passes (fixtures, no network)
- ☐ 🤖 `SCHEMA` in `src/repos-schema.ts` includes the new `Affiliation` multi-select
- ☐ 🤖 `buildRepoProps()` populates `Affiliation` for every source path
- ☐ 🤖 New `Sync Sources` config read has a safe default when the DB is empty/missing (worker must not crash)
- ☐ 🤖 No user-specific IDs hardcoded in `src/` or `scripts/` (env or runtime-resolved)

### A2. Notion metadata exists (🤖→🧑 — agent checks, human creates if missing)
The agent verifies the workspace has everything the deploy expects **before** deploying. For each item: agent queries via Notion MCP; if absent, agent reports the exact gap and (where possible) offers to create it; human confirms.
- ☐ 🤖→🧑 `GitHub Repos` data source exists and is shared with the integration — agent fetches it by `REPOS_DATABASE_ID`
- ☐ 🤖→🧑 `GitHub Repos` schema contains `Affiliation` (multi-select). If the DB predates this change, it must be **recreated** (Notion can't add a column while preserving view order) — agent flags this; human re-runs `npm run setup`
- ☐ 🤖→🧑 `Sync Sources` config DB exists with the expected properties (`Enabled` checkbox, `Type` select, `Org / Owner` text, `Include private` checkbox, filters) — agent fetches/validates schema; creates it on confirmation
- ☐ 🤖→🧑 At least one `Enabled` row in `Sync Sources`, else the worker has nothing to sync — agent reports the row count
- ☐ 🤖→🧑 `syncRuns` audit DB still resolves (managed by the worker framework)

### A3. Auth & secrets (🧑 human)
- ☐ 🧑 `NOTION_API_TOKEN` set in worker env and the integration is invited to both DBs
- ☐ 🧑 GitHub OAuth scope is sufficient for the enabled sources — `read:user public_repo`; **if any enabled source has `Include private` = ✅, scope must be widened to `repo`** (code + re-auth change, not config-only)
- ☐ 🧑 Re-authorize if scope changed: `ntn workers oauth start githubAuth`
- ☐ 🧑 `workers.json` points at a live worker (else `setup.ts` clears it) — agent can detect a stale pointer and flag it

### A4. Plan sign-off (🧑 human)
- ☐ 🧑 Reviewed the schema diff and the config-DB shape in this session
- ☐ 🧑 Confirmed whether the live `GitHub Repos` DB is recreated (data re-backfilled) or left as-is

---

## B. Deployment

- ☐ 🤖 `ntn workers deploy`
- ☐ 🤖 (if DB recreated) `npm run setup` with `REPOS_DATABASE_ID` / `REPOS_DATA_SOURCE_ID` cleared, then `npm run backfill`
- ☐ 🧑 Trigger or wait for the first scheduled delta run

---

## C. Post-deployment verification

- ☐ 🤖 `ntn workers runs list` → tail newest: `ntn workers runs logs <id>` — first delta sync is clean, no per-repo `console.error`
- ☐ 🤖→🧑 New rows carry the correct `Affiliation` tag(s); a repo from two sources is **one** row with multiple tags (primary key `owner/repo` held)
- ☐ 🤖→🧑 Toggling a `Sync Sources` row `Enabled` off is reflected on the next run (config is read live, no redeploy)
- ☐ 🤖 No duplicate rows (`archiveDuplicates` did its job after creates)
- ☐ 🧑 Spot-check the audit row body markdown for per-source counters
- ☐ 🧑 If anything regressed: re-plan (workflow rule) rather than patching forward

---

## D. Rollback

- ☐ 🤖 Revert the feature branch / redeploy the previous worker build
- ☐ 🧑 If a fresh DB was created, the old one is untouched — repoint `REPOS_DATABASE_ID` back to it
