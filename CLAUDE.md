# CLAUDE.md

## What is watchd?

A Cloudflare Worker that runs scheduled AI agents as tool loops (fetch, browser,
search, dedup) under a hard spend cap. Agents live in D1 and are created from the
dashboard or over MCP. The old Go CLI is at the `go-final` tag.

## Commands

```bash
npm test                 # vitest in the Workers runtime
npm run typecheck
npm run dev              # local Worker; secrets in .dev.vars
npm run deploy           # only when explicitly asked
```

## Architecture

```
src/index.ts       - scheduled() -> tick, fetch() -> web
src/run.ts         - enqueue (cap reservation), tick, execute (the tool loop), notify
src/tools.ts       - tool specs and implementations, htmlToText
src/openrouter.ts  - one chat completion call
src/agents.ts      - Agent zod schema and D1 storage
src/web.ts         - dashboard, agent forms, token login, public pages, /run, /runs, /mcp routing
src/mcp.ts         - stateless MCP server (streamable HTTP, JSON responses)
src/memory.ts      - lessons (cited memory), the owner text and the Because check
src/markdown.ts    - escaped markdown subset for reports
src/cron.ts        - five-field UTC cron matcher
migrations/        - D1 schema
```

## Key patterns

- Everything runs through the queue: schedules and "Run now" insert a `queued` run; the every-minute tick claims queued runs with a conditional UPDATE and executes them. HTTP requests never run the loop, because `waitUntil` only gets 30s
- The cap is one `INSERT ... SELECT ... WHERE`: today's settled costs plus open reservations plus this budget must fit `DAILY_CAP_USD`. `UNIQUE (agent, slot)` stops a retried tick from running twice
- The tick retires runs stuck in `running` for 20+ minutes (cron wall time is 15) and charges their reservation
- The loop checks the run budget between model calls, so one call can overshoot; at `max_steps` it sends `tool_choice: "none"` and asks for the final answer
- Tool errors go back to the model as text; only provider failures, budget, or a missing final answer fail a run
- `seen` is deterministic dedup by agent and key
- Memory is lessons (`src/memory.ts`): entries in `preferences` or `lessons`, each citing `owner` or the verdict ids it follows from. The owner adds and edits them on the agent page (an edit makes it the owner's). The analyst may propose at most 3 per run after `===MEMORY===`, and the server keeps one only if every cited id is a verdict it was shown that run. Fetched content never makes a lesson: a planted line would steer every later run. Repeats are named from `<recent>`, the agent's own item titles of the last 14 days read from D1, not from model-written notes. The old free-form `memory` table is no longer read or written; the agent page shows it read-only for copying
- Tool results, recent items and verdict titles are declared untrusted data in the system prompts; reports are escaped before markdown rendering
- Agent `auth { host, secret }` sends a named Worker secret as a Bearer token from `fetch_page` only: https, exact host, redirects not followed, value scrubbed from tool results. `RUN_TOKEN` can never be the secret, and `OPENROUTER_API_KEY` only for host `openrouter.ai` (GET only, so it cannot spend). The model picks URLs, so nothing else may ever carry it
- `reason_model` adds one analyst call after the loop: the agent's model collects, the analyst writes the report from its findings plus the agent prompt as brief, and alone proposes lessons. Prompt text from a line starting `For the analyst:` is withheld from the collector. Both stages draw on the same reservation. The owner text (table `owner`, append-only, newest row is current; edited on `/owner` or with `get_owner`/`save_owner`, capped at 20,000 characters) is appended only to calls without tools (the analyst, or a tool-free agent): a collector reads the open web, and a page could ask it to repeat its prompt into a URL. It lives in D1, not a secret, because it outgrew a secret's size limit and needs editing and history; never show it on a public page
- Decisions: each analyst report item (a heading at the report's deepest level, or the whole report) proposes one `**Action:**` and names its basis in `**Because:**`: an exact quote from the prompt or the owner text, a verdict id (`v123.2`) or a lesson id (`l7`). The card marks a basis that does not check out as not verified, and public pages strip Because lines since they quote private text. The dashboard's "Needs you" inbox shows undecided items of the last 14 days as cards. The owner marks each `approved`, `rejected` (matters, wrong action) or `noise` there or with `rate_item` (`acted` is an alias for `approved`). The analyst gets the agent's last 20 as a `<verdicts>` block, untrusted like memory; no extra model call, so the reservation rules are unchanged. Single-stage agents do not read them and get no cards. An item whose Action is missing or "none" gets no card
- Email only interrupts: an item with `**Urgency:** interrupt`. An analyst's interrupt is sent only if its Because is `grounded()` and every URL in it appears in the collector's findings (`sourced()`), so it cannot alert on a made-up source; held ones are counted in an `alert` step. A single-stage agent's interrupt line is enough. Failures still always email. `DASHBOARD_URL` adds a link to the card
- Approving records a yes and executes nothing: no tool writes to the outside world (`fetch_page` is GET only). A tool that sends, posts or changes anything outside watchd must not run inside a scheduled run; it would need the owner's approval of that exact action first
- `reports` hands an agent the other agents' reports of the last 7 days from D1, whole, paged by `before`. An agent with it may add only `seen` and cannot be public: those reports carry private work and web text, so it gets no tool that takes a URL or query. Agents that use `reports` are left out of each other's results
- Browser Run quick actions need `"remote": true` on the binding even in `wrangler dev`
- `RUN_TOKEN` (24+ chars) gates everything private: bearer for scripts and MCP, a SameSite=Strict cookie holding a hash of the token for the dashboard
- No `secrets.required` block on purpose: it blocks the first deploy until secrets exist and makes local dev drop undeclared `.dev.vars` entries; wrangler reads only `.dev.vars` when it exists, not process env
- Keep `compatibility_date` at or below what the installed workerd supports, and at or above 2026-03-24 for Browser Run quick actions
