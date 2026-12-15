// Demo Replay: the judges' zero-key tour of the work loop. When it is on, the runtime's
// model calls are answered by a fixed script (replay.js, page-side; the runtime itself
// stays untouched), so a visitor without an API key can watch the loop run, in two
// visitor messages, because a hired site takes at most one call per message:
//
//   1. queue a task; Builder drafts a release card; the front desk sends it to the hired
//      Reviewer ("Review this card: <card>", after the visitor allows the consent card);
//      the page verifies it with the Reviewer's own code and gets a send-back.
//   2. The visitor says there is no benchmark, so Builder drops the speed claim; the
//      Reviewer looks again; the page verifies it again and gets a pass; Publisher writes
//      the note; the demo job is dispatched after the visitor confirms, with a receipt
//      naming the Reviewer, its rules version and the card's hash.
//
// Only the model is scripted: ours and the hired Reviewer's, which runs in this browser on
// our router. Every action still runs for real. The Reviewer's review tool runs on the
// Reviewer's own bridge, and the verdict that counts comes from the page's direct call to
// that bridge (App.page.verifyCard), never from a script. Replay does not run the Recruiter
// branch: what a third-party search site finds today cannot be scripted honestly.
//
// Every consent card and confirmation dialog waits for the visitor. Only in kiosk mode
// (?kiosk=1, for unattended booth recordings) does the replay bar offer "Auto-confirm",
// off even then; ticked, it presses Allow on the Reviewer's consent card and the confirm
// button of the page's dialogs after a short look, during a Replay run only.
//
// Turn it on with the Demo Replay button in the intro, or with ?replay=1 in the address,
// which also starts the default run. A one-click preset (script.js) queued while Replay is
// on runs through the same loop.
import { App } from "./script.js";
import { AssistantMount } from "./site.js";
import { Hiring, HiringBoard } from "./hiring.js";

/**
 * Drives the scripted demo and stands in for the model while it runs.
 *
 * A linked partner network runs on the caller's router but builds its own LLM client,
 * so patching engine.top.llm alone would let a hired site's calls reach the real
 * provider. Replay therefore patches chat on the client's prototype, which covers every
 * client of that class, this site's agents and hired partners alike, and restores it
 * when Replay stops. The script's arguments are worked out from the tool results as they
 * arrive, so ids, queue versions, cards and verdicts are always the real ones.
 */
export class DemoReplay {
  /**
   * Pause between scripted model replies, so the run is watchable.
   */
  static PACE = 380;

  /**
   * Pause between the two visitor messages of a run.
   */
  static BETWEEN_MESSAGES_MS = 1200;

  /**
   * How long Auto-confirm lets a card or dialog show before it presses the button.
   */
  static AUTO_CONFIRM_MS = 900;

  /**
   * How long a run waits for the hiring board's load-time interviews, which refresh the
   * Reviewer's rules version, before it starts anyway.
   */
  static INTERVIEW_WAIT_MS = 10000;

  /**
   * The task the default run queues when the queue has no open task.
   */
  static HERO = {title: "Add a dark mode toggle to settings", assignee: "builder", priority: "normal"};

  /**
   * The plain claim Builder writes for the dark mode card once the visitor says there is
   * no benchmark: it needs no source, so the Review Desk passes it.
   */
  static PLAIN_CLAIM = "one switch in settings";

  /**
   * The request the Recruiter note puts in the chat box. It needs a real model.
   */
  static RECRUITER_REQUEST = "Ask the Recruiter to find a site that can review release cards.";

  /**
   * What the scripted model says for every call once the visitor turned Replay off
   * mid-run, so the turn ends without another tool call.
   */
  static STOPPED = "Demo Replay was turned off, so this scripted run stops here. Nothing else was sent.";

  /**
   * The booted runtime engine, or null when the assistant did not load.
   */
  static engine = null;

  /**
   * Whether Replay is on. site.js's AssistantMount.replaying() reads it and busy, so a
   * Replay call uses none of a contractor's budget.
   */
  static enabled = false;

  /**
   * Whether a scripted run is on its way through the loop.
   */
  static busy = false;

  /**
   * Whether the visitor turned Replay off during a run: every later model call gets
   * STOPPED, and the real model comes back when the turn ends.
   */
  static stopping = false;

  /**
   * The chat method to restore when Replay is turned off, and the prototype it was
   * taken from.
   */
  static originalChat = null;
  static patchedProto = null;

  /**
   * Whether Auto-confirm is ticked (kiosk mode only).
   */
  static autoConfirmEnabled = false;

  /**
   * Whether the page was opened in kiosk mode (?kiosk=1), the only mode that offers
   * the Auto-confirm checkbox. Set by start().
   */
  static kiosk = false;

  /**
   * The page state the script reads and keeps fresh from tool results, for one run
   * (both messages).
   */
  static state = null;

  /**
   * The script of the current message: one queue of steps per agent. A step is {tool,
   * arguments, when, brief, to} for a tool call or {text} for the final answer;
   * arguments, when and text may be functions of the state (arguments also gets the
   * model request). brief(state) gives the steps of the agent the call goes to (to).
   */
  static script = null;

  /**
   * The tool calls the script made in this run, by call id: {tool, args}, so each
   * result is read for what it answers.
   */
  static calls = new Map();

  /**
   * The tool result messages the script has already folded into the state.
   */
  static seenResults = new Set();

  /**
   * The interval that presses Auto-confirm's buttons during a kiosk run, or null.
   */
  static watcher = null;

  /**
   * Boot the replay controls: the bar in the intro, the preset listener, and the
   * automatic run when the address asks for it (?replay=1).
   */
  static start() {
    if (typeof document === "undefined" || !document.querySelector("#replay-bar")) {
      return;
    }
    DemoReplay.kiosk = new URLSearchParams(location.search).get("kiosk") === "1";
    DemoReplay.renderBar();
    document.addEventListener("opc:preset", DemoReplay.onPreset);
    if (!AssistantMount.engine) {
      DemoReplay.hint("The assistant could not load, so the scripted replay is unavailable. The page itself still works.");
      return;
    }
    DemoReplay.engine = AssistantMount.engine;
    if (new URLSearchParams(location.search).get("replay") === "1") {
      setTimeout(async () => {
        await DemoReplay.turnOn();
        DemoReplay.run({jobName: "Demo Replay", ensureTask: DemoReplay.HERO, preset: null});
      }, 800);
    }
  }

