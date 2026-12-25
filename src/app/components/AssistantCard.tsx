import { canListen, examplePrompts, primeChime, WAKE_PHRASE } from "../assistant";
import { assistantPanel, assistantSettings, useAssistantSettings } from "../assistant/settings";
import { useAuth } from "../auth";
import { useAssistantReady } from "../hooks";
import { Icon } from "./basics";

/** Whether the assistant can be offered at all: to the owner, once a key has been set for it. */
function useOffered() {
  const { isOwner } = useAuth();
  return useAssistantReady(isOwner).data === true && isOwner;
}

/**
 * The assistant's place on the owner's home page. Before she has turned it on: one button that
 * does. After: the Ask button, the hands-free switch, and examples to try as practice runs.
 */
export function AssistantCard({ projects, events }: { projects?: { name: string; status: string }[]; events?: { title: string; starts_at: string }[] }) {
  const offered = useOffered();
  const settings = useAssistantSettings();
  if (!offered) return null;

  if (!settings.on) {
    if (settings.hidden) return null;
    return (
      <section className="card assistant-card offer">
        <div>
          <h2>New: tell the portal what you need</h2>
          <p>
            Say something like “put the framing inspection on Friday at 9” and it's set up for you. You see exactly what it's about to do, and nothing happens until you tap to confirm.
          </p>
        </div>
        <div className="btn-row">
          <button type="button" className="btn primary" onClick={assistantSettings.turnOn}>
            <Icon name="mic" size={18} /> Turn on the assistant
          </button>
          <button type="button" className="link-btn" onClick={assistantSettings.hideOffer} title="You can turn it on later from your Account page">
            Not now
          </button>
        </div>
      </section>
    );
  }

  const examples = examplePrompts(projects, events);
  return (
    <section className="card assistant-card">
      <div className="card-head">
        <h2>Assistant</h2>
        <button type="button" className="btn primary" onClick={assistantPanel.open}>
          <Icon name="mic" size={18} /> Ask
        </button>
      </div>
      <p className="muted">Say or type what you need. You'll see what it's about to do, and nothing happens until you confirm.</p>

      {canListen() && (
        <div className="assistant-handsfree">
          <button
            type="button"
            className={`btn${settings.handsFree ? " live" : ""}`}
            aria-pressed={settings.handsFree}
            onClick={() => {
              if (!settings.handsFree) primeChime(); // sound is only allowed to start from a tap
              assistantSettings.setHandsFree(!settings.handsFree);
            }}
          >
            {settings.handsFree ? (
              <>
                <span className="live-dot" aria-hidden="true" /> Listening for “{WAKE_PHRASE}” · Stop
              </>
            ) : (
              "Turn on hands-free"
            )}
          </button>
          <p className="muted small">
            {settings.handsFree
              ? `Say “${WAKE_PHRASE}”, then what you need. Keep the portal open and in front; it stops when you close or reload it.`
              : `Leave it listening while you work: say “${WAKE_PHRASE}”, then what you need. While it's on, your browser's speech service hears what's said near the microphone.`}
          </p>
        </div>
      )}

      <details className="assistant-examples" open={settings.uses < 3}>
        <summary>Things you can say</summary>
        <p className="muted small">Tap one to see what happens. These are practice runs: nothing is changed or sent.</p>
        <ul>
          {examples.map((example) => (
            <li key={example}>
              <button type="button" className="chip" onClick={() => assistantPanel.practice(example)}>
                “{example}”
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

/** The on/off switch, on the Account page: where to find it again after "Not now", and how to turn it off. */
export function AssistantSwitch() {
  const offered = useOffered();
  const settings = useAssistantSettings();
  if (!offered) return null;
  return (
    <section className="card">
      <h2>Voice assistant</h2>
      <p className="muted small">
        {settings.on
          ? "It's on for this device. Use the Ask button at the top of any page (in the bottom bar on a phone), or the card on your home page."
          : "Say or type what you need and the portal sets it up, after you confirm. It's turned on separately on each phone or computer."}
      </p>
      <button type="button" className={settings.on ? "btn" : "btn primary"} onClick={settings.on ? assistantSettings.turnOff : assistantSettings.turnOn}>
        {settings.on ? "Turn the assistant off" : "Turn on the assistant"}
      </button>
    </section>
  );
}
