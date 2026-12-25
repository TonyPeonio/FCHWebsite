import { useEffect, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { canListen, carryOut, listen, plan, planIsReady, REFRESH_AFTER, whereTo, type AssistantTurn, type Listening, type Outcome, type Step } from "../assistant";
import { Icon, useToast } from "./basics";

export interface AssistantHandle {
  /** Opens the panel and, where the browser can, starts listening straight away. */
  open(): void;
}

type Stage =
  | { at: "ask" } // waiting for her to say or type something
  | { at: "thinking" }
  | { at: "plan"; steps: Step[] } // what it proposes, waiting for her yes
  | { at: "running"; steps: Step[]; outcomes: Outcome[] }
  | { at: "result"; outcomes: Outcome[] }; // only shown when something didn't go through

const HINTS = ["“Put the framing inspection on Friday at 9”", "“Move the pour to Monday”", "“What's waiting on me?”"];

/** A plan that only opens pages needs no confirming: just go. */
const onlyOpensPages = (steps: Step[]) => planIsReady(steps) && steps.every((s) => s.ok && s.tool === "open_page");

/**
 * The owner's voice assistant: say (or type) what needs doing, see it as a plan in plain words,
 * tap once to confirm. Nothing is changed before that tap. It stays mounted and is opened through
 * its handle, so that the microphone can start in the same tap that opens it (browsers only allow
 * a microphone to start from a tap).
 */
export function Assistant({ ref }: { ref: Ref<AssistantHandle> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [stage, setStage] = useState<Stage>({ at: "ask" });
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState(""); // her words as they're recognised
  const [typed, setTyped] = useState("");
  const [said, setSaid] = useState(""); // the last thing sent
  const [reply, setReply] = useState(""); // what the assistant said back
  const [error, setError] = useState("");
  const turns = useRef<AssistantTurn[]>([]);
  const ear = useRef<Listening | null>(null);
  // Anything still on its way when the panel is closed or restarted is ignored when it lands.
  const round = useRef(0);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  const stopListening = () => {
    ear.current?.cancel();
    ear.current = null;
    setListening(false);
  };

  const startListening = () => {
    if (!canListen()) return;
    ear.current?.cancel();
    setError("");
    setHeard("");
    setListening(true);
    const mine = listen({ onHeard: (soFar) => ear.current === mine && setHeard(soFar) });
    ear.current = mine;
    mine.heard.then(
      (text) => {
        if (ear.current !== mine) return;
        ear.current = null;
        setListening(false);
        if (text) send(text);
      },
      (err: unknown) => {
        if (ear.current !== mine) return;
        ear.current = null;
        setListening(false);
        setError(err instanceof Error ? err.message : "The microphone didn't work. You can type instead.");
      },
    );
  };

  const reset = () => {
    round.current++;
    stopListening();
    turns.current = [];
    setStage({ at: "ask" });
    setHeard("");
    setTyped("");
    setSaid("");
    setReply("");
    setError("");
  };

  const close = () => {
    reset();
    dialog.current?.close();
  };

  useImperativeHandle(ref, () => ({
    open() {
      reset();
      dialog.current?.showModal();
      if (canListen()) startListening();
      else field.current?.focus();
    },
  }));
  // Leaving the page with the microphone open would leave it listening.
  useEffect(() => () => ear.current?.cancel(), []);
  // A plan is confirmed with Enter or one tap: put the keyboard on "Do it".
  useEffect(() => {
    if (stage.at === "plan") confirmButton.current?.focus();
  }, [stage.at]);

  async function finish(steps: Step[], mine: number) {
    setStage({ at: "running", steps, outcomes: [] });
    const outcomes = await carryOut(steps, (soFar) => round.current === mine && setStage({ at: "running", steps, outcomes: soFar }));
    // Whatever happened, the lists on screen may be out of date now.
    for (const queryKey of REFRESH_AFTER) qc.invalidateQueries({ queryKey: [...queryKey] });
    if (round.current !== mine) return;
    const done = outcomes.filter((o) => o.state === "done");
    if (done.length < outcomes.length) {
      setStage({ at: "result", outcomes });
      return;
    }
    const page = whereTo(outcomes);
    const changed = done.filter((o) => o.step.tool !== "open_page");
    if (changed.length === 1 && changed[0].step.ok) toast(changed[0].step.done);
    else if (changed.length > 1) toast(`Done: ${changed.length} things.`);
    close();
    if (page) navigate(page);
  }

  async function send(text: string) {
    const words = text.trim();
    if (!words) return;
    stopListening();
    const mine = ++round.current;
    setSaid(words);
    setReply("");
    setError("");
    setTyped("");
    setStage({ at: "thinking" });
    try {
      const answer = await plan(words, turns.current);
      if (round.current !== mine) return;
      // Kept so a follow-up ("the Hartley one") makes sense to the assistant.
      const proposed = answer.steps.map((s) => (s.ok ? s.summary : s.problem)).join(" ");
      turns.current = [...turns.current, { from: "owner" as const, text: words }, { from: "assistant" as const, text: answer.reply || proposed || "(no answer)" }].slice(-6);
      setReply(answer.reply);
      if (onlyOpensPages(answer.steps)) await finish(answer.steps, mine);
      else if (answer.steps.length) setStage({ at: "plan", steps: answer.steps });
      else {
        // An answer, or a question back: she can reply straight away.
        setStage({ at: "ask" });
        if (!answer.reply) setError("I didn't get an answer to that. Try saying it another way.");
      }
    } catch (err) {
      if (round.current !== mine) return;
      setError(err instanceof Error ? err.message : "Something went wrong. Try again.");
      setTyped(words); // so it can be sent again without retyping
      setStage({ at: "ask" });
    }
  }

  /** Back to the microphone, keeping the conversation, to say it a different way. */
  const again = () => {
    round.current++;
    setStage({ at: "ask" });
    setReply("");
    if (canListen()) startListening();
    else field.current?.focus();
  };

  const busy = stage.at === "thinking" || stage.at === "running";
  const steps = stage.at === "plan" || stage.at === "running" ? stage.steps : stage.at === "result" ? stage.outcomes.map((o) => o.step) : [];
  const outcomes = stage.at === "running" || stage.at === "result" ? stage.outcomes : [];
  const ready = steps.filter((s) => s.ok).length;

  return (
    <dialog
      ref={dialog}
      className="modal assistant"
      aria-label="Assistant"
      onClose={reset}
      onCancel={(e) => {
        // Esc mustn't walk away from changes that are half made.
        if (stage.at === "running") e.preventDefault();
      }}
    >
      <div className="modal-head">
        <h2>Assistant</h2>
        <button type="button" className="icon-btn" aria-label="Close" disabled={stage.at === "running"} onClick={close}>
          <Icon name="close" size={20} />
        </button>
      </div>
      <div className="modal-body assistant-body">
        {said && <p className="assistant-said">“{said}”</p>}
        {reply && (
          <p className="assistant-reply" role="status">
            {reply}
          </p>
        )}
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}

        {stage.at === "ask" && (
          <>
            {canListen() && (
              <button type="button" className={`assistant-mic${listening ? " on" : ""}`} aria-pressed={listening} aria-label={listening ? "Stop listening" : "Start listening"} onClick={() => (listening ? ear.current?.stop() : startListening())}>
                <Icon name="mic" size={34} />
              </button>
            )}
            <p className={`assistant-status${listening && heard ? "" : " quiet"}`} role="status">
              {listening ? heard || "Listening…" : canListen() ? "Tap the microphone and say what you need" : "Type what you need done"}
            </p>
            <form
              className="assistant-type"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                send(typed);
              }}
            >
              <input ref={field} value={typed} maxLength={1000} placeholder={canListen() ? "Or type it here" : "Type it here"} aria-label="Type what you need done" onChange={(e) => setTyped(e.target.value)} onFocus={() => listening && stopListening()} />
              <button className="btn primary" disabled={!typed.trim()}>
                Send
              </button>
            </form>
            {!said && <p className="assistant-hints">Try: {HINTS.join(" · ")}</p>}
          </>
        )}

        {stage.at === "thinking" && (
          <p className="assistant-thinking" role="status">
            <span className="spin" aria-hidden="true" /> Working it out…
          </p>
        )}

        {steps.length > 0 && (
          <ul className="assistant-steps">
            {steps.map((step, i) => {
              const outcome = outcomes[i];
              const running = stage.at === "running" && !outcome && step.ok && i === outcomes.length;
              const state = !step.ok ? "blocked" : outcome?.state === "failed" ? "failed" : outcome?.state === "done" ? "done" : "";
              return (
                <li key={i} className={state}>
                  {running ? <span className="spin" aria-label="Working on it" /> : <Icon name={!step.ok || state === "failed" ? "alert" : state === "done" ? "check" : step.tool === "open_page" ? "right" : "plus"} size={20} />}
                  <span>{step.ok ? step.summary : step.problem}</span>
                  {outcome?.state === "failed" && <span className="flag warn">This didn't go through: {outcome.error}</span>}
                  {stage.at === "result" && step.ok && outcome?.state === "not run" && <span className="flag warn">Not done, because the step before it failed.</span>}
                  {stage.at === "plan" && step.ok && step.emails && (
                    <span className="flag mail">
                      <Icon name="mail" size={16} /> Sends an email to {step.emails}
                    </span>
                  )}
                  {stage.at === "plan" && step.ok && step.caution && (
                    <span className="flag warn">
                      <Icon name="alert" size={16} /> {step.caution}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {stage.at === "plan" && (
          <div className="btn-row">
            {ready > 0 && (
              <button ref={confirmButton} type="button" className="btn primary" onClick={() => finish(stage.steps, round.current)}>
                {ready < stage.steps.length ? "Do the rest" : "Do it"}
              </button>
            )}
            <button type="button" className="btn" onClick={again}>
              {ready > 0 ? "That's not right" : "Try again"}
            </button>
          </div>
        )}
        {stage.at === "result" && (
          <div className="btn-row">
            <button type="button" className="btn primary" onClick={again}>
              Try again
            </button>
            <button type="button" className="btn" onClick={close}>
              Close
            </button>
          </div>
        )}
        {busy && <span className="sr-only">Please wait.</span>}
      </div>
    </dialog>
  );
}