  /**
   * Fill the replay bar in the intro with its toggle next to the live-AI link and the hint,
   * plus the Auto-confirm checkbox in kiosk mode only.
   */
  static renderBar() {
    const bar = document.querySelector("#replay-bar");
    if (!bar || bar.querySelector("#demo-replay-toggle")) {
      return;
    }
    let actions = bar.querySelector(".replay-actions");
    if (!actions) {
      actions = App.element("div", undefined, "replay-actions");
      bar.append(actions);
    }
    const button = App.button("▶ Demo Replay", "Run the scripted demo replay, no API key needed",
      DemoReplay.onToggle);
    button.id = "demo-replay-toggle";
    const hint = App.element("span",
      "Live runs DeepSeek (no key). Replay scripts the model only: Review Desk sends back its unproven speed claim → Builder drops the claim → passes & dispatches (Reviewer's own code).",
      "replay-hint");
    actions.append(button);
    if (DemoReplay.kiosk) {
      bar.append(DemoReplay.autoConfirmToggle());
    }
    bar.append(hint);
    DemoReplay.bindTryLive();
  }

  /**
   * Enhance the static "Try live (no key)" anchor: turn off Replay if active, scroll
   * smoothly to #assistant, focus #ns-input without interrupting scroll, and spotlight
   * the assistant card once.
   */
  static bindTryLive() {
    const cta = document.querySelector("#try-live-cta");
    if (!cta || cta.dataset.bound) {
      return;
    }
    cta.dataset.bound = "1";
    cta.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const section = document.querySelector("#assistant");
      if (!section) {
        return;
      }
      event.preventDefault();
      if (typeof DemoReplay.turnOff === "function") {
        DemoReplay.turnOff();
      }
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      section.scrollIntoView({behavior: reduced ? "auto" : "smooth", block: "start"});
      history.replaceState(null, "", "#assistant");
      const input = document.querySelector("#ns-input");
      if (input) {
        input.focus({preventScroll: true});
      }
      const card = section.querySelector(".assistant-card");
      if (card) {
        clearTimeout(DemoReplay._spotTimer);
        card.classList.remove("is-spotlight");
        void card.offsetWidth;
        card.classList.add("is-spotlight");
        const clear = () => {
          clearTimeout(DemoReplay._spotTimer);
          card.classList.remove("is-spotlight");
        };
        card.addEventListener("animationend", clear, {once: true});
        DemoReplay._spotTimer = window.setTimeout(clear, 1300);
      }
    });
  }

  /**
   * The replay bar's "Auto-confirm" checkbox, off by default. Ticked, a Replay run
   * presses Allow on the Reviewer's consent card and confirms the page's dialogs itself,
   * for unattended demos; unticked, the visitor answers every one.
   *
   * :return: The label element holding the checkbox.
   */
  static autoConfirmToggle() {
    const label = App.element("label", undefined, "replay-auto");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "replay-auto-confirm";
    box.addEventListener("change", () => {
      DemoReplay.autoConfirmEnabled = box.checked;
    });
    label.append(box, document.createTextNode("Auto-confirm cards and dialogs (unattended demos)"));
    return label;
  }

  /**
   * Replace the hint text in the replay bar, and drop the Recruiter note.
   *
   * :param text: The new hint.
   */
  static hint(text) {
    const hint = document.querySelector("#replay-bar .replay-hint");
    if (hint) {
      hint.textContent = text;
    }
    document.querySelector("#replay-bar .replay-next")?.remove();
  }

  /**
   * Show the Recruiter note under the replay bar's hint, after a run: the branch needs a
   * real model, and its button puts the request in the chat box without sending it.
   */
  static showRecruiterNote() {
    const bar = document.querySelector("#replay-bar");
    if (!bar || bar.querySelector(".replay-next")) {
      return;
    }
    const note = App.element("p", "The Recruiter branch needs a real model: ", "replay-next");
    const button = App.button("Put the request in the chat",
      "Turn Replay off and put the Recruiter request in the chat box. You press Send.",
      DemoReplay.prepareRecruiter);
    button.id = "replay-recruiter";
    note.append(button);
    bar.append(note);
  }

  /**
   * Set up the Recruiter branch for the real model: turn Replay off, so the request
   * cannot meet the script, and put the request in the chat box with focus, unsent. The
   * visitor sends it: a real search on a third-party site costs real calls, so the click
   * that spends them is theirs, on the chat's own Send button.
   */
  static prepareRecruiter() {
    DemoReplay.turnOff();
    const input = document.querySelector("#ns-input");
    if (!input) {
      return;
    }
    input.value = DemoReplay.RECRUITER_REQUEST;
    input.dispatchEvent(new Event("input", {bubbles: true}));
    input.scrollIntoView({block: "center"});
    input.focus();
    DemoReplay.hint("Replay is off. The Recruiter request is in the chat box: press Send to run it on the real model. You allow the call to the Recruiter's site first.");
  }

  /**
   * Answer the replay button: turn Replay on and run the default tour, or turn it off,
   * which also stops a run on its way.
   */
  static async onToggle() {
    if (!DemoReplay.enabled) {
      await DemoReplay.turnOn();
      DemoReplay.run({jobName: "Demo Replay", ensureTask: DemoReplay.HERO, preset: null});
      return;
    }
    DemoReplay.turnOff();
  }

  /**
   * Turn Replay on: stand in for the model, and say so on the page.
   */
  static async turnOn() {
    if (DemoReplay.enabled) {
      return;
    }
    DemoReplay.enabled = true;
    DemoReplay.patchModel();
    DemoReplay.markUI();
  }

  /**
   * Turn Replay off and give the real model back. A run on its way stops: open cards and
   * dialogs are declined (declining never sends or changes anything), every later model
   * call of the turn gets STOPPED, and the real model returns when the turn ends.
   * Without a run, it returns at once.
   */
  static turnOff() {
    if (!DemoReplay.enabled) {
      return;
    }
    DemoReplay.enabled = false;
    if (DemoReplay.busy) {
      DemoReplay.stopping = true;
      for (const button of document.querySelectorAll("dialog.assistant-review[open] .assistant-decline, #ns-msgs .ns-consent .ns-consent-actions button[data-d='decline']")) {
        button.click();
      }
    } else {
      DemoReplay.unpatchModel();
    }
    const button = document.querySelector("#demo-replay-toggle");
    if (button) {
      button.classList.remove("on");
      button.textContent = "▶ Demo Replay";
    }
    const status = document.querySelector("#assistant-status");
    if (status) {
      status.textContent = DemoReplay.needsKeyNote()
        ? "Assistant needs your AI provider key. Add it in AI model settings below. Demo Replay is off."
        : "Assistant connected to this page. Demo Replay is off.";
      status.classList.toggle("status-quiet", !DemoReplay.needsKeyNote());
    }
    const badge = document.querySelector("#agent-app .ns-llmbadge");
    if (badge && DemoReplay.needsKeyNote()) {
      // A visitor with a real key keeps the runtime's own badge.
      badge.className = "ns-llmbadge error";
      badge.textContent = "API key required";
    }
    DemoReplay.hint(DemoReplay.busy
      ? "Replay is off: this run stops now, and the chat uses the real model after it."
      : "Replay is off: the chat uses the real model again.");
  }

  /**
   * Tell whether the chat would need the visitor's key with Replay off. This is the
   * same test as site.js's needsKey().
   *
   * :return: True when the site uses a real model, does not pay for it, and has no key.
   */
  static needsKeyNote() {
    const engine = DemoReplay.engine;
    return !!engine && !engine.mockLLM && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * Point every LLM client at the scripted model, by replacing chat on the prototype
   * of the runtime's client. That covers this site's agents and the clients the
   * runtime builds for linked partner networks, so no call reaches a provider while
   * Replay is on. Done again on each run, in case the visitor re-applied their
   * settings and the runtime built a client of another class.
   */
  static patchModel() {
    const client = DemoReplay.engine?.top?.llm;
    if (!client) {
      return;
    }
    const proto = Object.getPrototypeOf(client);
    if (DemoReplay.patchedProto === proto) {
      return;
    }
    DemoReplay.unpatchModel();
    DemoReplay.patchedProto = proto;
    DemoReplay.originalChat = Object.prototype.hasOwnProperty.call(proto, "chat") ? proto.chat : null;
    proto.chat = function scriptedChat(request) {
      return DemoReplay.scriptedChat(request);
    };
  }

  /**
   * Give the real chat method back to the prototype patchModel() replaced it on.
   */
  static unpatchModel() {
    const proto = DemoReplay.patchedProto;
    if (!proto) {
      return;
    }
    if (DemoReplay.originalChat) {
      proto.chat = DemoReplay.originalChat;
    } else {
      delete proto.chat;
    }
    DemoReplay.patchedProto = null;
    DemoReplay.originalChat = null;
  }

  /**
   * In kiosk mode, while a run goes and Auto-confirm is ticked, press the confirm button
   * of the page's dialog (verify and dispatch) and Allow on the hired Reviewer's consent
   * card, each after it has shown for AUTO_CONFIRM_MS. Nothing outside kiosk mode.
   *
   * :return: The interval, or null outside kiosk mode.
   */
  static watchToConfirm() {
    if (!DemoReplay.kiosk) {
      return null;
    }
    const shown = new Map();
    return setInterval(() => {
      if (!DemoReplay.autoConfirmEnabled || !DemoReplay.busy || DemoReplay.stopping) {
        shown.clear();
        return;
      }
      const buttons = [];
      const confirm = document.querySelector("dialog.assistant-review[open] .assistant-confirm");
      if (confirm) {
        buttons.push(confirm);
      }
      const reviewer = Hiring.contractor("reviewer");
      const host = reviewer === null ? null : new URL(reviewer.origin).host;
      for (const card of document.querySelectorAll("#ns-msgs .ns-consent")) {
        const allow = card.querySelector(".ns-consent-actions button[data-d='allow']");
        const sub = card.querySelector(".ns-consent-sub")?.textContent || "";
        // The card's subtitle is "host · …": compare the whole host, so the hired
        // review.example.com does not also match review.example.com.evil.test.
        if (allow && host !== null && sub.split(" · ")[0].trim() === host) {
          buttons.push(allow);
        }
      }
      const now = Date.now();
      for (const button of buttons) {
        if (!shown.has(button)) {
          shown.set(button, now);
        } else if (now - shown.get(button) >= DemoReplay.AUTO_CONFIRM_MS && button.isConnected) {
          shown.delete(button);
          button.click();
        }
      }
    }, 150);
  }

  /**
   * Mark the page as running the scripted tour: the replay button, the assistant
   * status line and the runtime's model badge, which would otherwise keep asking for
   * a key the script never uses.
   */
  static markUI() {
    const button = document.querySelector("#demo-replay-toggle");
    if (button) {
      button.classList.add("on");
      button.textContent = "Replay on: scripted model";
    }
    const status = document.querySelector("#assistant-status");
    if (status) {
      status.textContent = "Demo Replay is on: model replies come from a fixed script, no key used. Every action runs for real, the Reviewer's verdict comes from its own code, and you allow each call and confirm each dialog. Turn Replay off to use the real model.";
      status.classList.remove("status-quiet");
    }
    const badge = document.querySelector("#agent-app .ns-llmbadge");
    if (badge) {
      badge.className = "ns-llmbadge real";
      badge.textContent = "Demo Replay: scripted model";
      badge.title = "Demo Replay answers model calls from a fixed script. No key is used and nothing reaches a provider.";
    }
    const settings = document.querySelector("#agent-app .ns-settings");
    if (settings) {
      settings.removeAttribute("open");
    }
    DemoReplay.hint("Replay is on. Allow the call to the Reviewer and confirm each dialog when it asks. Press the button again to stop.");
  }

  /**
   * Run one scripted tour in two visitor messages: the first drafts the cards, has the
   * Reviewer look at the first one and verifies every card; the second, sent only when
   * the first got its verdicts, fixes what was sent back, reviews and verifies again,
   * has Publisher write the note and dispatches the demo job.
   *
   * :param plan: jobName; ensureTask, the task to queue when no task is open; preset,
   *   the preset's name when a preset started the run, else null.
   */
  static async run(plan) {
    if (!DemoReplay.enabled || DemoReplay.busy || !DemoReplay.engine) {
      return;
    }
    const reviewer = Hiring.contractor("reviewer");
    if (reviewer === null || reviewer.tier !== "qualified") {
      DemoReplay.hint("Replay needs a qualified Reviewer. Hire the Review Desk on the hiring board, then run it again.");
      return;
    }
    DemoReplay.busy = true;
    DemoReplay.stopping = false;
    DemoReplay.patchModel();
    DemoReplay.state = DemoReplay.stateFromPage();
    DemoReplay.calls = new Map();
    DemoReplay.watcher = DemoReplay.watchToConfirm();
    let finished = false;
    try {
      // The load-time interview refreshes the Reviewer's rules version, which the
      // dispatch gate compares with each verdict's.
      await Promise.race([HiringBoard.ready,
        new Promise((resolve) => setTimeout(resolve, DemoReplay.INTERVIEW_WAIT_MS))]);
      if (DemoReplay.stopping) {
        DemoReplay.hint("Replay stopped. Nothing was sent.");
        return;
      }
      DemoReplay.hint("Message 1 of 2: Builder drafts the card and the Reviewer checks it. Allow the call, then confirm the verify dialog.");
      await DemoReplay.turn(DemoReplay.firstMessage(plan), DemoReplay.draftScript(plan));
      if (!DemoReplay.readyForSecond()) {
        DemoReplay.hint(DemoReplay.stopping
          ? "Replay stopped. Nothing else was sent."
          : "Replay stopped after message 1: the chat says why. Run it again any time.");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, DemoReplay.BETWEEN_MESSAGES_MS));
      if (DemoReplay.stopping) {
        DemoReplay.hint("Replay stopped. Nothing else was sent.");
        return;
      }
      DemoReplay.hint("Message 2 of 2: Builder fixes the card, the Reviewer checks it again, then you confirm the dispatch.");
      const second = DemoReplay.secondMessage(plan);
      // The second answer reports the second message's verdicts only.
      DemoReplay.state.verifies = {};
      await DemoReplay.turn(second, DemoReplay.fixScript(plan));
      finished = !DemoReplay.stopping;
      DemoReplay.hint(DemoReplay.stopping
        ? "Replay stopped. Nothing else was sent."
        : "Replay finished. Run it again any time, or queue a preset while Replay is on.");
    } catch (error) {
      DemoReplay.bubble("bot", `⚠️ ${error.message || error}`);
      DemoReplay.hint("The scripted run hit an error. Run it again; if the queue looks odd, reload the page first.");
    } finally {
      clearInterval(DemoReplay.watcher);
      DemoReplay.watcher = null;
      // No steps outlive the run: a message the visitor types later, or a run that
      // failed halfway, never picks up a leftover step.
      DemoReplay.script = null;
      DemoReplay.busy = false;
      DemoReplay.stopping = false;
      if (!DemoReplay.enabled) {
        // Turned off during the run: the turn has ended, so the real model can return.
        DemoReplay.unpatchModel();
      }
    }
    if (finished) {
      DemoReplay.showRecruiterNote();
    }
  }

  /**
   * Send one visitor message through the runtime with its script, showing the message
   * and the answer in the page's chat.
   *
   * :param message: The visitor message.
   * :param script: The message's script, one step queue per agent.
   * :return: A promise of the answer's text.
   * :raises Error: When the turn fails.
   */
  static async turn(message, script) {
    DemoReplay.script = script;
    DemoReplay.seenResults = new Set();
    DemoReplay.bubble("user", message);
    const statusLine = DemoReplay.statusLine();
    try {
      let result = null;
      for await (const event of DemoReplay.engine.streamTurn(message)) {
        DemoReplay.showProgress(event, statusLine);
        if (event.type === "turn.completed") {
          result = event.result;
        } else if (event.type === "turn.failed") {
          throw new Error(event.error || "The scripted run failed.");
        }
      }
      const text = result ? result.text : "The run ended without an answer.";
      DemoReplay.bubble("bot", text);
      return text;
    } finally {
      statusLine?.remove();
    }
  }

  /**
   * Tell whether the first message ended where the second can carry on: not stopped,
   * the Reviewer answered, and every card got a verdict from the page's direct verify.
   *
   * :return: True when the second message should be sent.
   */
  static readyForSecond() {
    const state = DemoReplay.state;
    if (DemoReplay.stopping || !DemoReplay.enabled || !state.reviewerAnswered) {
      return false;
    }
    const verdicts = Object.values(state.verifies);
    return verdicts.length > 0 && verdicts.every((result) => result.ok === true);
  }

  /**
   * The first visitor message of a run.
   *
   * :param plan: The run's plan.
   * :return: The message.
   */
  static firstMessage(plan) {
    if (plan.preset) {
      return `Run the ${plan.preset} loop: have Builder draft a release card for each open task, send the first card to the hired Reviewer, then verify every card on this page.`;
    }
    return "Run the demo replay: queue a small task, have Builder draft its release card, send the card to the hired Reviewer, then verify the verdict on this page.";
  }

  /**
   * The second visitor message of a run. For a sent-back claim it says there is no
   * benchmark, so the claim goes rather than a made-up link.
   *
   * :param plan: The run's plan.
   * :return: The message.
   */
  static secondMessage(plan) {
    const sentBack = Object.values(DemoReplay.state.verifies).some((result) => result.review?.verdict === "send_back");
    const fix = sentBack
      ? "Fix what the Reviewer sent back: there is no benchmark, so drop the speed claim. Have the Reviewer check it again and verify it. "
      : "";
    return `${fix}Have Publisher write the note, then dispatch the queue as a demo job named "${plan.jobName}".`;
  }

  /**
   * Queue a preset's story: with Replay on, walk every open task through the loop and
   * dispatch the queue under the preset's name. Without Replay, the tasks simply stay
   * queued for the visitor to work by hand.
   *
   * :param event: The opc:preset event with the preset in its detail.
   */
  static onPreset(event) {
    const preset = event.detail?.preset;
    if (!preset || !DemoReplay.enabled || DemoReplay.busy) {
      return;
    }
    DemoReplay.run({jobName: preset.name, ensureTask: null, preset: preset.name});
  }

  /**
   * Add one message to the page's chat.
   *
   * :param role: "user" or "bot".
   * :param text: The message.
   * :return: The new message element.
   */
  static bubble(role, text) {
    const node = App.element("div", text, `ns-msg ${role}`);
    document.querySelector("#agent-app #ns-msgs")?.append(node);
    return node;
  }

  /**
   * Show one transient status line while the agents work, in the runtime's own style.
   *
   * :return: The status element, or null when the chat is not mounted.
   */
  static statusLine() {
    const msgs = document.querySelector("#agent-app #ns-msgs");
    if (!msgs) {
      return null;
    }
    const node = App.element("div", undefined, "ns-msg bot ns-turn-status");
    node.setAttribute("role", "status");
    node.setAttribute("aria-live", "polite");
    node.setAttribute("aria-atomic", "true");
    const spinner = App.element("span", undefined, "ns-turn-status-spinner");
    spinner.setAttribute("aria-hidden", "true");
    const text = App.element("span", "The fleet is working…", "ns-turn-status-text");
    node.append(spinner, text);
    msgs.append(node);
    return node;
  }

  /**
   * Keep the status line current with what the agents and tools are doing.
   *
   * :param event: One event of the turn's execution stream.
   * :param statusLine: The status element, or null.
   */
  static showProgress(event, statusLine) {
    const text = statusLine?.querySelector(".ns-turn-status-text");
    if (!text) {
      return;
    }
    if (event.type === "agent.started") {
      text.textContent = `${event.source?.agent || "an agent"} is working…`;
    } else if (event.type === "tool.started") {
      text.textContent = `calling ${event.tool?.name || "a tool"}…`;
    } else if (event.type === "tool.completed") {
      text.textContent = `${event.tool?.name || "the tool"} done.`;
    } else if (event.type === "tool.failed") {
      text.textContent = `${event.tool?.name || "the tool"} was refused.`;
    }
  }

  /**
   * Read the page's state into what the script works from.
   *
   * :return: The run's state.
   */
  static stateFromPage() {
    const snapshot = App.page ? App.page.getState() : {queue: {version: 0, items: []}};
    return {
      version: snapshot.queue.version,
      items: snapshot.queue.items,
      job: null,
      metrics: null,
      hero: null,
      declined: false,
      lastResult: {},
      reviewerAnswered: false,
      reviewerReply: "",
      partnerReview: null,
      verifies: {},
      blocked: [],
      note: "",
    };
  }

  /**
   * The open tasks in the state's queue: those not done yet.
   *
   * :param state: The script's state.
   * :return: The open task lines.
   */
  static openTasks(state) {
    return state.items.filter((task) => task.status !== "done");
  }

  /**
   * Lay out the first message's script: read the queue, queue the default task when
   * nothing is open, have Builder draft a card for each open task (the first one with a
   * claim the Reviewer will send back), send the first card to the Reviewer, and when it
   * answered, verify every card on the page.
   *
   * :param plan: The run's plan.
   * :return: The script.
   */
  static draftScript(plan) {
    const front = [
      {tool: "website_get_fleet_state", arguments: {}},
      {
        when: (s) => !!plan.ensureTask && DemoReplay.openTasks(s).length === 0,
        tool: "website_queue_task",
        arguments: () => ({...plan.ensureTask}),
      },
      {gen: (s) => DemoReplay.draftSteps(s)},
      {tool: "website_get_fleet_state", arguments: {}},
      ...DemoReplay.reviewSteps(),
      {gen: (s) => DemoReplay.verifySteps(s)},
      {text: (s) => DemoReplay.firstSummary(s)},
    ];
    return {front, release_builder: [], publisher_agent: [], reviewer: []};
  }

  /**
   * Lay out the second message's script: read the queue, have Builder fix each card
   * that was sent back by dropping the unproven claim, send the first card to the
   * Reviewer again, verify what still needs it, have Publisher write the note, and
   * dispatch the demo job.
   *
   * :param plan: The run's plan.
   * :return: The script.
   */
  static fixScript(plan) {
    const answered = (s) => s.reviewerAnswered;
    const front = [
      {tool: "website_get_fleet_state", arguments: {}},
      {gen: (s) => DemoReplay.fixSteps(s)},
      {tool: "website_get_fleet_state", arguments: {}},
      ...DemoReplay.reviewSteps(),
      {gen: (s) => DemoReplay.verifySteps(s)},
      {
        when: (s) => answered(s) && DemoReplay.heroLine(s)?.review?.verdict === "pass",
        tool: "publisher_agent",
        to: "publisher_agent",
        arguments: (s) => ({request: `Write a short release note for ${s.hero} from its passed card: ${DemoReplay.heroLine(s).card}`}),
        brief: () => [
          {tool: "website_get_fleet_state", arguments: {}},
          {text: (s) => DemoReplay.publisherNote(s)},
        ],
      },
      {when: answered, tool: "website_get_fleet_metrics", arguments: {}},
      {when: answered, tool: "website_get_fleet_state", arguments: {}},
      {
        when: answered,
        tool: "website_submit_demo_job",
        arguments: (s) => ({jobName: plan.jobName, expectedVersion: s.version}),
      },
      {text: (s) => DemoReplay.secondSummary(s, plan)},
    ];
    return {front, release_builder: [], publisher_agent: [], reviewer: []};
  }

  /**
   * The front desk's steps that ask the Reviewer about the first open task's card, word
   * for word from the queue it just read, and, when the call got no answer, read the
   * hiring state to tell a budget block from a decline.
   *
   * :return: The steps.
   */
  static reviewSteps() {
    return [
      {
        tool: "reviewer",
        to: "reviewer",
        arguments: (s) => {
          s.reviewerAnswered = false;
          s.reviewerReply = "";
          s.partnerReview = null;
          const hero = DemoReplay.heroLine(s);
          return {request: `Review this card: ${hero ? hero.card : ""}`};
        },
        brief: () => [
          {
            tool: "website_review_release_card",
            arguments: (s, request) => ({card: DemoReplay.cardFromRequest(request)}),
          },
          {text: (s) => DemoReplay.reviewerText(s)},
        ],
      },
      {when: (s) => !s.reviewerAnswered, tool: "website_get_hiring_state", arguments: {}},
    ];
  }

  /**
   * Plan Builder's drafts for the first message: start each queued task and have Builder
   * save its card. The first open task is the one the run follows: its card makes a
   * measured claim with no source, which the Review Desk's rule R3 sends back.
   *
   * :param state: The script's state, fresh from the queue read.
   * :return: The front desk's steps.
   */
  static draftSteps(state) {
    const steps = [];
    DemoReplay.openTasks(state).forEach((task, index) => {
      const card = DemoReplay.draftCard(task, index === 0);
      if (index === 0) {
        state.hero = task.id;
      }
      if (task.status === "queued") {
        steps.push({tool: "website_set_task_status", arguments: (s) => (
          {taskId: task.id, status: "running", expectedVersion: s.version})});
      }
      const claim = card.split(" | ")[1].replace(/^Claim: /, "");
      steps.push({
        tool: "release_builder",
        to: "release_builder",
        arguments: {request: `Write the release card for ${task.id} "${task.title}". Claim: ${claim}. No source link yet.`},
        brief: () => DemoReplay.builderSteps(task.id, card),
      });
    });
    return steps;
  }

  /**
   * Plan Builder's fixes for the second message: each open task whose card the page's
   * verify sent back gets a fixed card, from the findings in the queue and the visitor's
   * word that there is no benchmark.
   *
   * :param state: The script's state, fresh from the queue read.
   * :return: The front desk's steps.
   */
  static fixSteps(state) {
    const steps = [];
    for (const task of DemoReplay.openTasks(state)) {
      if (task.review?.verdict !== "send_back") {
        continue;
      }
      const findings = task.review.findings.map((finding) => `${finding.id}: ${finding.message}`).join(" ");
      steps.push({
        tool: "release_builder",
        to: "release_builder",
        arguments: {request: `Fix the release card for ${task.id}: ${task.card}. Findings: ${findings} The visitor says there is no benchmark: drop the measured claim and keep Source: none.`},
        brief: () => DemoReplay.builderSteps(task.id, DemoReplay.fixedCard(task.card, task.review.findings)),
      });
    }
    return steps;
  }

  /**
   * Plan the verify calls: every open task with a card, the one the run follows first,
   * once the Reviewer answered.
   *
   * :param state: The script's state.
   * :return: The front desk's steps.
   */
  static verifySteps(state) {
    if (!state.reviewerAnswered) {
      return [];
    }
    const tasks = DemoReplay.openTasks(state).filter((task) => task.card);
    tasks.sort((a, b) => (a.id === state.hero ? -1 : b.id === state.hero ? 1 : 0));
    return tasks.map((task) => ({tool: "website_verify_release_card", arguments: {taskId: task.id}}));
  }

  /**
   * Builder's steps for one card: save it, then report what the page kept.
   *
   * :param taskId: The task.
   * :param card: The card to save.
   * :return: Builder's steps.
   */
  static builderSteps(taskId, card) {
    return [
      {tool: "website_save_release_card", arguments: {taskId: taskId, card: card}},
      {text: (s) => {
        const saved = s.lastResult.save_release_card;
        return saved && saved.ok === true
          ? `${taskId}: saved the card "${saved.task.card}".`
          : `${taskId}: the page refused the card${saved?.reason ? `: ${saved.reason}` : ""}.`;
      }},
    ];
  }

  /**
   * Draft one task's card: a title, one claim and "Source: none". The task the run
   * follows claims a measured speed-up; the others make a plain claim.
   *
   * :param task: The task line.
   * :param followed: True for the task the run follows.
   * :return: The card, at most App.MAX_CARD characters.
   */
  static draftCard(task, followed) {
    if (followed && /dark mode/i.test(task.title)) {
      return "Dark mode ships | Claim: pages load 2x faster | Source: none";
    }
    const claim = followed ? "done 2x faster than planned" : "ready for this release";
    const tail = ` | Claim: ${claim} | Source: none`;
    const title = task.title.replace(/\s*\|\s*/g, " ").slice(0, App.MAX_CARD - tail.length).trim();
    return `${title}${tail}`;
  }

  /**
   * Fix a card from the Reviewer's findings: a measured claim without its source (R3)
   * is dropped, since the visitor has no benchmark. The dark mode card gets PLAIN_CLAIM,
   * any other card a claim with no number in it. Findings Builder has no fix for leave
   * the card as it is.
   *
   * :param card: The card that was sent back.
   * :param findings: The findings from the page's verify.
   * :return: The fixed card.
   */
  static fixedCard(card, findings) {
    if (!findings.some((finding) => finding.id === "R3")) {
      return card;
    }
    const claim = /^Dark mode ships \|/.test(card) ? DemoReplay.PLAIN_CLAIM : "ready for this release";
    return card.replace(/\| Claim: .*? \| Source: .*$/, `| Claim: ${claim} | Source: none`);
  }

  /**
   * The line of the task the run follows, from the state's queue.
   *
   * :param state: The script's state.
   * :return: The task line, or undefined.
   */
  static heroLine(state) {
    return state.items.find((task) => task.id === state.hero);
  }

  /**
   * Take the card out of the Reviewer's request, which has no chat history: everything
   * after "Review this card:", as the Review Desk's instructions read it.
   *
   * :param request: The partner model request.
   * :return: The card.
   */
  static cardFromRequest(request) {
    const asked = (request.messages || []).filter((m) => m.role === "user").map((m) => String(m.content || "")).join("\n");
    const match = asked.match(/Review this card:\s*(.+)/);
    return (match ? match[1] : asked).trim();
  }

  /**
   * The Reviewer's scripted reply, written only from its own review tool's result on its
   * own bridge: the verdict, each finding with a fix, the rules version and the hash.
   * Without a result, it says so; it never makes a verdict up.
   *
   * :param state: The script's state.
   * :return: The reply.
   */
  static reviewerText(state) {
    const review = state.partnerReview;
    if (!review || !review.verdict) {
      return "The review tool gave no verdict, so I cannot say whether the card passes.";
    }
    const lines = [`Verdict: ${review.verdict}.`];
    for (const finding of review.findings || []) {
      lines.push(`${finding.id} · ${finding.message}`);
    }
    lines.push(`policy_version ${review.policy_version} · card_sha256 ${String(review.card_sha256).slice(0, 12)}`);
    return lines.join("\n");
  }

  /**
   * Publisher's note, from the passed card in the queue it read: the headline, the claim
   * and its source. Nothing when the card has not passed.
   *
   * :param state: The script's state, with Publisher's queue read folded in.
   * :return: The note.
   */
  static publisherNote(state) {
    const task = DemoReplay.heroLine(state);
    if (!task || task.review?.verdict !== "pass") {
      return `${state.hero}'s card has not passed review, so I wrote no note.`;
    }
    const [headline, claimPart, sourcePart] = task.card.split(" | ");
    const claim = (claimPart || "").replace(/^Claim: /, "");
    const source = (sourcePart || "").replace(/^Source: /, "");
    const measured = source && source !== "none" ? ` See the measurement at ${source}.` : "";
    return `${headline}. ${claim.charAt(0).toUpperCase()}${claim.slice(1)}.${measured} Reviewed by ${task.review.reviewer_origin} under rules ${task.review.policy_version}.`;
  }

  /**
   * One line per verify result of this run, from the page's own call to the Reviewer.
   *
   * :param state: The script's state.
   * :return: The lines.
   */
  static verifyLines(state) {
    const lines = [];
    for (const [taskId, result] of Object.entries(state.verifies)) {
      if (result.status === "cancelled") {
        lines.push(`${taskId}: you did not send the card, so the Reviewer was not contacted and the review is unchanged.`);
      } else if (result.ok !== true) {
        lines.push(`${taskId}: not verified. ${result.reason || ""}`.trim());
      } else {
        const review = result.review;
        const verdict = review.verdict === "pass" ? "passed" : "sent back";
        lines.push(`${taskId}: ${review.reviewer_origin} ${verdict} the card under rules ${review.policy_version} (card sha256 ${review.card_sha256.slice(0, 12)}…).`);
        for (const finding of review.findings) {
          lines.push(`  ${finding.id}: ${finding.message}`);
        }
      }
    }
    return lines;
  }

  /**
   * Say why the Reviewer gave no answer: a budget block this page made, the visitor's
   * decline, or a vacant position.
   *
   * :param state: The script's state.
   * :return: The sentence.
   */
  static noAnswer(state) {
    const reviewer = Hiring.contractor("reviewer");
    if (reviewer && state.blocked.some((block) => block.origin === reviewer.origin)) {
      return `The Reviewer's budget for this visit is used up, so the page stopped the call before the card. Nothing was sent.`;
    }
    if (/did not link/.test(state.reviewerReply)) {
      return "No Reviewer is hired, so nothing was sent. Hire one on the hiring board.";
    }
    return "You declined the call, so the Reviewer was not contacted and the card was not reviewed. The queue is unchanged.";
  }

  /**
   * The front desk's answer to the first message, from what really happened.
   *
   * :param state: The script's state.
   * :return: The answer.
   */
  static firstSummary(state) {
    if (!state.reviewerAnswered) {
      return DemoReplay.noAnswer(state);
    }
    const lines = ["The page verified each card with the Reviewer's own code. Only these verdicts count:"];
    lines.push(...DemoReplay.verifyLines(state));
    if (Object.values(state.verifies).some((result) => result.review?.verdict === "send_back")) {
      lines.push("Next: give a source for the claim, or drop it, and the card goes back for review. A hired site answers once per message, so that is a new message.");
    }
    lines.push("(Demo Replay: the model replies are scripted. The actions, the Reviewer's review tool and the verdicts are real.)");
    return lines.join("\n");
  }

  /**
   * The front desk's answer to the second message: the verdicts, the note and the
   * dispatch receipt with the Reviewer, its rules version and each card's hash.
   *
   * :param state: The script's state at the end of the run.
   * :param plan: The run's plan.
   * :return: The answer.
   */
  static secondSummary(state, plan) {
    if (!state.reviewerAnswered) {
      return DemoReplay.noAnswer(state);
    }
    const lines = [];
    if (Object.keys(state.verifies).length) {
      lines.push("The page verified the card again with the Reviewer's own code:", ...DemoReplay.verifyLines(state));
    }
    if (state.note) {
      lines.push(`Publisher's note: ${state.note}`);
    }
    const job = state.job;
    if (job) {
      const hashes = job.review.cards.map((card) => `${card.taskId} ${card.cardSha256.slice(0, 12)}…`).join(", ");
      lines.push(`Demo job ${job.jobId} "${job.name}" dispatched ${job.tasks.length} ${job.tasks.length === 1 ? "task" : "tasks"}. Reviewer: ${job.review.reviewerOrigin} · rules ${job.review.policyVersion} · card sha256 ${hashes}.`);
    } else if (state.declined) {
      lines.push(`The demo job "${plan.jobName}" was not dispatched: you declined, so nothing ran and the queue is unchanged.`);
    } else {
      const refused = state.lastResult.submit_demo_job;
      lines.push(`The demo job "${plan.jobName}" was not dispatched${refused?.reason ? `: ${refused.reason}` : "."}`);
    }
    if (state.metrics) {
      const counts = Object.entries(state.metrics.byStatus).map(([status, count]) => `${status} ${count}`).join(" · ");
      lines.push(`Before the dispatch: ${counts}, sent back ${state.metrics.rejections}.`);
    }
    lines.push("(Demo Replay: the model replies are scripted. The actions, the Reviewer's review tool and the verdicts are real.)");
    return lines.join("\n");
  }

  /**
   * Answer one model call from the script. First fold any tool results this call
   * carries into the state, then take the agent's next step: a tool call with
   * arguments worked out from the fresh state, or the final text.
   *
   * :param request: The runtime's request, with messages, tools and origin.
   * :return: A reply in the shape the runtime expects.
   */
  static async scriptedChat(request) {
    const agent = DemoReplay.agentOf(request);
    DemoReplay.observe(request.messages);
    await new Promise((resolve) => setTimeout(resolve, DemoReplay.PACE));
    const step = DemoReplay.stopping ? {text: DemoReplay.STOPPED} : DemoReplay.nextStep(agent);
    DemoReplay.noteCall(agent, step);
    if (!step || !step.tool) {
      const text = step && typeof step.text === "function" ? step.text(DemoReplay.state)
        : step ? String(step.text)
        : agent === "partner"
          ? "Demo Replay scripts only a Reviewer under the opc-release-review/1 contract. This site's agent needs a real model."
          : DemoReplay.script === null
            ? "Demo Replay is on, and it scripts only its own tour, so nothing is scripted for this message. Press the Replay button to turn it off and use the real model, or queue a preset to run the tour again."
            : "The scripted demo has no more steps for this agent.";
      return {content: text, toolCalls: [], finishReason: "stop", usage: null, model: "demo-replay-script"};
    }
    const args = typeof step.arguments === "function" ? step.arguments(DemoReplay.state, request)
      : step.arguments || {};
    if (step.brief) {
      DemoReplay.script[step.to].unshift(...step.brief(DemoReplay.state));
    }
    const id = `replay-${agent}-${DemoReplay.calls.size + 1}`;
    DemoReplay.calls.set(id, {tool: step.tool, args: args});
    return {
      content: "",
      toolCalls: [{id: id, type: "function", function: {name: step.tool, arguments: JSON.stringify(args)}}],
      finishReason: "tool_calls",
      usage: null,
      model: "demo-replay-script",
    };
  }

  /**
   * Tell which agent is calling. This site's agents run on this page's origin and are
   * told apart by their instructions; a hired site's agent is the Reviewer when it holds
   * the Review Desk's review tool, and an unscripted partner otherwise.
   *
   * :param request: The runtime's request.
   * :return: "front", "release_builder", "publisher_agent", "reviewer" or "partner".
   */
  static agentOf(request) {
    const system = (request.messages || []).find((m) => m.role === "system")?.content || "";
    const tools = (request.tools || []).map((tool) => tool.function?.name || tool.name || "");
    const home = DemoReplay.engine?.top?.base ? new URL(DemoReplay.engine.top.base).host : "";
    if (request.origin && request.origin !== home) {
      return tools.includes("website_review_release_card") ? "reviewer" : "partner";
    }
    if (system.includes("You are release_builder")) {
      return "release_builder";
    }
    if (system.includes("You are publisher_agent")) {
      return "publisher_agent";
    }
    return "front";
  }

  /**
   * Take the agent's next step, skipping conditions that do not hold and expanding
   * generated step lists in place.
   *
   * :param agent: The agent asking for its next step.
   * :return: The step, or null when the script has none left.
   */
  static nextStep(agent) {
    const queue = DemoReplay.script?.[agent];
    if (!queue) {
      return null;
    }
    for (;;) {
      const step = queue.shift();
      if (step === undefined) {
        return null;
      }
      if (step.gen) {
        queue.unshift(...step.gen(DemoReplay.state));
        continue;
      }
      if (step.when && !step.when(DemoReplay.state)) {
        continue;
      }
      return step;
    }
  }

  /**
   * Fold the tool results this call received into the script's state, so every later
   * argument and reply works from real ids, versions, cards and verdicts. Each result is
   * read for the call it answers.
   *
   * :param messages: The messages the runtime sent with this call.
   */
  static observe(messages) {
    const state = DemoReplay.state;
    for (const message of messages || []) {
      if (message.role !== "tool" || DemoReplay.seenResults.has(message)) {
        continue;
      }
      DemoReplay.seenResults.add(message);
      const call = DemoReplay.calls.get(message.tool_call_id) || {tool: message.name, args: {}};
      const content = String(message.content ?? "");
      let reply = null;
      try {
        reply = JSON.parse(content);
      } catch {
        reply = null;
      }
      if (call.tool === "reviewer" || call.tool === "publisher_agent") {
        // An agent's answer comes as {text, …}; the runtime's own refusals are plain
        // text, and these openings mean the partner gave no answer.
        const text = (typeof reply?.text === "string" ? reply.text : content).trim();
        if (call.tool === "publisher_agent") {
          state.note = text;
        } else {
          state.reviewerReply = text;
          state.reviewerAnswered = text !== ""
            && !/^(The user declined|The user did not link|Skipped|Error from)/.test(text);
        }
        continue;
      }
      if (reply === null) {
        continue;
      }
      if (call.tool === "website_submit_demo_job" && reply?.status === "cancelled") {
        state.declined = true;
      }
      if (call.tool === "website_verify_release_card") {
        state.verifies[call.args.taskId] = reply?.status === "succeeded" && reply.result
          ? reply.result
          : {ok: false, reason: reply?.message || `The verify ended ${reply?.status || "without a result"}.`};
      }
      const result = reply?.status === "succeeded" ? reply.result : null;
      if (!result || typeof result !== "object") {
        continue;
      }
      // Keep each action's latest result, so the scripted text reports what really
      // happened instead of what the script hoped.
      const action = String(reply.action || "").split("#").pop();
      if (action) {
        state.lastResult[action] = result;
      }
      if (call.tool === "website_review_release_card") {
        // The Reviewer's own review tool, run on its own bridge.
        state.partnerReview = result;
        continue;
      }
      if (Array.isArray(result.blocked_this_turn)) {
        state.blocked = result.blocked_this_turn;
      }
      if (result.queue) {
        state.version = result.queue.version;
        state.items = result.queue.items;
      }
      if (result.job) {
        state.job = result.job;
      }
      if (result.byStatus) {
        state.metrics = result;
      }
    }
  }

  /**
   * Note one scripted model call in the developer rail, without touching the runtime's
   * real-LLM badge: these calls never reached a provider.
   *
   * :param agent: The agent the script answered for.
   * :param step: The step, or null when the script ran out.
   */
  static noteCall(agent, step) {
    DemoReplay.engine?.trace?.note("scripted_model_call", {
      agent: agent,
      answers: step?.tool || "final answer",
      scripted: true,
    });
  }
}

// Start only on the site's page, after the assistant's own boot has settled: site.js's
// top-level await finishes first, so the engine is there or the boot failed.
DemoReplay.start();
