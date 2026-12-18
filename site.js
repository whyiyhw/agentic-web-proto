// Adapted from skills/agentify-website/templates/site.js in cognizant-ai-labs/agentic-web
// (Apache-2.0).
// Mounts the assistant inside the existing page. Load it with:
//   <script type="module" src="site.js"></script>
// The page needs the mount markup from assistant-section.html.
// reviewDetails() below uses App, the class the page script exports. This is the URL
// index.html loads it from, so both share the one page object.
import { App } from "./script.js";
import { Hiring, HiringBoard } from "./hiring.js";
import { ChatFollow } from "./chat-follow.js";

/**
 * Boots the browser runtime in the page's assistant section.
 *
 * It points the runtime at this folder, so the manifest, network and actions load from
 * the same place as the page. Before each irreversible action, it shows its own
 * confirmation dialog, written for the visitor.
 */
export class AssistantMount {
  /**
   * The first chat message once the visitor has a key: what the assistant can do here.
   */
  static GREETING = "I can queue tasks, have Builder draft each task's release card, send the card to the hired Reviewer site, verify its verdict on this page, and submit a demo dispatch job once every card passes. The hired Recruiter can look for more agent sites. You agree before anything goes to another site.";

  /**
   * The confirmation dialog's words for each irreversible action. Name each button after
   * what it does, so that "Cancel" never has two meanings.
   */
  static DIALOGS = {
    "verify_release_card": {
      title: "Send this card to the Reviewer?",
      sentence: "This page will send the release card below to the hired Reviewer's site and record its verdict. No model is involved, and nothing else leaves this page.",
      confirm: "Send to Reviewer",
      decline: "Don't send",
    },
    "submit_demo_job": {
      title: "Dispatch this demo job?",
      sentence: "We will submit this demo job for the tasks below. It changes this page's local demo state only: nothing is run, deployed or billed, and there are no real side effects. The queue clears into the receipt.",
      confirm: "Submit the demo job",
      decline: "Don't dispatch",
    },
  };

