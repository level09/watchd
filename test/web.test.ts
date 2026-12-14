import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { getAgent } from "../src/agents";
import { handle } from "../src/web";
import { agent } from "./helpers";

const req = (path: string, init?: RequestInit) => handle(new Request(`https://w.test${path}`, init), env);
const form = (fields: Record<string, string | string[]>) => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
  return body;
};

async function signIn() {
  const res = await req("/login", { method: "POST", body: form({ token: env.RUN_TOKEN }) });
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

it("shows only the login form to strangers and rejects wrong tokens", async () => {
  await agent("private-one");
  const home = await (await req("/")).text();
  expect(home).toContain("Sign in");
  expect(home).not.toContain("private-one");
  expect((await req("/login", { method: "POST", body: form({ token: "nope" }) })).status).toBe(401);
  expect((await req("/run/private-one", { method: "POST" })).status).toBe(401);
  expect((await req("/agents/new")).status).toBe(401);
  expect((await req("/mcp", { method: "POST", headers: { authorization: "Bearer nope" } })).status).toBe(401);
});

it("creates, validates, runs and deletes an agent from the dashboard", async () => {
  const cookie = await signIn();
  const post = (path: string, fields: Record<string, string | string[]>) =>
    req(path, { method: "POST", headers: { cookie }, body: form(fields) });
  const fields = {
    mode: "create",
    name: "price-watch",
    prompt: "Check the price.",
    schedule: "0 8 * * *",
    budget: "0.03",
    max_steps: "5",
    model: "",
    tools: ["fetch_page", "browse"],
    memory: "on",
    auth_host: "api.example.test",
    auth_secret: "EXAMPLE_API_KEY",
    reason_model: "big/analyst",
  };

  const bad = await post("/agents", { ...fields, schedule: "every day" });
  expect(bad.status).toBe(200);
  expect(await bad.text()).toContain("schedule: five-field cron");

  const saved = await post("/agents", fields);
  expect(saved.headers.get("location")).toBe("/?notice=saved:price-watch");
  expect(await getAgent(env, "price-watch")).toEqual({
    name: "price-watch",
    prompt: "Check the price.",
    schedule: "0 8 * * *",
    budget: 0.03,
    model: null,
    tools: ["fetch_page", "browse"],
    max_steps: 5,
    memory: true,
    public: false,
    auth: { host: "api.example.test", secret: "EXAMPLE_API_KEY" },
    reason_model: "big/analyst",
  });
  expect(await (await req("/agents/price-watch", { headers: { cookie } })).text()).toContain('name="auth_secret" value="EXAMPLE_API_KEY"');
  expect(await (await post("/agents", fields)).text()).toContain("already exists");

  const queued = await post("/run/price-watch", {});
  expect(queued.headers.get("location")).toBe("/?notice=queued:price-watch");
  const home = await (await req("/?notice=queued:price-watch", { headers: { cookie } })).text();
  expect(home).toContain("Queued <b>price-watch</b>");
  expect(home).toContain('http-equiv="refresh"');

  expect((await post("/agents/price-watch/delete", {})).headers.get("location")).toBe("/?notice=deleted:price-watch");
  expect(await getAgent(env, "price-watch")).toBeNull();
});

it("runs by bearer token for scripts and returns run JSON", async () => {
  const auth = { authorization: `Bearer ${env.RUN_TOKEN}` };
  await agent("scripted", { tools: [] });
  const res = await req("/run/scripted", { method: "POST", headers: auth });
  const queued = (await res.json()) as { status: string; id: number };
  expect(queued.status).toBe("queued");
  expect(await (await req(`/runs/${queued.id}`, { headers: auth })).json()).toMatchObject({ agent: "scripted", status: "queued" });
});

it("renders escaped markdown and publishes only ok reports of public agents", async () => {
  await agent("news", { public: true });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('news', 1, '2026-01-01', 'ok', 0.05, 0.02, '**Big** <script>x</script>')"),
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('news', 2, '2026-01-01', 'ok', 0.05, 0.02, 'NOTHING')"),
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, error) VALUES ('news', 3, '2026-01-01', 'error', 0.05, 'secret failure')"),
  ]);
  const res = await req("/p/news");
  const html = await res.text();
  expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(html).toContain("<strong>Big</strong> &#60;script&#62;");
  expect(html).not.toMatch(/NOTHING|secret failure|\$/);
  await agent("not-public");
  expect((await req("/p/not-public")).status).toBe(404);
});

