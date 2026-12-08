import type { Env } from "./types";

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
export type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

// Rate limits and upstream blips usually clear in seconds, and a failed run is charged its whole reservation.
const RETRY_MS = [1_000, 4_000];

/**
 * One chat completion. `cost` is undefined when OpenRouter does not report it.
 * A reply with neither text nor tool calls is retried once, because it is still billed and no caller can use it:
 * deepseek-v4.1-flash-1017 sent two such replies on 2026-11-22 where a replay of the same request worked.
 */
export async function chat(env: Env, body: Record<string, unknown>) {
  const first = await complete(env, body);
  if (first.message.content?.trim() || first.message.tool_calls) return first;
  const second = await complete(env, body);
  const cost = first.cost === undefined || second.cost === undefined ? undefined : first.cost + second.cost;
  if (second.message.content?.trim() || second.message.tool_calls) return { ...second, cost };
  throw new Error(`openrouter_blank_reply ${second.why}`);
}

async function complete(env: Env, body: Record<string, unknown>) {
  const post = () =>
    fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        "content-type": "application/json",
      },
      signal: AbortSignal.timeout(180_000),
      body: JSON.stringify(anthropicFirst(body)),
    });
  let res = await post();
  for (const ms of RETRY_MS) {
    if (res.ok || (res.status !== 429 && res.status < 500)) break;
    await res.body?.cancel();
    await scheduler.wait(ms);
    res = await post();
  }
  if (!res.ok) throw new Error(`openrouter_http_${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as {
    provider?: string;
    choices?: {
      finish_reason?: string | null;
      native_finish_reason?: string | null;
      message?: {
        content?: string | null;
        reasoning?: string | null;
        tool_calls?: ToolCall[];
      };
    }[];
    usage?: {
      cost?: number;
      cost_details?: { upstream_inference_cost?: number | null };
      completion_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
    error?: { message?: string };
  };
  if (data.error) throw new Error(`openrouter_error ${data.error.message}`);
  const choice = data.choices?.[0];
  const m = choice?.message;
  if (!m) throw new Error("openrouter_empty_reply");
  const message: Message = {
    role: "assistant",
    content: m.content ?? null,
    ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
  };
  // Enough to tell a length cutoff, a reasoning-only reply and a provider fault apart when a reply comes back blank.
  const why = [
    `finish=${choice.finish_reason ?? "null"}`,
    `native=${choice.native_finish_reason ?? "null"}`,
    `provider=${data.provider ?? "?"}`,
    `tokens=${data.usage?.completion_tokens ?? "?"}`,
    `reasoning_tokens=${data.usage?.completion_tokens_details?.reasoning_tokens ?? "?"}`,
  ].join(" ");
  return { message, cost: total(data.usage), why };
}

/**
 * The owner's Anthropic BYOK key is used only when OpenRouter routes to Anthropic itself; left to choose, it sent
 * every claude-sonnet-5.5 call to Amazon Bedrock on OpenRouter credits (2026-12-08). Fallbacks stay on for outages.
 */
function anthropicFirst(body: Record<string, unknown>) {
  return String(body.model).startsWith("anthropic/") ? { ...body, provider: { order: ["anthropic"] } } : body;
}

/**
 * With a BYOK key `cost` is only OpenRouter's fee and the provider bills `upstream_inference_cost` itself.
 * Without one, `cost` already includes the upstream part, which is then never larger than it.
 * The docs (read 2026-12-08) say the upstream field is BYOK-only yet show it filled on a non-BYOK call, so compare instead of trusting it.
 */
function total(usage?: { cost?: number; cost_details?: { upstream_inference_cost?: number | null } }) {
  const cost = usage?.cost;
  const upstream = usage?.cost_details?.upstream_inference_cost ?? 0;
  return cost === undefined ? undefined : upstream > cost ? cost + upstream : cost;
}
