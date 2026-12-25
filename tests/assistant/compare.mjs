// Compares AI models on the assistant's real job: sends the same sample requests to each model,
// exactly the way the live function does, and shows which got the right plan, how long each took
// and what each costs. Use it to decide which model to set as ASSISTANT_MODEL.
//
//   npm run compare:assistant                               luna against terra, once each
//   npm run compare:assistant -- --runs 3                   each request three times (models vary)
//   npm run compare:assistant -- --models gpt-6-luna,gpt-6.2-sol
//   npm run compare:assistant -- --only 7,12                just those requests
//
// It asks for an OpenAI key without showing or saving it (or reads OPENAI_API_KEY if that's set).
// It costs real money, though not much: about 20 cents for the default run at December 2026 prices.
// Only the made-up portal in compare-cases.mjs is sent to OpenAI, and nothing is changed anywhere:
// the models' proposals are checked and printed, never carried out.
process.env.TZ = "America/Los_Angeles"; // plans are worded in office time wherever this is run

const { TOOLS, tidyCalls } = await import("../../supabase/functions/assistant/tools.ts");
const { instructions } = await import("../../supabase/functions/assistant/prompt.ts");
const { askOpenAI } = await import("../../supabase/functions/assistant/openai.ts");
const { TIMEOUT_MS } = await import("../../supabase/functions/assistant/provider.ts");
const { cases, snapshot, NOW, judge, describe, check } = await import("./compare-cases.mjs");

/** Dollars per million tokens, in and out, from OpenAI's price list in December 2026. */
const PRICES = {
  "gpt-6-luna": [0.1, 0.5],
  "gpt-6.1-terra": [1, 5],
  "gpt-6.2-sol": [2, 10],
  "gpt-6.3-astra": [8, 40],
};

// ---------------------------------------------------------------- what was asked for
const argv = process.argv.slice(2);
const option = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? null : (argv[i + 1] ?? "");
};
const stop = (message) => {
  console.log(message);
  process.exit(1);
};
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("npm run compare:assistant -- [--models a,b] [--runs 3] [--only 7,12]\nSee the top of tests/assistant/compare.mjs.");
  process.exit(0);
}
const models = (option("models") ?? "gpt-6-luna,gpt-6.1-terra").split(",").map((m) => m.trim()).filter(Boolean);
if (!models.length || models.some((m) => !/^[\w.:-]+$/.test(m))) stop("--models takes model names separated by commas, like gpt-6-luna,gpt-6.1-terra");
const runs = Number(option("runs") ?? 1);
if (!Number.isInteger(runs) || runs < 1 || runs > 10) stop("--runs takes a number from 1 to 10");
const only = option("only")?.split(",").map(Number);
if (only && only.some((n) => !Number.isInteger(n) || n < 1 || n > cases.length)) stop(`--only takes request numbers from 1 to ${cases.length}, separated by commas`);
const chosen = cases.map((kase, i) => ({ ...kase, number: i + 1 })).filter((kase) => !only || only.includes(kase.number));

