// Demo Replay: the judges' zero-key tour of the closed loop. When it is on, the
// runtime's model calls are answered by a fixed script (replay.js, page-side — the
// runtime itself stays untouched), so a visitor without an API key can watch the full
// delivery loop run: queue → start → review → send-back with feedback → fix → done →
// dispatch receipt. Every change still goes through the page's real actions, and the
// irreversible dispatch waits for a person: at the demo job the replay pauses on the
// page's standard confirmation dialog until the visitor confirms or declines. Only in
// kiosk mode (?kiosk=1 in the address, for unattended booth recordings) does the replay
// bar offer an "Auto-confirm dispatch" checkbox, off even then. The public page never
// shows it and never touches the runtime's confirmation hook.
//
// Turn it on with the ▶ Demo Replay button in the intro, or with ?replay=1 in the
// address, which also starts the default run. The one-click presets (script.js) queue
// their tasks through the page's own operations and, with Replay on, run through the
// loop automatically.
import { App } from "./script.js";
import { AssistantMount } from "./site.js";

/**
 * Drives the scripted demo and stands in for the model while it runs.
 *
 * A linked partner network runs on the caller's router but builds its own LLM client,
 * so patching engine.top.llm alone would let a hired site's calls reach the real
 * provider. Replay therefore patches chat on the client's prototype, which covers every
 * client of that class, this site's agents and hired partners alike, and restores it
 * when Replay stops. The script's arguments are worked out from
 * the tool results as they arrive, so ids and queue versions are always the real ones.
 */
export class DemoReplay {
  /**
   * Pause between scripted model replies, so the run is watchable.
   */
  static PACE = 380;

  /**
   * The canned feedback the reviewer sends its first review back with.
   */
  static FEEDBACK = "The contrast on the finished work is too low for the dark theme; lift it to WCAG AA and resubmit for review.";

  /**
   * The task the default run queues when the queue has none queued.
   */
  static HERO = {title: "Add a dark mode toggle to settings", assignee: "builder", priority: "normal"};

  /**
   * The visitor message of the default run.
   */
  static DEFAULT_MESSAGE = 'Run the demo replay: queue a small task, take it through the full loop — start, review, fix what the reviewer sends back, pass review — then dispatch the whole queue as a demo job named "Demo Replay".';

  /**
   * The booted runtime engine, or null when the assistant did not load.
   */
  static engine = null;

  /**
   * Whether Replay is on.
   */
  static enabled = false;

  /**
   * Whether a scripted run is on its way through the loop.
   */
  static busy = false;

  /**
   * The chat method to restore when Replay is turned off, and the prototype it was
   * taken from.
   */
  static originalChat = null;
  static patchedProto = null;

  /**
   * The confirmation hook to restore when Replay is turned off.
   */
  static originalReview = null;

  /**
   * Whether the dispatch dialog's confirm button is pressed automatically, for
   * unattended demos. Off by default: the replay then pauses at the dispatch until
   * the visitor answers the same dialog the assistant path shows.
   */
  static autoConfirmEnabled = false;

  /**
   * Whether the page was opened in kiosk mode (?kiosk=1), the only mode that offers
   * the Auto-confirm checkbox. Set by start(). On the public page it stays false, so
   * the confirmation hook is left exactly as the runtime and site.js set it.
   */
  static kiosk = false;

  /**
   * The page state the script reads and keeps fresh from tool results: queue version,
   * task lines, the job receipt, the metrics, and the task the walk follows.
   */
  static state = null;

  /**
   * The script: one queue of steps per agent. A step is {tool, arguments, when, brief,
   * gen} for a tool call or {text} for the final answer; arguments, when, gen and text
   * may be functions of the state.
   */
  static script = null;