it("refuses to serve anything with a weak RUN_TOKEN", async () => {
  expect((await handle(new Request("https://w.test/p/news"), { ...env, RUN_TOKEN: "short" })).status).toBe(500);
});

it("lists reasoning reports first and leaves quiet runs out of the dashboard", async () => {
  await agent("plain");
  await agent("deep", { reason_model: "big/analyst" });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('deep', 10, '2026-01-02', 'ok', 0.05, 0.02, 'Deep report')"),
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('plain', 11, '2026-01-02', 'ok', 0.05, 0.02, 'Plain report')"),
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('plain', 12, '2026-01-02', 'ok', 0.05, 0.02, 'NOTHING')"),
  ]);
  const html = await (await req("/", { headers: { authorization: `Bearer ${env.RUN_TOKEN}` } })).text();
  expect(html.indexOf("Deep report")).toBeGreaterThan(0);
  expect(html.indexOf("Deep report")).toBeLessThan(html.indexOf("Plain report"));
  expect(html).toMatch(/\d+ quiet runs? with nothing to report not shown/);
  expect(html).not.toContain("<p>NOTHING</p>");
});

it("records a verdict per report item from the dashboard, for analysed reports only", async () => {
  const cookie = await signIn();
  await agent("rated", { reason_model: "big/analyst" });
  await agent("unrated");
  const ins = (who: string, slot: number) =>
    env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES (?, ?, '2026-01-03', 'ok', 0.05, 0.02, ?) RETURNING id")
      .bind(who, slot, "### [First <b>](https://x.test/1)\nbody\n### Second\nbody")
      .first<number>("id");
  const id = await ins("rated", 20);
  const plain = await ins("unrated", 21);
  const post = (path: string, v: string, headers: Record<string, string> = { cookie }) => req(path, { method: "POST", headers, body: form({ v }) });

  expect((await post(`/runs/${id}/verdict`, "2:noise", {})).status).toBe(401);
  for (const v of ["3:noise", "2:meh", "0:approved", "1:acted", "x"]) expect((await post(`/runs/${id}/verdict`, v)).status, v).toBe(404);
  expect((await post("/runs/99999/verdict", "1:approved")).status).toBe(404);
  const done = await post(`/runs/${id}/verdict`, "2:noise");
  expect(done.headers.get("location")).toBe(`/?open=${id}#r${id}`);

  const html = await (await req(`/?open=${id}`, { headers: { cookie } })).text();
  expect(html).toContain(`<details class="card" id="r${id}" open>`);
  expect(html).toContain(`<span>First &#60;b&#62;</span><button class="ghost" name="v" value="1:approved" aria-pressed="false">approved</button>`);
  expect(html).toContain(`<button class="ghost" name="v" value="2:noise" aria-pressed="true">noise</button>`);
  expect(html).not.toContain(`action="/runs/${plain}/verdict"`);
});

