import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { AgentInput, getAgent, listAgents, saveAgent, TOOL_NAMES } from "./agents";
import { lessons, OWNER_MAX, ownerText, saveOwner } from "./memory";
import { enqueue, rate, reportItems, VERDICTS } from "./run";
import { SPECS } from "./tools";
import type { Env } from "./types";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** Stateless MCP over streamable HTTP; the caller is already authenticated by RUN_TOKEN. */
export async function mcp(request: Request, env: Env): Promise<Response> {
  const server = new McpServer({ name: "watchd", version: "1.0.0" });

  server.registerTool(
    "list_agents",
    { description: "List watchd agents with their schedule, budget and last run." },
    async () => {
      const agents = await listAgents(env);
      const { results } = await env.DB.prepare(
        "SELECT agent, id, status, cost, started_at FROM runs WHERE id IN (SELECT MAX(id) FROM runs GROUP BY agent)",
      ).all<{ agent: string }>();
      return json(
        agents.map((a) => ({ ...a, prompt: undefined, last_run: results.find((r) => r.agent === a.name) ?? null })),
      );
    },
  );

  server.registerTool(
    "get_agent",
    {
      description: "Get one agent's full definition, including its instructions and the lessons it keeps, each with its source.",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const agent = await getAgent(env, name);
      return agent ? json({ ...agent, lessons: await lessons(env, name) }) : fail(`No agent named ${name}.`);
    },
  );

  server.registerTool(
    "get_owner",
    { description: "Get the owner's own words about themselves (work, goals, how to judge for them) that every analyst reads." },
    async () => json({ text: await ownerText(env) }),
  );

  server.registerTool(
    "save_owner",
    {
      description: `Replace the owner's words with a new version; earlier versions are kept. Analysts and tool-free agents read it on their next run, and a card's Because may quote it. Up to ${OWNER_MAX} characters. Only save text the owner wrote or approved.`,
      inputSchema: { text: z.string() },
    },
    async ({ text }) => ((await saveOwner(env, text)) ? json({ saved: true }) : fail(`The text must be non-empty and at most ${OWNER_MAX} characters.`)),
  );

  const tools = TOOL_NAMES.map((t) => `${t}: ${SPECS[t].description}`).join("\n");
  server.registerTool(
    "save_agent",
    {
      description: `Create or replace an agent. The agent runs an LLM tool loop in a Cloudflare Worker: it may call the enabled tools up to max_steps times, then writes a markdown report. schedule is a five-field UTC cron, or null to run only on demand. budget is the USD ceiling per run. auth { host, secret } makes fetch_page send the named Worker secret as a Bearer token to that exact https host and to no other. reason_model adds a second stage: the agent's model collects and dedups, then that model writes the report as an analyst (mechanism, where it breaks, transfer, next step) within the same budget; turn memory on with it so it keeps lessons from the owner's verdicts and names repeats from its recent items, and put instructions meant only for the analyst after a line starting \"For the analyst:\". Available tools:\n${tools}`,
      inputSchema: {
        ...AgentInput.shape,
        schedule: AgentInput.shape.schedule.default(null),
        budget: AgentInput.shape.budget.default(0.05),
        model: AgentInput.shape.model.default(null),
        tools: AgentInput.shape.tools.default(["fetch_page", "seen"]),
        max_steps: AgentInput.shape.max_steps.default(8),
        memory: AgentInput.shape.memory.default(true),
        public: AgentInput.shape.public.default(false),
      },
    },
    async (input) => {
      const agent = AgentInput.parse(input);
      await saveAgent(env, agent);
      return json({ saved: agent.name });
    },
  );

  server.registerTool(
    "run_agent",
    {
      description: "Queue an agent to run now. It starts within a minute; poll get_run with the returned id.",
      inputSchema: { name: z.string() },
    },
    async ({ name }) => {
      const agent = await getAgent(env, name);
      return agent ? json(await enqueue(env, agent, Date.now())) : fail(`No agent named ${name}.`);
    },
  );

  server.registerTool(
    "get_run",
    {
      description: "Get a run's status, cost, report, step trace, and the report's items with each one's proposed action, its basis and the owner's verdict on it.",
      inputSchema: { id: z.number().int() },
    },
    async ({ id }) => {
      const [run, steps, marked] = await env.DB.batch([
        env.DB.prepare("SELECT id, agent, status, cost, reserved, output, error, started_at, finished_at FROM runs WHERE id = ?").bind(id),
        env.DB.prepare("SELECT tool, substr(input, 1, 300) AS input, cost FROM steps WHERE run_id = ? ORDER BY id").bind(id),
        env.DB.prepare("SELECT item, verdict, note FROM verdicts WHERE run_id = ?").bind(id),
      ]);
      const found = run.results[0] as { status: string; output: string | null } | undefined;
      if (!found) return fail(`No run ${id}.`);
      const marks = marked.results as { item: number; verdict: string; note: string | null }[];
      const items =
        found.status === "ok" && found.output && found.output !== "NOTHING"
          ? reportItems(found.output).map(({ title, action, because }, i) => {
              const mark = marks.find((m) => m.item === i + 1);
              return { item: i + 1, title, action, because, verdict: mark?.verdict ?? null, note: mark?.note ?? null };
            })
          : [];
      return json({ ...found, items, steps: steps.results });
    },
  );

  server.registerTool(
    "rate_item",
    {
      description:
        "Record the owner's decision on one item of a run's report: approved when the item and its proposed action are right, rejected when the item matters but the action is wrong, noise when it was not worth their time (acted is read as approved). Approving records the owner's yes; watchd never carries out the action. The agent's analyst reads its recent verdicts on later runs, so only agents with a reason_model learn from them. item is the number get_run lists; note is one optional line saying why.",
      inputSchema: {
        run: z.number().int(),
        item: z.number().int().min(1).default(1),
        // acted was the name for approved before decision cards; scripts written then keep working.
        verdict: z.enum([...VERDICTS, "acted"]),
        note: z.string().max(300).optional(),
      },
    },
    async ({ run, item, verdict, note }) => {
      const decided = verdict === "acted" ? "approved" : verdict;
      const title = await rate(env, run, item, decided, note);
      return title ? json({ run, item, title, verdict: decided }) : fail(`Run ${run} has no report item ${item}.`);
    },
  );

  server.registerTool(
    "list_runs",
    {
      description: "List recent runs, newest first, optionally for one agent.",
      inputSchema: { agent: z.string().optional(), limit: z.number().int().min(1).max(50).default(10) },
    },
    async ({ agent, limit }) => {
      const { results } = await env.DB.prepare(
        "SELECT id, agent, status, cost, started_at, substr(output, 1, 300) AS preview, error FROM runs WHERE ?1 IS NULL OR agent = ?1 ORDER BY id DESC LIMIT ?2",
      )
        .bind(agent ?? null, limit)
        .all();
      return json(results);
    },
  );

  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
