// The assistant on an Anthropic (Claude) key, through the official SDK.
import Anthropic from "npm:@anthropic-ai/sdk@1";
import { type Answer, type Ask, failure, ProviderError, TIMEOUT_MS } from "./provider.ts";

/**
 * Claude Opus 5.6. Two things to know about it:
 *  - it needs the Anthropic account to allow 30-day data retention (the default; it isn't
 *    available to accounts set up for zero retention);
 *  - turning one sentence into a calendar entry doesn't need a model this capable. Setting
 *    ASSISTANT_MODEL to claude-haiku-5-5 costs a small fraction as much and answers faster;
 *    that choice is the owner's to make once she has tried it.
 */
export const ANTHROPIC_MODEL = "claude-opus-5-6";

// Models whose safety checks can decline a request outright. For these, "fallbacks" asks
// Anthropic to pass a declined request to another of its models instead of failing. (Not
// expected to matter for a builder's calendar, but it costs nothing to have.)
const WITH_FALLBACK = new Set([
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
]);

export async function askAnthropic(ask: Ask): Promise<Answer> {
  const client = new Anthropic({ apiKey: ask.key, timeout: TIMEOUT_MS, maxRetries: 1 });
  const request = {
    model: ask.model,
    // Room for the model's own reasoning as well as the answer; only what's used is billed.
    max_tokens: 16000,
    // A short, simple job: low effort keeps it quick. (These models default to medium.)
    output_config: { effort: "low" as const },
    system: ask.instructions,
    tools: ask.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    messages: ask.turns.map((t) => ({ role: t.from === "owner" ? ("user" as const) : ("assistant" as const), content: t.text })),
  };

  let response;
  try {
    response = WITH_FALLBACK.has(ask.model)
      ? await client.beta.messages.create({ ...request, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
      : await client.messages.create(request);
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      console.error("Anthropic key refused", err.message);
      throw failure(401);
    }
    if (err instanceof Anthropic.RateLimitError) {
      console.error("Anthropic rate limit", err.message);
      throw failure(429);
    }
    if (err instanceof Anthropic.APIError) {
      console.error("Anthropic refused", err.status, err.message);
      throw failure(err.status);
    }
    console.error("Anthropic unreachable", err);
    throw failure(undefined);
  }

  const text = response.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("")
    .trim();
  // Tool calls are only complete, and only meant, when the model stopped in order to make them.
  if (response.stop_reason === "tool_use") {
    return {
      text,
      calls: response.content.flatMap((block) => (block.type === "tool_use" ? [{ name: block.name, args: block.input }] : [])),
    };
  }
  if (response.stop_reason === "refusal") return { text: "I can't help with that one.", calls: [] };
  if (response.stop_reason === "max_tokens") {
    throw new ProviderError(503, "That was too much for one go. Try asking for one thing at a time.");
  }
  return { text, calls: [] };
}