it("lists undecided items of recent analysed reports as decision cards until the owner decides each", async () => {
  const cookie = await signIn();
  await agent("inboxed", { reason_model: "big/analyst" });
  await agent("single");
  const ins = (who: string, slot: number, output: string, started = "+0 days") =>
    env.DB.prepare(
      "INSERT INTO runs (agent, slot, day, status, reserved, cost, output, started_at) VALUES (?, ?, '2026-12-01', 'ok', 0.05, 0.02, ?, datetime('now', ?)) RETURNING id",
    )
      .bind(who, slot, output, started)
      .first<number>("id");
  const id = await ins("inboxed", 30, "### Card one\nfacts\n**Action:** email the maintainer\n**Urgency:** interrupt\n### Card two\nmore facts\n### Card three\n**Action:** try it");
  await ins("inboxed", 31, "### Too old\nx", "-15 days");
  await ins("single", 32, "### Single stage\nx");
  const home = async () => (await req("/", { headers: { cookie } })).text();

  let html = await home();
  const inbox = html.slice(html.indexOf('id="inbox"'), html.indexOf("<h2>Agents</h2>"));
  expect(inbox).toContain("<h3>Card one</h3>");
  expect(inbox).toContain('<span class="k">Proposed</span> email the maintainer');
  expect(inbox).not.toContain("**Action:**");
  expect(inbox).toContain("No basis given.");
  expect(inbox).toContain(`id="d${id}-1"`);
  expect(inbox).toContain('<span class="tag warn">interrupt</span>');
  // An item that proposes nothing has nothing to decide.
  expect(inbox).not.toContain("Card two");
  expect(inbox).not.toContain("Too old");
  expect(inbox).not.toContain("Single stage");

  const decided = await req(`/runs/${id}/verdict`, { method: "POST", headers: { cookie }, body: form({ v: "1:rejected", note: "wrong person", back: "inbox" }) });
  expect(decided.headers.get("location")).toBe("/?notice=decided:rejected#inbox");
  expect(await env.DB.prepare("SELECT verdict, note FROM verdicts WHERE run_id = ? AND item = 1").bind(id).first()).toEqual({ verdict: "rejected", note: "wrong person" });
  html = await home();
  expect(html).not.toContain("<h3>Card one</h3>");
  expect(html).toContain("<h3>Card three</h3>");
});

it("shows each card's basis, flags one that cites nothing real, and hides it on public pages", async () => {
  const cookie = await signIn();
  await agent("grounded", { reason_model: "big/analyst", public: true, prompt: "Find tools. Favour self-hosted ones." });
  const prior = await env.DB.prepare(
    "INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('grounded', 40, '2026-12-01', 'ok', 0.05, 0.01, '### Earlier\nx') RETURNING id",
  ).first<number>("id");
  await env.DB.prepare("INSERT INTO verdicts (run_id, item, verdict, title) VALUES (?, 1, 'approved', 'Earlier')").bind(prior).run();
  await env.DB.prepare(
    "INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('grounded', 41, '2026-12-02', 'ok', 0.05, 0.01, ?)",
  )
    .bind(`### Real\n**Action:** try it\n**Because:** "favour self-hosted" and v${prior}.1\n**Urgency:** interrupt, it matters\n### Made up\n**Action:** try it\n**Because:** "favour cloud"`)
    .run();
  const html = await (await req("/", { headers: { cookie } })).text();
  const card = (title: string) => html.slice(html.indexOf(`<h3>${title}</h3>`), html.indexOf("</article>", html.indexOf(`<h3>${title}</h3>`)));
  expect(card("Real")).toContain(`<span class="k">Because</span> &#34;favour self-hosted&#34; and v${prior}.1</p>`);
  expect(card("Made up")).toContain("not verified");
  expect(html).not.toContain("<h3>Earlier</h3>"); // decided, so out of the inbox
  const pub = await (await req("/p/grounded")).text();
  expect(pub).toContain("Real");
  expect(pub).not.toContain("self-hosted");
  expect(pub).not.toContain("it matters");
});