  /**
   * Boot the runtime and report the result in the status line.
   *
   * :return: The runtime engine, or null when boot failed.
   */
  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      // Load the runtime here, so a missing or broken runtime is reported too.
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      // Never hire from the chat. A hired site's own link slots (Rayo has one) call back
      // into this hook; the runtime's default would ask the visitor for a URL in our chat
      // and allow that whole origin. Positions are filled on the hiring board only.
      booted.engine.onLinkRequired = async () => null;
      // Each visitor message starts with the runtime's "run" span.
      booted.engine.trace.addEventListener("event", AssistantMount.onTrace);
      HiringBoard.attach(booted.engine);
      // The chat grows with the page, so the page scrolls to show new messages.
      ChatFollow.start(document.querySelector("#agent-app"));
      const needsKey = AssistantMount.needsKey(booted.engine);
      status.textContent = needsKey
        ? "Assistant needs your AI provider key. Add it in AI model settings below."
        : "Assistant connected to this page.";
      status.classList.toggle("status-quiet", !needsKey);
      if (!needsKey) {
        AssistantMount.greet();
      }
      return booted.engine;
    } catch (error) {
      // The page must keep working without the assistant.
      status.textContent = "The assistant could not load. You can still use the page directly.";
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  /**
   * Tell whether the chat needs the visitor's key before it can answer. This is the same
   * test as the runtime's "API key required" badge in runtime/ui.js.
   *
   * :param engine: The runtime's engine.
   * :return: True when the site uses a real model, does not pay for it, and has no key.
   */
  static needsKey(engine) {
    return !engine.mockLLM
      && !engine.publisherFundedLLM
      && (!engine.byokKey || engine.byokKey === "demo");
  }

  /**
   * Replace the runtime's general first chat message with GREETING. "New chat" keeps the
   * first message, so the greeting stays for the whole visit.
   */
  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  /**
   * Ask the visitor to confirm actions before they run. One of this page's actions listed
   * in DIALOGS gets this page's dialog. Anything else, such as a partner site's action,
   * gets the runtime's own dialog.
   *
   * :param items: The actions waiting for confirmation, each with action, origin, effect
   *   and arguments.
   * :return: True when the visitor confirms.
   * :raises Error: When a chat form bundles one of this page's DIALOGS actions with
   *   other actions, so nothing runs.
   */
  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    // This page's dialog shows one action with its details and runs the site's own check.
    // A chat form that bundles such an action with others would skip both, so nothing
    // runs.
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    // A partner's action can have the same name as one of this page's. It gets the
    // runtime's dialog, which names the partner's origin, and this page's check never runs.
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      // The site's own check may already know the call would be refused, such as a
      // locked dispatch gate. The question still opens first: an irreversible action
      // must ask before the agent gets any result, a refusal included (§3.1). The
      // refusal rides along as a readable row, and confirming runs nothing — the
      // handler refuses again and the agent gets the same reason as the receipt.
      const askable = content.refusal
        ? {
            ...content,
            refusal: null,
            details: {
              "What happens now": `${content.refusal} Confirming runs nothing: the site refuses the call and the agent gets this reason.`,
              "Arguments": JSON.stringify(items[0].arguments ?? {}),
            },
          }
        : content;
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, askable));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  /**
   * The partner calls running now, by trace span id: the host each remote_call span
   * reaches. A consent card for a host nobody hired comes from the hired site whose call
   * is running, so the page can say whose partner it is.
   */
  static calls = new Map();

  /**
   * Ask the visitor, with the runtime's consent card, whether to contact a partner site,
   * within that host's budget (hiring.js). Every host that gets a card for a call has a
   * budget: the hired contractors, and the sites their own networks call, which the
   * status line names as "a partner of" the hired site. A host at its limit gets no card:
   * the call is declined at once, recorded for get_hiring_state's blocked_this_turn, and
   * the page says why above the chat and on the hired site's box, since the runtime tells
   * the model only that the visitor declined. The visitor's "Allow" uses one call;
   * "Decline" uses none, and so does the card an MCP server shows before it lists its
   * tools (no request text goes with it). Demo Replay's scripted calls use none. A
   * contractor fired or replaced while its card was open is not charged: the call is
   * declined, since it no longer holds the position. Focus the card while it waits, then
   * put focus back in the chat.
   *
   * :param info: What the card shows, such as the partner's label and host and the request.
   * :return: "allow" or "decline". "always" from the card becomes "allow": the runtime
   *   remembers "always" per origin and would never ask again, so the budget would stop
   *   counting.
   */
  static async consent(info) {
    const host = info.peerOrigin;
    const sends = info.kind === "network" || (info.kind === "mcp" && info.phase === "call");
    const counted = sends && !(await AssistantMount.replaying());
    const hired = Hiring.contractorByHost(host);
    let partnerOf = null;
    if (hired === null) {
      // Only attribute to a hired site when exactly one hired site's call is running;
      // overlapping calls leave partnerOf null rather than guessing between them.
      const activeHired = [...new Set([...AssistantMount.calls.values()].filter((other) => other !== host && Hiring.contractorByHost(other) !== null))];
      partnerOf = activeHired.length === 1 ? activeHired[0] : null;
    }
    if (counted) {
      if (hired !== null) {
        HiringBoard.noteEstimate(hired.contractor.origin, info.est);
      }
      const budget = Hiring.budget(host);
      if (budget.used >= budget.limit) {
        // At the limit charge() counts nothing; it records the block and gives the reason.
        AssistantMount.showBlocked(host, partnerOf, Hiring.charge(host, partnerOf).reason);
        return "decline";
      }
    }
    // defaultConsent() adds the card at once. The card has no role, and the stylesheet
    // hides the status line while it waits, so name the card and focus its title.
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    let decision = await answer;
    // Answering the card removes its buttons, so focus may fall to the page body.
    AssistantMount.keepFocusInChat();
    if (decision === "always") {
      decision = "allow";
    }
    if (decision === "allow" && counted) {
      if (hired !== null) {
        const still = Hiring.contractor(hired.position);
        if (still === null || still.origin !== hired.contractor.origin) {
          const reason = `No longer the hired ${Hiring.POSITIONS[hired.position].title}: it was fired or replaced while its card was open, so the call was not sent`;
          Hiring.block(host, reason);
          AssistantMount.showBlocked(host, null, reason);
          return "decline";
        }
      }
      const charged = Hiring.charge(host, partnerOf);
      if (!charged.ok) {
        // Another call used the last one while this card was open.
        AssistantMount.showBlocked(host, partnerOf, charged.reason);
        return "decline";
      }
    }
    return decision;
  }

  /**
   * Tell whether Demo Replay (replay.js) is scripting the model, so a partner call is
   * part of the replay and uses no budget. replay.js imports this file, so it is loaded
   * here when asked; a page without it is never replaying.
   *
   * :return: A promise of true while Replay is on or a replay run is still going.
   */
  static async replaying() {
    try {
      const { DemoReplay } = await import("./replay.js");
      return DemoReplay.enabled || DemoReplay.busy;
    } catch (error) {
      return false;
    }
  }

  /**
   * Say above the chat that the page stopped a call to a partner host. The hired site's
   * box on the hiring board says it too. The line clears with the next visitor message.
   *
   * :param host: The host the call was for.
   * :param partnerOf: For a host nobody hired, the hired site's host that called it, or
   *   null.
   * :param reason: The block's reason, such as "Budget reached (3/3) — call blocked
   *   before consent".
   */
  static showBlocked(host, partnerOf, reason) {
    const line = document.querySelector("#hiring-status");
    if (!line) {
      return;
    }
    const hired = Hiring.contractorByHost(host);
    const owner = partnerOf === null ? null : Hiring.contractorByHost(partnerOf);
    let who = host;
    if (hired !== null) {
      who = `${host}, the hired ${Hiring.POSITIONS[hired.position].title}`;
    } else if (owner !== null) {
      who = `${host} (a partner of ${partnerOf}, the hired ${Hiring.POSITIONS[owner.position].title})`;
    } else if (partnerOf !== null) {
      who = `${host} (a partner of ${partnerOf})`;
    } else if (AssistantMount.calls.size > 0) {
      who = `${host} (called during a hired site's run)`;
    }
    line.textContent = `${reason}: ${who}. Nothing was sent.`;
    line.hidden = false;
  }

  /**
   * Follow the runtime's trace: keep the partner calls running now (calls), and start
   * each visitor message afresh: the calls blocked in the last one no longer apply, so
   * get_hiring_state's blocked_this_turn and the line above the chat clear.
   *
   * :param event: The runtime trace's "event"; a "run" span starts each message, and a
   *   "remote_call" span runs a partner's network.
   */
  static onTrace(event) {
    const span = event.detail || {};
    if (span.kind === "remote_call" && span.phase === "start") {
      AssistantMount.calls.set(span.id, span.peerOrigin);
    } else if (span.kind === "remote_call" && span.phase === "end") {
      AssistantMount.calls.delete(span.id);
    }
    if (span.kind !== "run" || span.phase !== "start") {
      return;
    }
    AssistantMount.calls.clear();
    Hiring.startTurn();
    const line = document.querySelector("#hiring-status");
    if (line) {
      line.hidden = true;
      line.textContent = "";
    }
  }

  /**
   * Name the newest consent card after its title, for screen readers. Move focus to that
   * title when focus is in the chat or on the page body, not from the page's own form.
   */
  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) {
      return;
    }
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    // A visitor typing in the page's own form keeps focus, and their keystrokes.
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    // tabIndex -1 lets the title take focus. Enter cannot activate a title, so a stray
    // Enter answers nothing.
    title.tabIndex = -1;
    title.focus();
  }

  /**
   * Work out what the dialog says for one action: its words from DIALOGS, the readable
   * details and the exact call. This is plain data, so tests can check it.
   *
   * :param item: An action waiting for confirmation, with action, origin, effect and
   *   arguments.
   * :return: The title, sentence, button labels, details, exact call text and the
   *   site's refusal, if any.
   */
  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      // The dialog then opens the exact call, and the visitor decides.
      console.error("Could not add details to the confirmation dialog", error);
    }
    // Readable details also name where the action goes, so the visitor sees the
    // destination and every argument without opening "Technical details".
    if (!details.refusal && Object.keys(details).length) {
      details = {...details, "Destination": `${item.origin} (this page)`};
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details: details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /**
   * Give the readable details of one irreversible action, such as items, total, name,
   * email and what undoing it would cost, from the page's own read-only operations, so
   * no rule is copied here. When the operation's own check refuses the call, return
   * {refusal: reason}, and review() opens no dialog.
   *
   * :param action: The action name.
   * :param args: The action's arguments.
   * :return: Details by label, {refusal: reason}, or {} when the action has none.
   */
  static reviewDetails(action, args) {
    if (action !== "submit_demo_job") {
      return {};
    }
    // The same read-only check the job runs first, so the dialog shows what it would do.
    const check = App.page.checkJob(args);
    if (!check.ok) {
      return {refusal: check.reason};
    }
    const lines = [];
    for (const line of check.tasks) {
      lines.push(`${line.id} ${line.title} — ${line.assigneeName} (${line.status})`);
    }
    // The dispatch plan only regroups these same lines by agent, so the dialog shows
    // them once. Each argument of the call has its own row.
    const reviewer = Hiring.contractor("reviewer");
    return {
      "Job name": check.name,
      "Tasks dispatched": lines.join(" | "),
      "Cards passed by": `${reviewer.origin} (rules ${reviewer.policyVersion})`,
      "Queue version": String(args.expectedVersion),
    };
  }

  /**
   * Split a release card into its Title, Claim and Source parts when it matches the
   * three-part format, so the verify dialog can show each part on its own row.
   *
   * :param card: The card text.
   * :return: {title, claim, source}, or null when it does not match.
   */
  static parseCard(card) {
    const parts = String(card || "").split(/\s*[|｜]\s*/);
    if (parts.length !== 3 || !/^Claim:\s*/i.test(parts[1]) || !/^Source:\s*/i.test(parts[2])) {
      return null;
    }
    return {
      title: parts[0],
      claim: parts[1].replace(/^Claim:\s*/i, ""),
      source: parts[2].replace(/^Source:\s*/i, ""),
    };
  }

  /**
   * Ask the visitor, in this page's own dialog, before the page sends a release card to
   * the hired Reviewer (App.page.verifyCard). The runtime asks nothing before a write
   * action, and the page's direct call to the Reviewer's bridge passes no consent card,
   * so this dialog is the visitor's only say.
   *
   * :param taskId: The task the card belongs to.
   * :param card: The exact card text that will be sent.
   * :param reviewer: The current Reviewer, from Hiring.contractor("reviewer").
   * :return: A promise of true when the visitor agrees.
   */
  static async confirmVerify(taskId, card, reviewer) {
    const destination = document.createDocumentFragment();
    const originPill = document.createElement("span");
    originPill.className = "dialog-origin-pill";
    originPill.textContent = reviewer.origin;
    destination.append(originPill, `, the hired Reviewer (calls itself “${reviewer.name}”)`);
    const details = {"Destination": destination};
    const parsed = AssistantMount.parseCard(card);
    if (parsed) {
      details["Title"] = parsed.title;
      details["Claim"] = parsed.claim;
      if (parsed.source.toLowerCase() === "none") {
        const nonePill = document.createElement("span");
        nonePill.className = "dialog-source-none";
        nonePill.textContent = parsed.source;
        details["Source"] = nonePill;
      } else {
        details["Source"] = parsed.source;
      }
    } else {
      details["Card"] = card;
    }
    details["Task"] = taskId;
    const content = {
      ...AssistantMount.DIALOGS.verify_release_card,
      details: details,
      exact: `review_release_card on ${reviewer.bridgeUrl} (read)\n${JSON.stringify({card: card}, null, 2)}`,
    };
    const agreed = await new Promise(AssistantMount.openDialog.bind(null, content));
    AssistantMount.keepFocusInChat();
    return agreed;
  }

  /**
   * Open the confirmation dialog: a question, a plain sentence, the readable details,
   * the exact call under "Technical details", and two buttons.
   *
   * :param content: What the dialog says, from dialogContent().
   * :param resolve: Receives true when the visitor confirms, and false otherwise.
   */
  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    // Start on the heading, which Enter cannot activate, so a stray Enter confirms nothing.
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);
    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        if (value instanceof Node) {
          description.append(value);
        } else {
          description.textContent = String(value);
        }
        list.append(term, description);
      }
      dialog.append(list);
    } else {
      // Without readable details, open the exact call, so the visitor still sees it.
      exact.open = true;
    }
    const confirmButton = document.createElement("button");
    confirmButton.className = "assistant-confirm";
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    // Escape also closes the dialog, without "confirm".
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    // One row on the right: the way out first, then the confirming button, in both
    // reading and Tab order.
    const actions = document.createElement("div");
    actions.className = "assistant-actions";
    actions.append(declineButton, confirmButton);
    dialog.append(exact, actions);
    document.body.append(dialog);
    dialog.showModal();
  }

  /**
   * Remove the closed dialog and report the visitor's choice.
   *
   * :param dialog: The dialog that just closed.
   * :param resolve: Receives true when the visitor pressed the confirm button.
   */
  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  /**
   * Put focus back in the chat input when a dialog or the consent card left it on the
   * page body. A chat form disables its controls when it is sent, so focus can fall to
   * the body, and the next Tab would start at the top of the page.
   */
  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

// Boot only in a browser. Node tests import this file to check the dialog's words.
// The hiring board renders and starts its interviews at once; the runtime joins it when
// it has booted.
if (typeof window !== "undefined") {
  HiringBoard.start();
  await AssistantMount.start();
}
