// The voice assistant's working parts. Its screen is components/Assistant.tsx, which the owner
// opens from the "Ask" button once a key has been set up. In outline the screen does this:
//
//   const said = await listen({ onHeard: showWords }).heard;      // or take typed text
//   const { reply, steps } = await plan(said, earlierTurns);      // ask the AI, check its answer
//   ...show `reply`, and each step's summary / emails / caution / problem...
//   if (planIsReady(steps) && sheConfirmed) {
//     const outcomes = await carryOut(steps, showProgress);
//     REFRESH_AFTER.forEach((queryKey) => queryClient.invalidateQueries({ queryKey }));
//     const page = whereTo(outcomes); if (page) navigate(page);
//   }
//
// Setting it up (a key for the AI service, deploying the function): "Voice assistant" in the README.
import * as api from "../../lib/api";
import { checkPlan, runPlan, type Outcome, type PortalData, type Step } from "./actions";

export { canListen, chime, listen, ListenError, primeChime, standBy, type Listening, type Standby } from "./speech";
export { afterWakeWord, wakeListener, WAKE_PHRASE } from "./wake";
export { examplePrompts } from "./examples";
export { planIsReady, whereTo, type BlockedStep, type Outcome, type ReadyStep, type Step } from "./actions";
export type { AssistantTurn } from "../../lib/api";

/** The portal as it is right now, to check a proposal against. Always fetched fresh. */
export async function portalData(): Promise<PortalData> {
  const [projects, events, selections, customStatuses] = await Promise.all([
    api.fetchProjects(),
    api.fetchEvents(),
    api.fetchSelections(),
    api.fetchCustomStatuses(),
  ]);
  return { projects, events, selections, customStatuses };
}

/**
 * Asks the AI what to do about something the owner said or typed, and checks its answer against
 * the portal. Changes nothing. `reply` is what the assistant says back (an answer to a question,
 * or a question of its own); `steps` is what it proposes to do, each one checked.
 */
export async function plan(said: string, earlier: api.AssistantTurn[] = []): Promise<{ reply: string; steps: Step[] }> {
  const [answer, data] = await Promise.all([api.askAssistant(said, earlier), portalData()]);
  return { reply: answer.reply, steps: checkPlan(answer.actions, data) };
}

/** Carries out a plan she has confirmed, through the same calls the screens use. */
export const carryOut = (steps: Step[], onProgress?: (outcomes: Outcome[]) => void) => runPlan(steps, api, onProgress);

/** The lists to reload once a plan has run, so every screen shows what changed. */
export const REFRESH_AFTER = [["events"], ["projects"], ["selections"], ["people"]] as const;
