import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { canListen, carryOut, chime, listen, plan, planIsReady, REFRESH_AFTER, standBy, wakeListener, whereTo, type AssistantTurn, type Listening, type Outcome, type Standby, type Step } from "../assistant";
import { assistantPanel, assistantSettings, useAssistantSettings } from "../assistant/settings";
import { Icon, useToast } from "./basics";

type Stage =
  | { at: "ask" } // waiting for her to say or type something
  | { at: "thinking" }
  | { at: "plan"; steps: Step[] } // what it proposes, waiting for her yes
  | { at: "running"; steps: Step[]; outcomes: Outcome[] }
  | { at: "result"; outcomes: Outcome[] }; // only shown when something didn't go through

const HINTS = ["“Put the framing inspection on Friday at 9”", "“Move the pour to Monday”", "“What's waiting on me?”"];

/** A plan that only opens pages needs no confirming: just go. */
const onlyOpensPages = (steps: Step[]) => planIsReady(steps) && steps.every((s) => s.ok && s.tool === "open_page");

/** Whether the portal's tab is the one in front. Browsers stop the microphone when it isn't. */
function usePageVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/**
 * The owner's voice assistant: say (or type) what needs doing, see it as a plan in plain words,
 * tap once to confirm. Nothing is changed before that tap. It is in the page whenever she has the
 * assistant turned on, and is opened through assistantPanel (../assistant/settings), so that the
 * microphone can start in the same tap that opens it (browsers only allow a microphone to start
 * from a tap).
 *
 * With hands-free on, it also listens for the keyword ("Hey First Choice") and opens itself with
 * whatever she says next. The plan still waits for her tap.
 */
