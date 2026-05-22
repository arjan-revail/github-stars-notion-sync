# Workflow

## Plan first for non-trivial work

For anything beyond a one-file edit — schema changes, OAuth flow changes, new scripts, new tools, anything that touches >1 of `worker + scripts + tests` — plan in the conversation before writing. Use TaskCreate to track steps; mark each completed as you finish.

If something goes sideways, stop and re-plan rather than pushing through.

## Verify before claiming done

Two gates, in order:

1. `npm run check` — type-check
2. `npm test` — unit tests against fixtures (no network)

There is no E2E test. The full integration loop requires `ntn workers deploy` + a live OAuth grant + a real Notion workspace. For schema or upsert-shape changes, deploy and watch `ntn workers runs logs <id>` from the first delta sync.

## Capture lessons from corrections

If you make the same mistake twice, or the user catches a structural issue, write a one-line lesson to [`tasks/lessons.md`](../../tasks/lessons.md) (newest at the top). Look there at the start of future sessions.

Lesson-worthy moments are about *non-obvious* constraints the docs don't surface — Notion API quirks, framework limits, retry behavior. Not generic engineering advice.

## Demand elegance (when it matters)

For non-trivial changes, pause and ask "is there a simpler shape?" before submitting. For one-line fixes, don't.

Strong signals it's worth restructuring:

- Two files duplicating the same primitive
- An `if (env-specific)` branch in shared code
- A function with 5+ arguments
- A type union of result shapes (`"created" | "updated" | "error" | "skipped"`) where one variant is dead

## Don't ask permission for routine work

Failing test, type error, Notion API mismatch — fix it. Don't hand-hold. The point of the workflow is autonomous iteration toward a working result.
