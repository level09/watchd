import type { Env } from "./types";

// Lessons are what an agent keeps between runs. Each one cites where it came from: the owner's own words ("owner"),
// or verdict ids like v123.2 the owner gave. Fetched pages never make a lesson: a planted line would steer every later run.
export const AREAS = ["preferences", "lessons"] as const;
export type Lesson = { id: number; area: (typeof AREAS)[number]; text: string; source: string };
const MAX_CHARS = 300;
const PER_RUN = 3;

export async function lessons(env: Env, agent: string) {
  const { results } = await env.DB.prepare("SELECT id, area, text, source FROM lessons WHERE agent = ? ORDER BY id")
    .bind(agent)
    .all<Lesson>();
  return results;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

/** The owner's own lesson; editing one makes it the owner's, whoever proposed it. Returns false for invalid input. */
export async function saveLesson(env: Env, agent: string, area: string, text: string, id?: number) {
  const body = clean(text);
  if (!AREAS.some((a) => a === area) || !body || body.length > MAX_CHARS) return false;
  const q = id
    ? env.DB.prepare("UPDATE lessons SET area = ?, text = ?, source = 'owner', at = CURRENT_TIMESTAMP WHERE id = ? AND agent = ?").bind(
        area,
        body,
        id,
        agent,
      )
    : env.DB.prepare("INSERT INTO lessons (agent, area, text, source) VALUES (?, ?, ?, 'owner')").bind(agent, area, body);
  return (await q.run()).meta.changes === 1;
}

export const dropLesson = (env: Env, agent: string, id: number) =>
  env.DB.prepare("DELETE FROM lessons WHERE id = ? AND agent = ?").bind(id, agent).run();

const PROPOSAL = new RegExp(`^\\s*[-*]\\s*(${AREAS.join("|")}):\\s*(.+?)\\s*\\[\\s*(v\\d+\\.\\d+(?:\\s*,\\s*v\\d+\\.\\d+)*)\\s*\\]\\s*$`, "i");

/**
 * The analyst's proposed lessons, one per line: "- lessons: one sentence [v123.2, v124.1]".
 * Kept only when every cited verdict is one the analyst was shown this run, and the text is new.
 */
export function proposals(text: string, shown: Set<string>, known: string[]) {
  const have = new Set(known.map((k) => clean(k).toLowerCase()));
  const kept: { area: string; text: string; source: string }[] = [];
  let dropped = 0;
  for (const line of text.split("\n").filter((l) => l.trim())) {
    const m = PROPOSAL.exec(line);
    const ids = m ? m[3].split(",").map((s) => s.trim()) : [];
    const body = m ? clean(m[2]) : "";
    if (!m || !ids.every((i) => shown.has(i)) || body.length > MAX_CHARS || have.has(body.toLowerCase()) || kept.length >= PER_RUN) {
      dropped++;
      continue;
    }
    have.add(body.toLowerCase());
    kept.push({ area: m[1].toLowerCase(), text: body, source: ids.join(" ") });
  }
  return { kept, dropped };
}

const norm = (s: string) => s.toLowerCase().replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

/**
 * Whether a report item's **Because:** holds up: it names at least one basis, and every quote appears in the owner's
 * words (the agent's prompt, OWNER_CONTEXT) and every id names one of the agent's verdicts (v123.2) or lessons (l7).
 */
export function grounded(because: string, words: string[], ids: Set<string>) {
  const text = norm(because);
  const quotes = [...text.matchAll(/"([^"]{3,})"/g)].map((m) => m[1].replace(/^[\s.…]+|[\s.…]+$/g, ""));
  const refs = [...text.matchAll(/\b([vl]\d+(?:\.\d+)?)\b/g)].map((m) => m[1]);
  const said = words.map(norm);
  return (
    quotes.length + refs.length > 0 && quotes.every((q) => said.some((w) => w.includes(q))) && refs.every((r) => ids.has(r))
  );
}