export function Assistant() {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [stage, setStage] = useState<Stage>({ at: "ask" });
  const [listening, setListening] = useState(false);
  const [awake, setAwake] = useState(false); // the keyword was heard; her request is being collected
  const [heard, setHeard] = useState(""); // her words as they're recognised
  const [typed, setTyped] = useState("");
  const [said, setSaid] = useState(""); // the last thing sent
  const [reply, setReply] = useState(""); // what the assistant said back
  const [error, setError] = useState("");
  const [practising, setPractising] = useState(false); // an example: the plan is shown but can't be carried out
  const turns = useRef<AssistantTurn[]>([]);
  const ear = useRef<Listening | null>(null); // listening for one request, after a tap
  const standby = useRef<Standby | null>(null); // listening for the keyword
  const wake = useRef<ReturnType<typeof wakeListener> | null>(null);
  const heardNow = useRef("");
  const practice = useRef(false);
  const byVoice = useRef(false); // this conversation started with the keyword
  // Anything still on its way when the panel is closed or restarted is ignored when it lands.
  const round = useRef(0);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const { handsFree } = useAssistantSettings();
  const visible = usePageVisible();

  const stopListening = () => {
    ear.current?.cancel();
    ear.current = null;
    wake.current?.cancel();
    setAwake(false);
    setListening(false);
  };

  const startListening = () => {
    if (!canListen()) return;
    // Only one thing can have the microphone: the keyword listener lets go first.
    standby.current?.stop();
    standby.current = null;
    wake.current?.cancel();
    ear.current?.cancel();
    setAwake(false);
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

  /** Forgets the conversation so far. Leaves the microphone alone. */
  const clearConversation = () => {
    round.current++;
    turns.current = [];
    practice.current = false;
    byVoice.current = false;
    heardNow.current = "";
    setPractising(false);
    setStage({ at: "ask" });
    setHeard("");
    setTyped("");
    setSaid("");
    setReply("");
    setError("");
  };
  const reset = () => {
    stopListening();
    clearConversation();
  };
  const show = () => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  };
  const close = () => {
    reset();
    dialog.current?.close();
  };

  const open = () => {
    reset();
    show();
    if (canListen()) startListening();
    else field.current?.focus();
  };
  /** An example from the dashboard: goes through the real assistant, but the plan can only be looked at. */
  const practise = (request: string) => {
    reset();
    practice.current = true;
    setPractising(true);
    show();
    send(request);
  };
  /** The keyword was heard. Called from inside the keyword listener, so it mustn't stop that. */
  const wakeUp = () => {
    ear.current?.cancel();
    ear.current = null;
    clearConversation();
    byVoice.current = true;
    setAwake(true);
    setListening(true);
    show();
    chime();
  };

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
    assistantSettings.used();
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
      if (!practice.current && onlyOpensPages(answer.steps)) await finish(answer.steps, mine);
      else if (answer.steps.length) setStage({ at: "plan", steps: answer.steps });
      else {
        // An answer, or a question back: she can reply straight away.
        setStage({ at: "ask" });
        practice.current = false;
        setPractising(false);
        if (!answer.reply) setError("I didn't get an answer to that. Try saying it another way.");
        // Hands-free, a question back is answered out loud too.
        else if (byVoice.current) startListening();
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
    practice.current = false;
    setPractising(false);
    setStage({ at: "ask" });
    setReply("");
    if (canListen()) startListening();
    else field.current?.focus();
  };

  const micTap = () => {
    if (awake) {
      // Hands-free was still collecting: take what it has.
      const soFar = heardNow.current;
      stopListening();
      if (soFar) send(soFar);
    } else if (listening) ear.current?.stop();
    else startListening();
  };

  // The handlers above are made afresh on every render; things that outlive a render call the latest.
  const latest = useRef({ open, practise, wakeUp, send, close });
  latest.current = { open, practise, wakeUp, send, close };
  useEffect(() => {
    assistantPanel.register({ open: () => latest.current.open(), practice: (request) => latest.current.practise(request) });
    return () => assistantPanel.register(null);
  }, []);
  // Leaving the page with the microphone open would leave it listening.
  useEffect(() => () => ear.current?.cancel(), []);
  // A plan is confirmed with Enter or one tap: put the keyboard on "Do it".
  useEffect(() => {
    if (stage.at === "plan") confirmButton.current?.focus();
  }, [stage.at]);

  // ---- hands-free: listen for the keyword whenever nothing else needs the microphone
  const standing = handsFree && visible && !(listening && !awake) && stage.at !== "thinking" && stage.at !== "running";
  useEffect(() => {
    if (!standing) return;
    const listener = wakeListener({
      onAwake: () => latest.current.wakeUp(),
      onHeard(soFar) {
        heardNow.current = soFar;
        setHeard(soFar);
      },
      onRequest: (request) => latest.current.send(request),
      onNothing: () => latest.current.close(),
    });
    const mine = standBy({
      onWords: listener.words,
      onProblem(message) {
        assistantSettings.setHandsFree(false);
        toast(message);
      },
    });
    wake.current = listener;
    standby.current = mine;
    return () => {
      listener.cancel();
      mine.stop();
      if (wake.current === listener) wake.current = null;
      if (standby.current === mine) standby.current = null;
    };
  }, [standing, toast]);
  // A phone that locks its screen stops listening, so keep the screen on while hands-free is on.
  useEffect(() => {
    if (!handsFree || !visible) return;
    let lock: { release(): Promise<void> } | null = null;
    let over = false;
    const screen = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
    screen?.request("screen").then(
      (held) => {
        if (over) void held.release().catch(() => {});
        else lock = held;
      },
      () => {}, // not allowed just now (low battery, for one): listening still works while the screen is on
    );
    return () => {
      over = true;
      void lock?.release().catch(() => {});
    };
  }, [handsFree, visible]);

  const busy = stage.at === "thinking" || stage.at === "running";
  const steps = stage.at === "plan" || stage.at === "running" ? stage.steps : stage.at === "result" ? stage.outcomes.map((o) => o.step) : [];
  const outcomes = stage.at === "running" || stage.at === "result" ? stage.outcomes : [];
  const ready = steps.filter((s) => s.ok).length;

  return (
    <dialog
      ref={dialog}
      className="modal assistant"
      aria-label="Assistant"
      onClose={() => {
        // The browser reports the closing a moment later. If the panel has been opened again by
        // then (another example, or the keyword), that's a new conversation: leave it alone.
        if (!dialog.current?.open) reset();
      }}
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
              <button type="button" className={`assistant-mic${listening ? " on" : ""}`} aria-pressed={listening} aria-label={listening ? "Stop listening" : "Start listening"} onClick={micTap}>
                <Icon name="mic" size={34} />
              </button>
            )}
            <p className={`assistant-status${listening && heard ? "" : " quiet"}`} role="status">
              {listening ? heard || (awake ? "Yes? Go ahead…" : "Listening…") : canListen() ? "Tap the microphone and say what you need" : "Type what you need done"}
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

        {stage.at === "plan" && practising && <p className="notice info">This is a practice run, to show what you'd see. Nothing has been changed or sent.</p>}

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
                      <Icon name="mail" size={16} /> {practising ? "Would send" : "Sends"} an email to {step.emails}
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

        {stage.at === "plan" && practising && (
          <div className="btn-row">
            <button ref={confirmButton} type="button" className="btn primary" onClick={close}>
              Got it
            </button>
            <button type="button" className="btn" onClick={again}>
              Try my own
            </button>
          </div>
        )}
        {stage.at === "plan" && !practising && (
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
