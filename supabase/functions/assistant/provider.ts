// What every AI service the assistant can use has to do: take the instructions, the conversation
// and the tools, and hand back some text and/or a list of tool calls. Each service has its own
// file (openai.ts, anthropic.ts); index.ts picks one by which key is set. No imports here.
import type { Turn } from "./prompt.ts";
import type { Tool } from "./tools.ts";

export interface Ask {
  key: string;
  model: string;
  instructions: string;
  turns: Turn[];
  tools: Tool[];
}

export interface Answer {
  /** What the model said in words: an answer, or a question back. May be empty when it called tools. */
  text: string;
  calls: { name: unknown; args: unknown }[];
}

/** The AI service couldn't answer. `message` is written for the owner; the details go to the log. */
export class ProviderError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Plain words for a failed call, by the kind of failure. */
export function failure(status: number | undefined): ProviderError {
  if (status === 401 || status === 403) return new ProviderError(503, "The assistant's key isn't working. It needs to be set up again.");
  if (status === 429) return new ProviderError(503, "The AI service is busy or out of credit right now. Try again in a minute.");
  if (status === 400 || status === 404) return new ProviderError(503, "The assistant isn't set up correctly (the AI service didn't accept the request).");
  return new ProviderError(503, "The AI service didn't answer. Try again in a moment.");
}

/** How long to wait for the AI service before giving up. */
export const TIMEOUT_MS = 45_000;
