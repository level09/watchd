# watchd

Small AI agents that run on a schedule, browse the web, and report back, with a
hard spend cap. One Cloudflare Worker, D1, Browser Run, and OpenRouter.

An agent is a prompt, a schedule, a budget, and a set of tools. When it is due,
watchd runs a tool loop: the model fetches pages, renders JavaScript sites,
searches, and checks which items it has already reported, then writes a markdown
report. Reports show on the dashboard and on a public page for agents marked
public. Email is for what cannot wait: only items marked `**Urgency:** interrupt`.

## Tools

| Tool | What it does |
| --- | --- |
| `fetch_page` | Plain HTTP GET, returned as readable text (HTML, feeds, JSON); `fields` trims long JSON lists |
| `browse` | Real browser via Browser Run, page returned as markdown |
| `links` | Real browser, every link on the page |
| `web_search` | Web search through OpenRouter's `:online` models |
| `seen` | Remembers item IDs per agent and returns only new ones |
| `reports` | The last 7 days of reports from your other agents, for a digest agent; combines only with `seen` and never with a public page |

## Create an agent

From the dashboard: **New agent**, write the instructions, pick tools, set a cron
schedule (UTC) or leave it empty for manual runs.

From Claude Code, over MCP:

```bash
claude mcp add --transport http watchd https://watchd.<you>.workers.dev/mcp \
  --header "Authorization: Bearer $WATCHD_RUN_TOKEN"
```

Then ask Claude to "create a watchd agent that checks X every morning". The MCP
tools are `list_agents`, `get_agent`, `save_agent`, `run_agent`, `get_run`,
`list_runs` and `rate_item`.

An agent can also carry one API credential: an API host and the name of a Worker
secret (`wrangler secret put EXAMPLE_API_KEY`). `fetch_page` sends it as a Bearer
token to that exact host over https, never to any other host or across a redirect.

Set a reasoning model on an agent to split the run in two: the agent's own cheap
model fetches, filters and dedups, then the reasoning model writes the report as an
analyst (mechanism, where it breaks, what it means for you, one next step) within
the same budget. Tell it who you are on the dashboard's **About you** page (or
`save_owner` over MCP): your work, goals and how to judge for you, up to 20,000
characters, with earlier versions kept. Only calls without tools see it, so a page
the collector reads cannot pull it out.

Each item of a reasoning model's report proposes one action and lands in the
dashboard's **Needs you** inbox as a card: approve, reject (it matters, the action is
wrong) or noise, with an optional note (`rate_item` over MCP). Approving records your
yes; watchd never carries the action out. The agent's analyst reads its last 20
verdicts on every later run, so its reports move toward what you approve.
Each card also says why: a quote from your instructions, a past verdict or a lesson,
and is flagged when that does not check out. An analyst marks each item interrupt
or suggest; an interrupt is emailed only when its basis checks out and every link in
it is one the collector found, so most weeks stay quiet. With memory on, an agent keeps
**lessons**, each citing you or the verdicts it came from; the analyst can propose
them from your verdicts only, never from pages it read. You see and edit them on
the agent's page.

## Examples

`examples/` holds ten starting points across different jobs, each a complete
`save_agent` input. Swap the example URLs and topic for your own:

| Agent | Schedule | Watches |
| --- | --- | --- |
| `flat-hunt` | daily 07:00 | rental listings under a price, new or cheaper |
| `job-board` | daily 08:00 | new postings that match a role and time zone |
| `price-watch` | every 6 hours | one product's price and stock |
| `paper-digest` | weekdays 18:00 | new research papers on a topic |
| `status-check` | hourly | new incidents on a status page |
| `release-notes` | Mondays 07:00 | breaking changes and security fixes in release feeds |
| `grant-deadlines` | Mondays 09:00 | open funding calls with near deadlines |
| `event-tickets` | every 30 minutes | ticket availability for one event |
| `competitor-pricing` | Mondays 06:00 | plan and price changes on pricing pages |
| `news-topic` | daily 12:00 | news on a topic, deduplicated by URL |

Paste one into the dashboard form, or ask Claude over MCP to "save the
flat-hunt example from examples/ with my search URL".

From a script: `POST /run/<agent>` with `Authorization: Bearer $RUN_TOKEN`
queues a run; `GET /runs/<id>` returns it. Runs start within a minute.

## Spend cap

Each run reserves its budget against `DAILY_CAP_USD` before it is queued, and the
loop stops when the run's spend reaches its budget. Actual cost comes from
OpenRouter per call; a failed run keeps its full reservation. Give watchd its own
OpenRouter key with a credit limit as the outer backstop. Browser Run is billed by
Cloudflare in browser hours (10 per month included on Workers Paid).

## Develop

```bash
npm install
npm test
npm run db:migrate:local
npm run dev          # secrets in .dev.vars; browse and links call Browser Run remotely
curl "localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
```

## Deploy

```bash
npx wrangler d1 create watchd       # put the id in wrangler.jsonc
npm run db:migrate:remote
npm run deploy
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put RUN_TOKEN    # 24+ characters
```

For email, set `NOTIFY_EMAIL` and `EMAIL_FROM` (an address on a domain with
Cloudflare Email Sending) in `wrangler.jsonc`, and `DASHBOARD_URL` so each alert
links to its card.

The previous Go CLI is preserved at the `go-final` tag.
