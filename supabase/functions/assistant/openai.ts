// The assistant on an OpenAI key, through OpenAI's Responses API (the one its current models
// need for tool calls): https://developers.openai.com/api/docs/guides/function-calling
//
// A ChatGPT subscription doesn't include this. It needs an API key from platform.openai.com,
// which is billed separately by use.
import { type Answer, type Ask, failure, ProviderError, TIMEOUT_MS } from "./provider.ts";

/**
 * OpenAI's mid-sized model: a little under a cent per request at its December 2026 price ($1 per
 * million tokens in, $5 per million out). Set ASSISTANT_MODEL to use another: "gpt-6-luna" is
 * about a tenth of the cost and may well be enough; "gpt-6.3-astra" is their most capable and
 * costs about eight times as much. To see how they compare on this job: npm run compare:assistant.
 */
export const OPENAI_MODEL = "gpt-6.1-terra";

interface OutputItem {
  type?: string;
  name?: unknown;
  arguments?: unknown;
  content?: { type?: string; text?: unknown; refusal?: unknown }[];
}

export async function askOpenAI(ask: Ask, fetcher: typeof fetch = fetch): Promise<Answer> {
  let res: Response;
  try {
    res = await fetcher("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ask.key}` },
      body: JSON.stringify({
        model: ask.model,
        instructions: ask.instructions,
        input: ask.turns.map((t) => ({ role: t.from === "owner" ? "user" : "assistant", content: t.text })),
        // strict: false because several arguments are optional; the portal checks every argument
        // itself before showing the plan, so nothing relies on the model's output being well-formed.
        tools: ask.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false })),
        tool_choice: "auto",
        max_output_tokens: 4000,
        // Don't keep the request on OpenAI's side for later retrieval.
        store: false,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    console.error("OpenAI unreachable", err);
    throw failure(undefined);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    console.error("OpenAI refused", res.status, data?.error?.message ?? data);
    throw failure(res.status);
  }
  if (!data || !Array.isArray(data.output)) {
    console.error("OpenAI answer not understood", data);
    throw failure(undefined);
  }
  // Cut off part-way: a half-written tool call must not be shown as a plan.
  if (data.status === "incomplete") {
    console.error("OpenAI answer incomplete", data.incomplete_details);
    throw new ProviderError(503, "That was too much for one go. Try asking for one thing at a time.");
  }

  const answer: Answer = { text: "", calls: [] };
  for (const item of data.output as OutputItem[]) {
    if (item.type === "function_call") {
      let args: unknown = null;
      try {
        args = typeof item.arguments === "string" ? JSON.parse(item.arguments) : item.arguments;
      } catch {
        // Arguments that aren't valid JSON can't be trusted: skip the call.
      }
      if (args) answer.calls.push({ name: item.name, args });
    } else if (item.type === "message") {
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && typeof part.text === "string") answer.text += part.text;
        if (part.type === "refusal" && typeof part.refusal === "string") answer.text += part.refusal;
      }
    }
  }
  answer.text = answer.text.trim();
  return answer;
}