it("lets the owner add, edit and delete an agent's lessons, and shows old notes read-only", async () => {
  const cookie = await signIn();
  await agent("taught");
  await env.DB.prepare("INSERT OR REPLACE INTO memory (agent, body) VALUES ('taught', 'old <b>blob</b>')").run();
  const post = (path: string, fields: Record<string, string>) => req(path, { method: "POST", headers: { cookie }, body: form(fields) });
  expect((await post("/agents/taught/lessons", { area: "preferences", text: "Remote   only." })).headers.get("location")).toBe("/agents/taught#lessons");
  expect((await post("/agents/taught/lessons", { area: "about", text: "x" })).status).toBe(400);
  expect((await post("/agents/taught/lessons", { area: "lessons", text: "x".repeat(301) })).status).toBe(400);
  expect((await post("/agents/nobody/lessons", { area: "lessons", text: "x" })).status).toBe(404);
  expect((await req("/agents/taught/lessons", { method: "POST", body: form({ area: "lessons", text: "x" }) })).status).toBe(401);
  const id = await env.DB.prepare("SELECT id FROM lessons WHERE agent = 'taught'").first<number>("id");
  await env.DB.prepare("INSERT INTO lessons (agent, area, text, source) VALUES ('taught', 'lessons', 'From a verdict.', 'v7.2')").run();

  let html = await (await req("/agents/taught", { headers: { cookie } })).text();
  expect(html).toContain(`value="Remote only."`);
  expect(html).toContain(`l${id} · from you`);
  expect(html).toContain(`from your verdict <a href="/?open=7#r7">v7.2</a>`);
  expect(html).toContain("old &#60;b&#62;blob&#60;/b&#62;");

  await post(`/agents/taught/lessons/${id}`, { do: "save", area: "lessons", text: "Remote or Berlin." });
  const model = await env.DB.prepare("SELECT id FROM lessons WHERE source = 'v7.2'").first<number>("id");
  await post(`/agents/taught/lessons/${model}`, { do: "save", area: "lessons", text: "Edited by me." });
  expect((await env.DB.prepare("SELECT area, text, source FROM lessons WHERE agent = 'taught' ORDER BY id").all()).results).toEqual([
    { area: "lessons", text: "Remote or Berlin.", source: "owner" },
    { area: "lessons", text: "Edited by me.", source: "owner" },
  ]);
  await post(`/agents/taught/lessons/${id}`, { do: "delete" });
  html = await (await req("/agents/taught", { headers: { cookie } })).text();
  expect(html).not.toContain("Remote or Berlin.");
  expect(html).toContain("Edited by me.");
});

it("keeps the owner's words private, versioned and capped, and lets a card quote them", async () => {
  const cookie = await signIn();
  expect((await req("/owner")).status).toBe(401);
  const save = (text: string) => req("/owner", { method: "POST", headers: { cookie }, body: form({ text }) });
  expect((await save("I bake <b>bread</b>.")).headers.get("location")).toBe("/owner?saved");
  await save("I run a small bakery and watch flour prices.");
  expect((await save("  ")).status).toBe(200);
  const big = await save("x".repeat(20_001));
  expect(await big.text()).toContain("up to 20,000 characters");

  const html = await (await req("/owner?saved", { headers: { cookie } })).text();
  expect(html).toContain(">I run a small bakery and watch flour prices.</textarea>");
  expect(html).toContain("Earlier versions");
  expect(html).toContain("I bake &#60;b&#62;bread&#60;/b&#62;.");

  await agent("quoting", { reason_model: "big/analyst", public: true });
  await env.DB.prepare("INSERT INTO runs (agent, slot, day, status, reserved, cost, output) VALUES ('quoting', 50, '2026-12-03', 'ok', 0.05, 0.01, ?)")
    .bind('### Lead\n**Action:** read it\n**Because:** "watch flour prices"')
    .run();
  const home = await (await req("/", { headers: { cookie } })).text();
  const card = home.slice(home.indexOf("<h3>Lead</h3>"), home.indexOf("</article>", home.indexOf("<h3>Lead</h3>")));
  expect(card).not.toContain("not verified");
  expect(await (await req("/p/quoting")).text()).not.toContain("flour");
});