// ---------------------------------------------------------------- the key
/** Reads a line from the keyboard without showing it. */
function askHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) stop("No OpenAI key. Run this in a terminal so it can ask for one, or set OPENAI_API_KEY first.");
  return new Promise((resolve) => {
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    let typed = "";
    const finish = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write("\n");
    };
    const onData = (chunk) => {
      for (const ch of chunk.replace(/\u001b\[[0-9;]*[A-Za-z~]/g, "")) {
        if (ch === "\r" || ch === "\n") {
          finish();
          return resolve(typed.trim());
        }
        if (ch === "\u0003") {
          finish();
          process.exit(1); // Ctrl+C
        }
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else if (ch >= " ") typed += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const key = process.env.OPENAI_API_KEY?.trim() || (await askHidden("Paste your OpenAI API key and press Enter (it isn't shown or saved): "));
if (!key) stop("No key given.");

// ---------------------------------------------------------------- asking a model
const PROMPT = instructions(snapshot, NOW);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const realError = console.error;
console.error = () => {}; // the assistant's code logs failures for the server's log; they're reported below instead

/** Set when going on is pointless (a bad key, no credit). */
let fatal = "";
/** Models OpenAI turned down outright, with the reason. */
const dropped = new Map();

/** One request to one model, the way the live function makes it. Returns what came back and what it cost. */
async function ask(model, kase) {
  const call = { tokensIn: 0, tokensOut: 0, status: 0, error: "" };
  // The assistant's own code makes the request; this only watches it go by, to read the token counts.
  const watched = async (url, init) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const data = await res.clone().json().catch(() => null);
      call.status = res.status;
      call.error = res.ok ? "" : String(data?.error?.message ?? "");
      const noCredit = data?.error?.code === "insufficient_quota";
      if (res.status === 429 && !noCredit && attempt < 4) {
        const wait = Number(res.headers.get("retry-after")) || 15 * attempt;
        console.log(`      (${model}: OpenAI asked to slow down; waiting ${Math.ceil(wait)} seconds)`);
        await sleep(wait * 1000);
        continue;
      }
      if (noCredit) fatal = "The OpenAI account has no credit to spend. Add some under Billing at platform.openai.com, then run this again.";
      call.tokensIn += data?.usage?.input_tokens ?? 0;
      call.tokensOut += data?.usage?.output_tokens ?? 0;
      return res;
    }
  };
  const started = performance.now();
  try {
    const answer = await askOpenAI({ key, model, instructions: PROMPT, turns: [...(kase.earlier ?? []), { from: "owner", text: kase.say }], tools: TOOLS }, watched);
    const actions = tidyCalls(answer.calls);
    const result = { reply: answer.text, actions, steps: check(actions) };
    return { ...call, seconds: (performance.now() - started) / 1000, result, wrong: judge(kase.expect, result) };
  } catch (err) {
    if (call.status === 401 || call.status === 403) fatal ||= `OpenAI didn't accept the key${call.error ? ` (${call.error})` : ""}. Check it was pasted whole, and that it's an API key from platform.openai.com.`;
    else if (call.status === 400 || call.status === 404) dropped.set(model, `OpenAI turned the request down (${call.status})${call.error ? `: ${call.error.replace(/\.$/, "")}` : ""}`);
    const why = call.error || (err instanceof Error ? err.message : String(err));
    return { ...call, seconds: (performance.now() - started) / 1000, result: null, wrong: `no answer: ${why}` };
  }
}

// ---------------------------------------------------------------- the run
const cost = (model, tokensIn, tokensOut) => (PRICES[model] ? (tokensIn * PRICES[model][0] + tokensOut * PRICES[model][1]) / 1e6 : null);
const dollars = (n) => (n === null ? "?" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const cents = (n) => (n === null ? "price not known" : `${(n * 100).toFixed(n < 0.001 ? 3 : 2)} cents`);
const width = Math.max(...models.map((m) => m.length));
const wrap = (text, indent) => text.replace(/\s+/g, " ").replace(new RegExp(`(.{1,${Math.max(40, (process.stdout.columns || 110) - indent - 1)}})(\\s|$)`, "g"), `$1\n${" ".repeat(indent)}`).trimEnd();

{
  const roughIn = (PROMPT.length + JSON.stringify(TOOLS).length) / 3.3;
  const total = models.reduce((sum, m) => sum + (cost(m, roughIn, 300) ?? 0), 0) * chosen.length * runs;
  console.log(`\n${chosen.length} sample requests x ${models.length} models${runs > 1 ? ` x ${runs} runs` : ""}: ${models.join(", ")}`);
  console.log(`Expect it to cost about ${dollars(total)}${models.some((m) => !PRICES[m]) ? " plus the models with no price listed here" : ""}, and to take a few minutes.`);
  console.log("The portal it describes is made up; nothing real is sent and nothing is changed.\n");
}

/** Every answer, by model. */
const tally = new Map(models.map((m) => [m, []]));
/** Requests where the models didn't all do equally well. */
const differed = [];

for (const kase of chosen) {
  console.log(`${String(kase.number).padStart(2)}. "${kase.say}"${kase.earlier ? "   (a follow-up)" : ""}`);
  console.log(`    right answer: ${kase.want}`);
  const live = models.filter((m) => !dropped.has(m));
  // The models are asked side by side; one model's repeat runs go one after another.
  const answers = await Promise.all(
    live.map(async (model) => {
      const mine = [];
      for (let run = 0; run < runs && !fatal && !dropped.has(model); run++) mine.push(await ask(model, kase));
      return mine;
    }),
  );
  if (fatal) break;
  const scores = [];
  live.forEach((model, i) => {
    const mine = answers[i];
    if (dropped.has(model)) return console.log(`    ${model.padEnd(width)}  ${dropped.get(model)}. Leaving this model out.`);
    tally.get(model).push(...mine.map((a) => ({ ...a, number: kase.number })));
    const right = mine.filter((a) => !a.wrong).length;
    scores.push(right);
    const shown = mine.find((a) => a.wrong) ?? mine[0];
    const mark = right === mine.length ? "ok  " : "MISS";
    const count = runs > 1 ? ` ${right}/${mine.length}` : "";
    const indent = 4 + width + 2 + 4 + count.length + 2;
    const lines = shown.wrong ? [`Wrong: ${shown.wrong.replace(/\.$/, "")}.`, ...(shown.result ? [`It answered: ${describe(shown.result)}`] : [])] : [describe(shown.result)];
    console.log(`    ${model.padEnd(width)}  ${mark}${count}  ${lines.map((line) => wrap(line, indent)).join(`\n${" ".repeat(indent)}`)}`);
  });
  if (new Set(scores).size > 1) differed.push(kase.number);
  console.log("");
}
console.error = realError;
if (fatal) stop(`\n${fatal}`);

// ---------------------------------------------------------------- the summary
const scored = models.filter((m) => tally.get(m).length);
if (!scored.length) stop("No model answered, so there is nothing to compare.");
console.log("=".repeat(72));
console.log(`${"".padEnd(width)}  ${"right".padEnd(9)}${"time".padEnd(10)}${"tokens in/out".padEnd(16)}${"per request".padEnd(15)}this run`);
for (const model of scored) {
  const all = tally.get(model);
  const n = all.length;
  const right = all.filter((a) => !a.wrong).length;
  const tokensIn = all.reduce((sum, a) => sum + a.tokensIn, 0);
  const tokensOut = all.reduce((sum, a) => sum + a.tokensOut, 0);
  const seconds = all.reduce((sum, a) => sum + a.seconds, 0) / n;
  const spent = cost(model, tokensIn, tokensOut);
  const each = spent === null ? null : spent / n;
  const tokens = tokensIn ? `${Math.round(tokensIn / n)}/${Math.round(tokensOut / n)}` : "not reported";
  console.log(`${model.padEnd(width)}  ${`${right}/${n}`.padEnd(9)}${`${seconds.toFixed(1)} s`.padEnd(10)}${tokens.padEnd(16)}${(tokensIn ? cents(each) : "?").padEnd(15)}${tokensIn ? dollars(spent) : "?"}`);
}
console.log("=".repeat(72));
for (const [model, why] of dropped) console.log(`${model} was left out: ${why}.`);
for (const model of scored) {
  const missed = [...new Set(tally.get(model).filter((a) => a.wrong).map((a) => a.number))];
  console.log(`${model.padEnd(width)}  ${missed.length ? `missed request${missed.length > 1 ? "s" : ""} ${missed.join(", ")}` : "missed nothing"}`);
}
if (scored.length > 1) console.log(differed.length ? `\nThe models did differently on: ${differed.join(", ")}. Those are the ones to read above.` : "\nThe models did equally well on every request.");
console.log(`
Costs are at list price for the tokens each request used; a real request costs more or less with
the size of her calendar. A "MISS" is worth reading before counting it: some are judgment calls.${runs === 1 ? "\nWith one run each, a difference of a request or two can be chance: --runs 3 shows how steady each is." : ""}
To use a model:  npx supabase secrets set ASSISTANT_MODEL=<its name>`);
