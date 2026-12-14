import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { getAgent } from "../src/agents";
import { handle } from "../src/web";

let id = 0;
async function rpc(method: string, params: object = {}) {
  const res = await handle(
    new Request("https://w.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RUN_TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    }),
    env,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } };
}

it("lets an MCP client create, queue and inspect agents", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  expect(init.result).toMatchObject({ serverInfo: { name: "watchd" } });

  const { result } = await rpc("tools/list");
  expect(result.tools!.map((t) => t.name).sort()).toEqual(["get_agent", "get_owner", "get_run", "list_agents", "list_runs", "rate_item", "run_agent", "save_agent", "save_owner"]);

  await rpc("tools/call", { name: "save_agent", arguments: { name: "via-mcp", prompt: "Say hi." } });
  expect(await getAgent(env, "via-mcp")).toMatchObject({ budget: 0.05, tools: ["fetch_page", "seen"], schedule: null });

  const queued = JSON.parse((await rpc("tools/call", { name: "run_agent", arguments: { name: "via-mcp" } })).result.content![0].text);
  expect(queued.status).toBe("queued");
  const got = JSON.parse((await rpc("tools/call", { name: "get_run", arguments: { id: queued.id } })).result.content![0].text);
  expect(got).toMatchObject({ agent: "via-mcp", status: "queued", steps: [] });

  // A queued run has nothing to rate; a finished report is rated by item number and get_run shows the mark.
  const rateItem = (args: object) => rpc("tools/call", { name: "rate_item", arguments: { run: queued.id, ...args } });
  expect((await rateItem({ verdict: "approved" })).result.isError).toBe(true);
  await env.DB.prepare("UPDATE runs SET status = 'ok', cost = 0.01, output = '### One\nbody\n**Action:** do it\n### Two\nbody' WHERE id = ?").bind(queued.id).run();
  expect(JSON.parse((await rateItem({ item: 2, verdict: "noise", note: "have it" })).result.content![0].text)).toMatchObject({ title: "Two", verdict: "noise" });
  expect((await rateItem({ item: 3, verdict: "noise" })).result.isError).toBe(true);
  // acted, the old name for approved, still works for scripts written before decision cards.
  expect(JSON.parse((await rateItem({ item: 1, verdict: "acted" })).result.content![0].text)).toMatchObject({ verdict: "approved" });
  expect((await rateItem({ item: 1, verdict: "meh" })).result.isError).toBe(true);
  const rated = JSON.parse((await rpc("tools/call", { name: "get_run", arguments: { id: queued.id } })).result.content![0].text);
  expect(rated.items).toEqual([
    { item: 1, title: "One", action: "do it", because: null, verdict: "approved", note: null },
    { item: 2, title: "Two", action: null, because: null, verdict: "noise", note: "have it" },
  ]);

  const bad = await rpc("tools/call", { name: "save_agent", arguments: { name: "Bad Name", prompt: "x" } });
  expect(bad.result.isError).toBe(true);
});

it("reads and replaces the owner's words over MCP", async () => {
  const text = (r: Awaited<ReturnType<typeof rpc>>) => r.result.content![0].text;
  expect((await rpc("tools/call", { name: "save_owner", arguments: { text: "x".repeat(20_001) } })).result.isError).toBe(true);
  await rpc("tools/call", { name: "save_owner", arguments: { text: "Runs a studio." } });
  expect(JSON.parse(text(await rpc("tools/call", { name: "get_owner", arguments: {} })))).toEqual({ text: "Runs a studio." });
});