  /**
   * The tool result messages the script has already folded into the state.
   */
  static seenResults = null;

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
        DemoReplay.run(DemoReplay.DEFAULT_MESSAGE, {jobName: "Demo Replay", ensureTask: DemoReplay.HERO});
      }, 800);
    }
  }

  /**
   * Fill the replay bar in the intro with its button and the hint, plus the
   * auto-confirm checkbox in kiosk mode only.
   */
  static renderBar() {
    const bar = document.querySelector("#replay-bar");
    if (!bar || bar.childElementCount) {
      return;
    }
    const button = App.button("▶ Demo Replay", "Run the scripted demo replay, no API key needed",
      DemoReplay.onToggle);
    button.id = "demo-replay-toggle";
    const hint = App.element("span",
      "Judges' zero-key tour: a scripted model walks a task through the review loop, then pauses at the dispatch for your own confirmation. No key, nothing sent to a provider.",
      "replay-hint");
    bar.append(button);
    if (DemoReplay.kiosk) {
      bar.append(DemoReplay.autoConfirmToggle());
    }
    bar.append(hint);
  }

  /**
   * The replay bar's "Auto-confirm dispatch" checkbox, off by default. Ticking it lets
   * a scripted run press the dispatch confirmation itself, for unattended demos;
   * unticked, a person confirms or declines every dispatch.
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
    label.append(box, document.createTextNode("Auto-confirm dispatch (unattended demos)"));
    return label;
  }

  /**
   * Replace the hint text in the replay bar.
   *
   * :param text: The new hint.
   */
  static hint(text) {
    const hint = document.querySelector("#replay-bar .replay-hint");
    if (hint) {
      hint.textContent = text;
    }
  }

  /**
   * Answer the replay button: turn Replay on and run the default tour, or turn it off.
   */
  static async onToggle() {
    if (DemoReplay.busy) {
      return;
    }
    if (!DemoReplay.enabled) {
      await DemoReplay.turnOn();
      DemoReplay.run(DemoReplay.DEFAULT_MESSAGE, {jobName: "Demo Replay", ensureTask: DemoReplay.HERO});
      return;
    }
    DemoReplay.turnOff();
  }

  /**
   * Turn Replay on: stand in for the model, keep the demo job's confirmation dialog
   * open for the visitor (pressed automatically only when Auto-confirm is ticked),
   * and say so on the page.
   */
  static async turnOn() {
    if (DemoReplay.enabled) {
      return;
    }
    DemoReplay.enabled = true;
    DemoReplay.patchModel();
    DemoReplay.patchConfirm();
    DemoReplay.markUI();
  }

  /**
   * Turn Replay off: give the real model back, and say so on the page. A run in
   * progress keeps its script, but the next turn uses the real model again.
   */
  static turnOff() {
    if (!DemoReplay.enabled) {
      return;
    }
    DemoReplay.enabled = false;
    DemoReplay.unpatchModel();
    if (DemoReplay.engine && DemoReplay.originalReview) {
      DemoReplay.engine.onActionConfirm = DemoReplay.originalReview;
      // 清掉引用：下次 turnOn 时 patchConfirm 的防重复守卫靠它判断是否需要
      // 重新挂确认钩子。留着会导致重开 Replay 后卡在确认框等人工点击（E2E 发现）。
      DemoReplay.originalReview = null;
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
      // 访客已配置真实 key 时，关闭 Replay 不该把徽章错改回缺 key 态（审查 P2-3）。
      badge.className = "ns-llmbadge error";
      badge.textContent = "API key required";
    }
    DemoReplay.hint("Replay is off: the chat uses the model from your settings again.");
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
   * Sit in on the demo job's confirmation while Replay is on: the page's own dialog
   * opens as usual and the replay pauses there for the visitor's answer. When the
   * Auto-confirm checkbox is ticked, this presses the confirm button after a short
   * look, so an unattended run needs no clicks. Nothing here runs when Replay is off,
   * and nothing is patched outside kiosk mode: there the page's own hook already
   * opens the dialog and waits for the visitor.
   */
  static patchConfirm() {
    if (!DemoReplay.kiosk || DemoReplay.originalReview) {
      return;
    }
    const engine = DemoReplay.engine;
    DemoReplay.originalReview = engine.onActionConfirm;
    engine.onActionConfirm = async (items) => {
      const answering = DemoReplay.originalReview.call(AssistantMount, items);
      DemoReplay.autoConfirm();
      return answering;
    };
  }

  /**
   * Watch for the page's confirmation dialog and press its confirm button once, a
   * moment after it opens. Only when Auto-confirm is ticked: otherwise the dialog
   * stays open and the replay waits for the visitor to confirm or decline.
   */
  static autoConfirm() {
    if (!DemoReplay.autoConfirmEnabled) {
      return;
    }
    const startedAt = Date.now();
    const watch = setInterval(() => {
      const dialog = document.querySelector("dialog.assistant-review[open]");
      if (!dialog) {
        if (Date.now() - startedAt > 3000) {
          clearInterval(watch);
        }
        return;
      }
      clearInterval(watch);
      setTimeout(() => {
        if (!DemoReplay.enabled || !dialog.open) {
          return;
        }
        const buttons = Array.from(dialog.querySelectorAll("button"));
        const confirm = buttons.find((b) => !b.classList.contains("assistant-decline"));
        confirm?.click();
      }, 900);
    }, 120);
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
      button.textContent = "Replay on — scripted model";
    }
    const status = document.querySelector("#assistant-status");
    if (status) {
      status.textContent = "Demo Replay is on: model replies come from a fixed script, no key used. The page still runs every action for real, and the demo dispatch waits for your confirmation. Turn Replay off to use your own model.";
      status.classList.remove("status-quiet");
    }
    const badge = document.querySelector("#agent-app .ns-llmbadge");
    if (badge) {
      badge.className = "ns-llmbadge real";
      // The badge's own dot already marks it, so no ▶ here (the intro button keeps it).
      badge.textContent = "Demo Replay — scripted model";
      badge.title = "Demo Replay answers model calls from a fixed script. No key is used and nothing reaches a provider.";
    }
    const settings = document.querySelector("#agent-app .ns-settings");
    if (settings) {
      settings.removeAttribute("open");
    }
    DemoReplay.hint("Replay is on. Run it again any time; turn it off to use your own model.");
  }

  /**
   * Run one scripted tour: a visitor message, then the whole loop, with the page's
   * own chat showing the message and the answer. The plan says which demo job to
   * dispatch at the end and which task to queue when the queue has none queued.
   *
   * :param message: The visitor message to show.
   * :param plan: jobName, and ensureTask when the default run may queue a task.
   */
  static async run(message, plan) {
    if (!DemoReplay.enabled || DemoReplay.busy || !DemoReplay.engine) {
      return;
    }
    DemoReplay.busy = true;
    DemoReplay.patchModel();
    DemoReplay.setScript(DemoReplay.buildScript(plan));
    const statusLine = DemoReplay.statusLine();
    DemoReplay.bubble("user", message);
    try {
      const stream = DemoReplay.engine.streamTurn(message);
      let result = null;
      for await (const event of stream) {
        DemoReplay.showProgress(event, statusLine);
        if (event.type === "turn.completed") {
          result = event.result;
        } else if (event.type === "turn.failed") {
          throw new Error(event.error || "The scripted run failed.");
        }
      }
      DemoReplay.bubble("bot", result ? result.text : "The run ended without an answer.");
      DemoReplay.hint("Replay finished — run it again any time, or queue a preset while Replay is on for a full-story demo.");
    } catch (error) {
      DemoReplay.bubble("bot", `⚠️ ${error.message || error}`);
      DemoReplay.hint("The scripted run hit an error. Run it again; if the queue looks odd, reload the page first.");
    } finally {
      statusLine?.remove();
      DemoReplay.busy = false;
    }
  }

  /**
   * Queue a preset's story: with Replay on, walk every task the preset queued through
   * the loop and dispatch the queue under the preset's name. Without Replay, the
   * tasks simply stay queued for the visitor to work by hand.
   *
   * :param event: The opc:preset event with the preset in its detail.
   */
  static onPreset(event) {
    const preset = event.detail?.preset;
    if (!preset || !DemoReplay.enabled || DemoReplay.busy) {
      return;
    }
    const message = `Run the ${preset.name} delivery loop on every queued task: start each one, submit it for review, fix anything the reviewer sends back, then dispatch the whole queue as a demo job named "${preset.name}".`;
    DemoReplay.run(message, {jobName: preset.name, ensureTask: null});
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
    if (!statusLine) {
      return;
    }
    const text = statusLine.querySelector(".ns-turn-status-text");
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
   * Lay out one run's script. The walk over the queued tasks is worked out when the
   * run reads the queue, so it always follows the tasks that are really there.
   *
   * :param plan: jobName, and ensureTask for the default run.
   * :return: The script: one step queue per agent.
   */
  static buildScript(plan) {
    const state = DemoReplay.state = DemoReplay.stateFromPage();
    DemoReplay.seenResults = new Set();
    const front = [
      {tool: "website_get_fleet_state", arguments: {}},
      {
        when: (s) => !!plan.ensureTask && !s.items.some((t) => t.status === "queued"),
        tool: "website_queue_task",
        arguments: () => ({...plan.ensureTask}),
      },
      {gen: (s) => DemoReplay.walkSteps(s, plan)},
      {tool: "website_get_fleet_metrics", arguments: {}},
      {
        tool: "website_submit_demo_job",
        arguments: () => ({jobName: plan.jobName, expectedVersion: DemoReplay.state.version}),
      },
      {text: (s) => DemoReplay.summary(s, plan)},
    ];
    return {front, work_reviewer: [], publisher_agent: []};
  }

  /**
   * Read the page's state into what the script works from.
   *
   * :return: The state: queue version, task lines, and room for the job and metrics.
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
    };
  }

  /**
   * Plan one pass over the queued tasks: start each, submit it for review, and let
   * the reviewer decide. The first task is sent back once, so the run shows the
   * send-back loop; everything else passes first time.
   *
   * :param state: The script's state, fresh from the queue read.
   * :param plan: The run's plan.
   * :return: The front agent's steps for the walk.
   */
  static walkSteps(state, plan) {
    const steps = [];
    const queued = state.items.filter((t) => t.status === "queued");
    queued.forEach((task, index) => {
      const sendBackFirst = index === 0;
      if (sendBackFirst) {
        state.hero = task.id;
      }
      steps.push({tool: "website_set_task_status", arguments: () => (
        {taskId: task.id, status: "running", expectedVersion: DemoReplay.state.version})});
      steps.push({tool: "website_submit_for_review", arguments: () => (
        {taskId: task.id, expectedVersion: DemoReplay.state.version})});
      steps.push({
        tool: "work_reviewer",
        arguments: () => ({
          request: `Review task ${task.id} "${task.title}". Record the verdict with website_record_review_verdict.`,
        }),
        brief: () => DemoReplay.verdictBrief(task.id, !sendBackFirst),
      });
      if (sendBackFirst) {
        // The reviewer sent it back; the fix goes in, and the task is submitted again.
        steps.push({tool: "website_get_fleet_state", arguments: {}});
        steps.push({tool: "website_submit_for_review", arguments: () => (
          {taskId: task.id, expectedVersion: DemoReplay.state.version})});
        steps.push({
          tool: "work_reviewer",
          arguments: () => ({
            request: `Review task ${task.id} "${task.title}" again after the fixes. Record the verdict with website_record_review_verdict.`,
          }),
          brief: () => DemoReplay.verdictBrief(task.id, true),
        });
      }
    });
    return steps;
  }

  /**
   * Plan one reviewer pass: read the queue, record the verdict, and report it back to
   * the assistant.
   *
   * :param taskId: The task under review.
   * :param approve: True to approve; false to send it back with the canned feedback.
   * :return: The reviewer's steps.
   */
  static verdictBrief(taskId, approve) {
    return [
      {tool: "website_get_fleet_state", arguments: {}},
      {tool: "website_record_review_verdict", arguments: () => approve
        ? {taskId: taskId, verdict: "approve", expectedVersion: DemoReplay.state.version}
        : {taskId: taskId, verdict: "send_back", expectedVersion: DemoReplay.state.version,
          feedback: DemoReplay.FEEDBACK}},
      {text: () => {
        // The verdict's own receipt is the truth: the site may have refused it.
        const verdict = DemoReplay.state.lastResult.record_review_verdict;
        if (!verdict || verdict.ok !== true) {
          return `${taskId}: the site refused the verdict${verdict?.reason ? ` — ${verdict.reason}` : ""}. The task is unchanged.`;
        }
        return approve
          ? `${taskId} passed review: verdict approve recorded, the task is done.`
          : `${taskId} needs another pass: verdict send_back recorded, the task is back to running. Feedback: ${DemoReplay.FEEDBACK}`;
      }},
    ];
  }

  /**
   * Write the run's closing message from what really happened: the send-back and its
   * feedback, the dispatch receipt, and the metrics read just before the job.
   *
   * :param state: The script's state at the end of the run.
   * :param plan: The run's plan.
   * :return: The closing text.
   */
  static summary(state, plan) {
    const lines = [];
    const heroLine = state.hero ? state.job?.tasks?.find((t) => t.id === state.hero) : null;
    if (heroLine && heroLine.status === "done") {
      lines.push("The full loop ran end to end: queue → start → review → send-back with feedback → fix → review → done → dispatch.");
      lines.push(`The reviewer sent ${state.hero} back once: "${DemoReplay.FEEDBACK}" — after the fix it passed review and went out as done.`);
    } else {
      lines.push("The scripted run finished; the tool results above show what the site accepted and what it refused.");
      if (heroLine) {
        lines.push(`Note: ${state.hero} was dispatched as ${heroLine.status}, not done — a step was refused on the way.`);
      }
    }
    if (state.job) {
      lines.push(`Demo job ${state.job.jobId} "${state.job.name}" dispatched ${state.job.tasks.length} ${state.job.tasks.length === 1 ? "task" : "tasks"}. ${state.job.plan}`);
    } else if (state.declined) {
      lines.push(`The demo job "${plan.jobName}" was not dispatched: the confirmation was declined, so nothing ran and the queue stays as it is.`);
    } else {
      lines.push(`The demo job "${plan.jobName}" was not dispatched: the site refused it. The reason is in the tool result above.`);
    }
    if (state.metrics) {
      const counts = Object.entries(state.metrics.byStatus).map(([status, count]) => `${status} ${count}`).join(" · ");
      lines.push(`Metrics just before the dispatch — ${counts}, sent back ${state.metrics.rejections}.`);
    }
    lines.push("(Scripted demo replay: model replies came from a fixed script. Every change went through the page's real actions, and the dispatch went through its confirmation dialog.)");
    return lines.join("\n");
  }

  /**
   * Install one run's script.
   *
   * :param script: One step queue per agent.
   */
  static setScript(script) {
    DemoReplay.script = script;
  }

  /**
   * Answer one model call from the script. First fold any tool results this call
   * carries into the state, then take the agent's next step: a tool call with
   * arguments worked out from the fresh state, or the final text.
   *
   * :param request: The runtime's request, with messages and tools.
   * :return: A reply in the shape the runtime expects.
   */
  static async scriptedChat(request) {
    const agent = DemoReplay.agentOf(request);
    DemoReplay.observe(request.messages);
    const step = DemoReplay.nextStep(agent);
    DemoReplay.noteCall(agent, step);
    await new Promise((resolve) => setTimeout(resolve, DemoReplay.PACE));
    if (!step || !step.tool) {
      const text = step && typeof step.text === "function" ? step.text(DemoReplay.state)
        : step ? String(step.text)
        : "The scripted demo has no more steps for this agent.";
      return {content: text, toolCalls: [], finishReason: "stop", usage: null, model: "demo-replay-script"};
    }
    if (step.brief) {
      DemoReplay.script.work_reviewer.unshift(...step.brief(DemoReplay.state));
    }
    const args = typeof step.arguments === "function" ? step.arguments(DemoReplay.state)
      : step.arguments || {};
    return {
      content: "",
      toolCalls: [{
        id: `replay-${agent}-${Date.now()}`,
        type: "function",
        function: {name: step.tool, arguments: JSON.stringify(args)},
      }],
      finishReason: "tool_calls",
      usage: null,
      model: "demo-replay-script",
    };
  }

  /**
   * Tell which agent is calling, from the first line of its instructions.
   *
   * :param request: The runtime's request.
   * :return: "front", "work_reviewer", "publisher_agent" or "reviewer" (a hired
   *     reviewer site's agent, known by its name or its review tool).
   */
  static agentOf(request) {
    const system = (request.messages || []).find((m) => m.role === "system")?.content || "";
    const tools = (request.tools || []).map((tool) => tool.function?.name || tool.name || "");
    if (system.includes("You are release_reviewer") || tools.includes("website_review_release_card")) {
      return "reviewer";
    }
    if (system.includes("You are work_reviewer")) {
      return "work_reviewer";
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
      if (Array.isArray(step)) {
        queue.unshift(...step);
        continue;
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
   * Fold tool results this call received into the script's state, so every later
   * argument works from real ids and the real queue version.
   *
   * :param messages: The messages the runtime sent with this call.
   */
  static observe(messages) {
    for (const message of messages || []) {
      if (message.role !== "tool" || DemoReplay.seenResults.has(message)) {
        continue;
      }
      DemoReplay.seenResults.add(message);
      let reply = null;
      try {
        reply = JSON.parse(message.content);
      } catch {
        continue;
      }
      // A declined dispatch is the visitor's answer, not a failure: remember it, so the
      // closing message can say the queue was left as it was.
      if (reply?.status === "cancelled" && String(reply.action || "").endsWith("submit_demo_job")) {
        DemoReplay.state.declined = true;
      }
      const result = reply?.status === "succeeded" ? reply.result : null;
      if (!result || typeof result !== "object") {
        continue;
      }
      // Keep each action's latest result, so the scripted text can report what really
      // happened instead of what the script hoped.
      const action = String(reply.action || "").split("#").pop();
      if (action) {
        DemoReplay.state.lastResult[action] = result;
      }
      if (result.queue) {
        DemoReplay.state.version = result.queue.version;
        DemoReplay.state.items = result.queue.items;
      }
      if (result.job) {
        DemoReplay.state.job = result.job;
      }
      if (result.byStatus) {
        DemoReplay.state.metrics = result;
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
