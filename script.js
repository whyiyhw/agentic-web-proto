// OPC Fleet Studio's page: the agent roster, the task queue with each task's release
// card, the demo job form and the dispatch receipt. The page's own buttons and form, and
// the assistant (site-actions.js and site.js), call the same methods on App.page, so both
// follow one set of rules.
import { Hiring, HiringBoard } from "./hiring.js";

// The verdicts this page got by calling the current Reviewer's bridge itself, by task id:
// {card, verdict, cardSha256, localSha256, policyVersion, reviewerOrigin}. Only
// verifyCard() writes here, and only the dispatch gate reads it. It is not exported and
// hangs off no object, so neither a model nor a script that edits task.review can change
// what the gate sees. task.review is the copy the page and the assistant show.
const directReviews = new Map();

/**
 * Runs the OPC Fleet Studio page and keeps its state in page memory.
 *
 * One instance, App.page, exists per page. Its operations check their whole input
 * first, refuse by returning {ok: false, reason, field} and change nothing then. Focus
 * moves and form resets stay in the page's own handlers, so the assistant never moves
 * focus or erases what the visitor typed.
 */
export class App {
  /**
   * The roster, by the plan's org chart: this site's front desk, Builder and Publisher,
   * then the hired positions. This is the data the assistant reads. network names the
   * agent or link slot in opc_fleet_console.hocon that does the job. hired marks a
   * position held by another site (hiring.js). assignable marks the agents a task can be
   * queued for: Builder and Publisher only. Status is a demo state.
   */
  static AGENTS = [
    {
      id: "frontdesk",
      name: "Front desk",
      role: "This site · the assistant",
      skill: "Talks with you, hands work to Builder and Publisher, sends cards to the hired sites once you agree, and submits the demo job.",
      status: "ready",
      network: "opc_fleet_assistant",
      hired: false,
      assignable: false,
    },
    {
      id: "builder",
      name: "Builder",
      role: "This site · software construction",
      skill: "Builds the work and drafts each task's release card: a title, one claim and its source.",
      status: "ready",
      network: "release_builder",
      hired: false,
      assignable: true,
    },
    {
      id: "publisher",
      name: "Publisher",
      role: "This site · distribution",
      skill: "Turns a release card that passed review into a short release note or blog intro.",
      status: "ready",
      network: "publisher_agent",
      hired: false,
      assignable: true,
    },
    {
      id: "reviewer",
      name: "Reviewer",
      role: "Hired site · release review",
      skill: "Another site checks each release card. Only its verdict, fetched by this page, can unlock the dispatch.",
      status: "hired",
      network: "reviewer",
      hired: true,
      assignable: false,
    },
    {
      id: "recruiter",
      name: "Recruiter",
      role: "Hired site · finds agent sites",
      skill: "Another site searches the open agentic web for sites to hire. It only suggests.",
      status: "hired",
      network: "recruiter",
      hired: true,
      assignable: false,
    },
  ];

  /**
   * The statuses a task can hold, in the order work flows.
   */
  static STATUSES = ["queued", "running", "review", "done"];

  /**
   * The moves set_task_status may make, one entry per status. Work goes
   * queued → running → review → done. Saving a release card puts a task in review, and
   * only the hired Reviewer's verdict, fetched by verifyCard(), moves it on: a pass makes
   * it done, a send-back puts it back to running. Any other move is refused, so the loop
   * stays closed.
   */
  static TRANSITIONS = {
    queued: ["running"],
    running: ["review"],
    review: [],
    done: [],
  };

  /**
   * The longest release card, in characters after normalizing: the Reviewer's request is
   * "Review this card: <card>", and the consent card shows only 140 characters.
   */
  static MAX_CARD = 110;

  /**
   * Characters a reader cannot see: Unicode's default-ignorable code points (zero-width
   * spaces and joiners, variation selectors, the combining grapheme joiner, Hangul fillers),
   * bare emoji modifiers, other format and control characters, private-use and unassigned
   * code points; and a combining mark left on a Latin letter, any number (\p{N}),
   * punctuation, symbol, separator or start of string after NFC. Hidden inside a word
   * ("guaran<U+034F>teed") or on punctuation ("#<U+0301>1") they would hide it from the
   * Reviewer's rules. The Review Desk sends such cards back too (R1, rules 2026-12-15.7);
   * the page refuses them first.
   */
  static INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}\p{Cf}\p{Cc}\p{Co}\p{Cn}]|(?:^|[\p{Script=Latin}\p{N}\p{P}\p{S}\p{Z}])\p{M}/u;

  /**
   * SI units that pair a Latin prefix or suffix with Greek µ/μ or Ω/Ω, which are plain
   * text when not glued into a larger word.
   */
  static SI_UNIT = /(?<![\p{L}\p{M}])(?:[kMGTmnpuµμ]?[ΩΩ]|[µμ](?:s|m|g|l|L|A|V|W|F|H|J|N|C|T|M|Pa|mol|bar|Hz))(?![\p{L}\p{M}])/gu;

  /**
   * Look-alike letters: a word mixing Latin with any other script ("fаster" with Cyrillic
   * а, "nо" with Cyrillic о, "gսaranteed" with Armenian ս), IPA/small-cap homoglyphs
   * ("ɡuaranteed", "2ꭓ", "faꜱter"), or a Cyrillic/Greek/Armenian/Cherokee/Lisu letter
   * next to a digit (with or without a separator). The same test as the Review Desk's R1.
   */
  static MIXED_SCRIPT = /(?=[\p{L}\p{M}]*\p{Script=Latin})(?=[\p{L}\p{M}]*[\p{L}--\p{Script=Latin}])[\p{L}\p{M}]+|[\u0250-\u02AF\u1D00-\u1D25\uA730\uA731\uAB53]|\p{Nd}[\s·\-]*[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}](?![\p{L}\p{M}])|(?<![\p{L}\p{M}])[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}][\s·\-]*\p{Nd}|\p{Nd}[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}]|[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}]\p{Nd}/v;

  /**
   * Assigned emoji sequences (excluding unassigned \p{Cn} code points): pictographs with
   * optional skin-tone modifier, variation selector and ZWJ chains; keycap sequences (with
   * or without U+FE0F); and two-letter regional flags.
   */
  static EMOJI = /(?:[\p{Extended_Pictographic}--\p{Cn}]\p{Emoji_Modifier}?\uFE0F?(?:\u200D[\p{Extended_Pictographic}--\p{Cn}]\p{Emoji_Modifier}?\uFE0F?)*|[0-9#*]\uFE0F?\u20E3|\p{Regional_Indicator}{2})/gv;

  /**
   * How long the direct call to the Reviewer's bridge may take, in milliseconds, for the
   * handshake and again for the answer.
   */
  static VERIFY_TIMEOUT_MS = 8000;

  /**
   * The most findings of one verdict the page keeps and shows, and the most characters
   * of each finding's text. A Reviewer's answer is another site's data; these bounds
   * keep a long one from flooding the queue, the chat or the receipt.
   */
  static MAX_FINDINGS = 10;
  static MAX_FINDING_TEXT = 200;

  /**
   * The task priorities the form offers.
   */
  static PRIORITIES = ["high", "normal", "low"];

  /**
   * The one-click presets: each queues a ready-made set of tasks for one story. With
   * Demo Replay on (replay.js), the preset then runs through the review loop and the
   * demo dispatch automatically, driven by the scripted model.
   */
  static PRESETS = [
    {
      name: "December shipping week",
      tasks: [
        {title: "Ship the dark mode toggle", assignee: "builder", priority: "high"},
        {title: "Regression pass on the checkout flow", assignee: "builder", priority: "normal"},
        {title: "Write the December changelog post", assignee: "publisher", priority: "normal"},
      ],
    },
    {
      name: "Minigame launch",
      tasks: [
        {title: "Polish the minigame touch controls", assignee: "builder", priority: "high"},
        {title: "Playtest and balance level 3", assignee: "builder", priority: "normal"},
        {title: "Draft the launch post for the blog", assignee: "publisher", priority: "normal"},
      ],
    },
    {
      name: "Content sprint",
      tasks: [
        {title: "Outline the agentic web explainer post", assignee: "publisher", priority: "high"},
        {title: "Cut the 60-second bilibili teaser script", assignee: "publisher", priority: "normal"},
        {title: "Fact-check the fleet metrics post", assignee: "publisher", priority: "normal"},
      ],
    },
  ];

  /**
   * Facts that only the page's HTML holds, by topic, with the id of the element that
   * holds each one.
   */
  static FACTS = {
    demo: "demo-note",
    fleet: "fleet-note",
    scope: "scope-note",
    workflow: "workflow-note",
    handoff: "handoff-note",
  };

  /**
   * The page object that the page, site-actions.js and site.js share. Set once below.
   */
  static page = null;

  /**
   * A fixed clock for tests, as a date-time string such as "2026-12-14T09:30:00", or
   * null for the real clock.
   */
  static fixedNow = null;

  /**
   * Set up the empty queue and find the page's elements.
   */
  constructor() {
    // Task queue: task id -> task, in the order the tasks were queued.
    this.tasks = new Map();
    // Goes up on every queue change, so a job never uses a queue the visitor did not see.
    this.version = 0;
    // The next task number, so ids stay stable while queued tasks stay in the map.
    this.taskSeq = 101;
    // Release cards typed beside a task, kept across queue rebuilds (renderQueue rebuilds
    // on every change). taskId -> draft text.
    this.cardDrafts = new Map();
    // The tasks whose card is being verified now, so one card is never sent twice at once.
    this.verifying = new Set();
    this.latestJob = null;
    this.form = document.querySelector("#task-form");
    this.titleField = document.querySelector("#task-title");
    this.assigneeField = document.querySelector("#task-assignee");
    this.priorityField = document.querySelector("#task-priority");
    this.taskList = document.querySelector("#task-items");
    this.jobForm = document.querySelector("#job-form");
    this.jobNameField = document.querySelector("#job-name");
    this.confirmation = document.querySelector("#confirmation");
  }

  /**
   * Return the current time, or the fixed test clock when one is set.
   *
   * :return: The current date and time.
   */
  static now() {
    return App.fixedNow === null ? new Date() : new Date(App.fixedNow);
  }

  /**
   * Find an agent by id.
   *
   * :param id: The agent id.
   * :return: The agent, or null when no agent has that id.
   */
  static findAgent(id) {
    for (const agent of App.AGENTS) {
      if (agent.id === id) {
        return agent;
      }
    }
    return null;
  }

  /**
   * Build a refusal: nothing changed, and the reason says what to fix.
   *
   * :param reason: The message for the visitor.
   * :param field: The input the message is about.
   * :return: The refusal.
   */
  static refusal(reason, field) {
    return {
      ok: false,
      reason: reason,
      field: field,
    };
  }

  /**
   * Collapse the white space in page text, as a reader sees it.
   *
   * :param text: The text.
   * :return: The text on one line, trimmed.
   */
  static plain(text) {
    return String(text).replace(/\s+/g, " ").trim();
  }

  /**
   * Create an element with optional text and class. textContent keeps visitor input as data.
   *
   * :param tag: The tag name.
   * :param text: The text, or undefined for none.
   * :param className: The class, or undefined for none.
   * :return: The new element.
   */
  static element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) {
      node.textContent = text;
    }
    if (className) {
      node.className = className;
    }
    return node;
  }

  /**
   * Create a button with an accessible label.
   *
   * :param text: The visible text.
   * :param label: The aria-label.
   * :param handler: The click handler.
   * :return: The new button.
   */
  static button(text, label, handler) {
    const node = App.element("button", text);
    node.type = "button";
    node.setAttribute("aria-label", label);
    node.addEventListener("click", handler);
    return node;
  }

  /**
   * Create a labelled step button for one task, such as Start or Approve. The class
   * keeps the control row's small square style from squeezing the words.
   *
   * :param text: The visible text.
   * :param label: The aria-label.
   * :param handler: The click handler.
   * :return: The new button.
   */
  static taskStepButton(text, label, handler) {
    const node = App.button(text, label, handler);
    node.className = "task-step";
    return node;
  }

  /**
   * Connect the forms and render the roster, the preset buttons and the empty queue.
   */
  start() {
    this.form.addEventListener("input", this.clearMessage.bind(this));
    this.form.addEventListener("submit", this.onSubmit.bind(this));
    this.jobForm.addEventListener("submit", this.onJobSubmit.bind(this));
    this.jobNameField.addEventListener("input", this.clearMessage.bind(this));
    // Hiring, replacing or regrading the Reviewer changes what the dispatch gate accepts,
    // and the roster names who holds each hired position. A budget change alone leaves
    // the queue as it is, so a card being typed keeps its focus.
    this.reviewerKey = App.reviewerKey(Hiring.contractor("reviewer"));
    document.addEventListener("opc:hiring", this.onHiring.bind(this));
    document.addEventListener("opc:hiring", this.renderRoster.bind(this));
    this.renderRoster();
    this.renderPresets();
    this.renderQueue();
  }

  /**
   * Redraw the queue when a change of the hiring state touches the dispatch gate: who
   * the Reviewer is, its tier, its bridge or its rules version.
   *
   * :param event: The "opc:hiring" event, with the hiring snapshot as detail.
   */
  onHiring(event) {
    const position = event.detail.positions.find((item) => item.key === "reviewer");
    const key = App.reviewerKey(position ? position.contractor : null);
    if (key !== this.reviewerKey) {
      this.reviewerKey = key;
      this.renderQueue();
    }
  }

  /**
   * Name what the dispatch gate reads of the Reviewer, to tell when it changed.
   *
   * :param contractor: The Reviewer, or null.
   * :return: A string that changes only with those fields.
   */
  static reviewerKey(contractor) {
    if (contractor === null) {
      return "vacant";
    }
    return JSON.stringify([contractor.networkUrl, contractor.origin, contractor.tier, contractor.bridgeUrl, contractor.policyVersion]);
  }

  /**
   * List the ids of the agents a task can be assigned to: Builder and Publisher, not the
   * front desk or the hired sites. For the assistant's action schemas.
   *
   * :return: The ids in roster order.
   */
  agentIds() {
    const ids = [];
    for (const agent of App.AGENTS) {
      if (agent.assignable) {
        ids.push(agent.id);
      }
    }
    return ids;
  }

  /**
   * Render the roster in two groups, this site's agents and the hired positions, one
   * card per agent with its role and what it does. A hired position's card names the
   * site that holds it now, with its domain and tier, or says it is vacant.
   */
  renderRoster() {
    const list = document.querySelector("#fleet-roster");
    list.replaceChildren();
    for (const [hired, label] of [[false, "This site"], [true, "Hired"]]) {
      list.append(App.element("h3", label, "roster-group"));
      for (const agent of App.AGENTS) {
        if (agent.hired !== hired) {
          continue;
        }
        const article = App.element("article", undefined, "menu-item");
        article.dataset.agent = agent.id;
        const heading = App.element("div", undefined, "item-heading");
        heading.append(App.element("h3", agent.name),
          App.element("strong", agent.status, `agent-status ${agent.status}`));
        article.append(heading, App.element("p", agent.role, "dietary"),
          App.element("p", agent.skill));
        if (hired) {
          const contractor = Hiring.contractor(agent.id);
          article.append(App.element("p", contractor === null
            ? "Vacant: hire a site on the hiring board."
            : `Held by ${Hiring.label(contractor)} · ${contractor.tier}`, "roster-holder"));
        }
        list.append(article);
      }
    }
  }

  /**
   * Read the page's data and state for the assistant: today's date and time, the roster,
   * the page-only facts, the task queue with its version and the latest demo job in this
   * tab.
   *
   * :return: The state as plain JSON, with copies rather than live objects.
   */
  getState() {
    return {
      today: App.today(),
      agents: App.rosterState(),
      pageFacts: this.pageFacts(),
      queue: this.queueState(),
      dispatch: this.dispatchGate(),
      latestJob: this.latestJob === null ? null : JSON.parse(JSON.stringify(this.latestJob)),
    };
  }

  /**
   * Describe today, worked out from the clock each time, since the page may stay open
   * past midnight.
   *
   * :return: The date as YYYY-MM-DD, the same day with its weekday, and the time as HH:MM.
   */
  static today() {
    const now = App.now();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const hours = String(now.getHours()).padStart(2, "0");
    const minutes = String(now.getMinutes()).padStart(2, "0");
    return {
      date: `${now.getFullYear()}-${month}-${day}`,
      day: new Intl.DateTimeFormat("en-US", {
        weekday: "long",
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(now),
      time: `${hours}:${minutes}`,
    };
  }

  /**
   * Describe the roster as the page shows it.
   *
   * :return: One entry per agent.
   */
  static rosterState() {
    const roster = [];
    for (const agent of App.AGENTS) {
      roster.push({
        id: agent.id,
        name: agent.name,
        role: agent.role,
        skill: agent.skill,
        status: agent.status,
        network: agent.network,
        hired: agent.hired,
      });
    }
    return roster;
  }

  /**
   * Read the facts that only the page's HTML holds, with each link's address.
   *
   * :return: The facts by topic, each with its text and links.
   */
  pageFacts() {
    return App.factsIn(document);
  }

  /**
   * Read the page's facts from a document of the page: the page itself, or the copy the
   * action bridge fetches (bridge/bridge-actions.js).
   *
   * :param doc: The page's document.
   * :return: The facts by topic, each with its text and links.
   */
  static factsIn(doc) {
    const facts = {};
    for (const [topic, id] of Object.entries(App.FACTS)) {
      facts[topic] = App.fact(doc.querySelector(`#${id}`));
    }
    return facts;
  }

  /**
   * Read one page element's text and the address of each link in it.
   *
   * :param element: The element.
   * :return: The text and the links.
   */
  static fact(element) {
    const links = [];
    // textContent leaves out a link's address, so read each href too.
    for (const link of element.querySelectorAll("a")) {
      links.push({
        text: App.plain(link.textContent),
        href: link.href,
      });
    }
    return {
      text: App.plain(element.textContent),
      links: links,
    };
  }

  /**
   * Describe the task queue: its version and each task, as the page shows them.
   *
   * :return: The queue as plain JSON.
   */
  queueState() {
    return {
      version: this.version,
      items: this.taskLines(),
    };
  }

  /**
   * List the queued tasks in the order they were queued.
   *
   * :return: One entry per task, with its release card, the Reviewer's last verdict on
   *   it as this page fetched it, the feedback and how often the Reviewer sent it back.
   */
  taskLines() {
    const lines = [];
    for (const task of this.tasks.values()) {
      lines.push({
        id: task.id,
        title: task.title,
        assignee: task.assignee,
        assigneeName: (App.findAgent(task.assignee) || {}).name || task.assignee,
        priority: task.priority,
        status: task.status,
        card: task.card,
        cardSha256: task.cardSha256,
        review: task.review === null ? null : JSON.parse(JSON.stringify(task.review)),
        feedback: task.feedback || "",
        rejections: task.rejections,
      });
    }
    return lines;
  }

  /**
   * Queue one task after checking it.
   *
   * :param details: title, assignee and priority.
   * :return: {ok: true, task, queue} with the new version, or a refusal.
   */
  queueTask(details) {
    const title = String(details.title || "").trim();
    if (!title) {
      return App.refusal("Please give the task a short title.", "title");
    }
    if (title.length > 120) {
      return App.refusal("Keep the title under 120 characters.", "title");
    }
    if (!this.agentIds().includes(details.assignee)) {
      return App.refusal(`Assign the task to one of this site's agents: ${this.agentIds().join(", ")}.`, "assignee");
    }
    if (!App.PRIORITIES.includes(details.priority)) {
      return App.refusal("Choose the priority high, normal or low.", "priority");
    }
    const task = {
      id: `T-${this.taskSeq}`,
      title: title,
      assignee: details.assignee,
      assigneeName: App.findAgent(details.assignee).name,
      priority: details.priority,
      status: "queued",
      card: null,
      cardSha256: null,
      review: null,
      feedback: null,
      rejections: 0,
    };
    this.taskSeq += 1;
    this.tasks.set(task.id, task);
    this.version += 1;
    this.renderQueue();
    document.querySelector("#queue-status").textContent =
      `Queued ${task.id} "${task.title}" for ${task.assigneeName}.`;
    return {
      ok: true,
      task: JSON.parse(JSON.stringify(task)),
      queue: this.queueState(),
    };
  }

  /**
   * Change one task's status after checking the input, the queue version and the
   * transition. Work follows queued → running → review, and a task goes to review only
   * with a release card. The Reviewer's verdict moves it on from there (verifyCard).
   *
   * :param args: taskId, status and expectedVersion.
   * :return: {ok: true, task, queue}, or a refusal.
   */
  setTaskStatus(args) {
    const task = this.tasks.get(args.taskId);
    if (!task) {
      return App.refusal(`The queue has no task with the id "${args.taskId}".`, "taskId");
    }
    if (!App.STATUSES.includes(args.status)) {
      return App.refusal("Set the status queued, running, review or done.", "status");
    }
    if (args.expectedVersion !== this.version) {
      return App.refusal("The queue has changed since it was read. Read it again and check it with the visitor before changing a task.", "expectedVersion");
    }
    if (!App.TRANSITIONS[task.status].includes(args.status)) {
      return App.refusal(`A ${task.status} task cannot move to ${args.status}. Tasks follow queued → running → review → done, and only the hired Reviewer's verdict moves a task on from review: verify its card.`, "status");
    }
    if (args.status === "review" && !task.card) {
      return App.refusal(`Save a release card for ${task.id} first: the Reviewer checks the card.`, "card");
    }
    task.status = args.status;
    this.version += 1;
    this.renderQueue();
    document.querySelector("#queue-status").textContent =
      `${task.id} "${task.title}" is now ${task.status}.`;
    return {
      ok: true,
      task: JSON.parse(JSON.stringify(task)),
      queue: this.queueState(),
    };
  }

  /**
   * Submit one running task for review, through the page's own status operation.
   *
   * :param args: taskId and expectedVersion.
   * :return: {ok: true, task, queue}, or a refusal.
   */
  submitForReview(args) {
    return this.setTaskStatus({...args, status: "review"});
  }

  /**
   * Save the release card for one task, after checking it: the card is one line of at
   * most MAX_CARD characters in plain text (no INVISIBLE character, no MIXED_SCRIPT
   * word), kept in the form the Reviewer hashes. A new card clears the
   * last verdict, since that verdict was about other text, and puts the task in review.
   *
   * :param args: taskId and card.
   * :return: A promise of {ok: true, task, queue}, or a refusal.
   */
  async saveCard(args) {
    const task = this.tasks.get(args.taskId);
    if (!task) {
      return App.refusal(`The queue has no task with the id "${args.taskId}".`, "taskId");
    }
    if (task.status === "done") {
      return App.refusal(`${task.id} is done: its card already passed review.`, "taskId");
    }
    // The Reviewer hashes the card in this form (contractor-probe.js loads the runtime,
    // so it is imported only when a card is saved or verified).
    const { ReleaseReviewContract } = await import("./contractor-probe.js");
    const card = ReleaseReviewContract.normalize(args.card);
    if (!card) {
      return App.refusal("Write the card: Title | Claim: one claim | Source: a link or none.", "card");
    }
    if (card.length > App.MAX_CARD) {
      return App.refusal(`The card is ${card.length} characters. Keep it to ${App.MAX_CARD} or fewer, so the visitor sees all of it on the Reviewer's consent card.`, "card");
    }
    const text = card.replace(App.EMOJI, "");
    const hidden = text.match(App.INVISIBLE);
    if (hidden) {
      const chars = [...hidden[0]];
      const code = chars[chars.length - 1].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      return App.refusal(`The card has an invisible character (U+${code}). Write it in plain text, with nothing hidden.`, "card");
    }
    const mixed = text.replace(App.SI_UNIT, "").match(App.MIXED_SCRIPT);
    if (mixed) {
      return App.refusal(`"${mixed[0]}" mixes letters from another alphabet into a Latin word or number. Retype it in plain Latin letters.`, "card");
    }
    // The task may have gone while the hash module loaded.
    if (this.tasks.get(task.id) !== task) {
      return App.refusal(`The queue has no task with the id "${args.taskId}".`, "taskId");
    }
    task.card = card;
    task.cardSha256 = await ReleaseReviewContract.sha256(card);
    task.review = null;
    directReviews.delete(task.id);
    task.status = "review";
    this.version += 1;
    this.renderQueue();
    document.querySelector("#queue-status").textContent =
      `Saved the release card for ${task.id}. It waits for the Reviewer.`;
    return {
      ok: true,
      task: JSON.parse(JSON.stringify(task)),
      queue: this.queueState(),
    };
  }

  /**
   * Have the current Reviewer check one task's card, called by this page, not by a
   * model. First the page's own dialog shows where the card goes and its exact text. Only
   * if the visitor agrees does the page call review_release_card on the Reviewer's
   * bridge, keep the answer for the dispatch gate and show it in task.review. A pass makes
   * the task done; a send-back puts it back to running with the findings. Verifying calls
   * no model and uses none of the Reviewer's budget.
   *
   * An interview of the Reviewer that is running (such as the one on load) is waited
   * for first, so a recorded grade never stands in for a fresh one. The answer counts
   * only for the card and the Reviewer it was asked about: if either changed while the
   * page waited, it is dropped. An answer under rules other than those the Reviewer was
   * hired on makes the page interview the Reviewer again, so the gate compares the
   * verdict with the rules the Reviewer gives now.
   *
   * :param taskId: The task id.
   * :param signal: An AbortSignal that ends the wait, such as the action's, or undefined.
   * :return: A promise of {ok: true, task, review, dispatch, queue};
   *   {ok: false, status: "cancelled", reason} when the visitor declines; or a refusal.
   */
  async verifyCard(taskId, signal) {
    const task = this.tasks.get(taskId);
    if (!task) {
      return App.refusal(`The queue has no task with the id "${taskId}".`, "taskId");
    }
    if (!task.card) {
      return App.refusal(`${task.id} has no release card yet. Have Builder save one first.`, "card");
    }
    let reviewer = Hiring.contractor("reviewer");
    const interviewing = reviewer && HiringBoard.pending.get(`reviewer::${reviewer.networkUrl}`);
    if (interviewing) {
      await interviewing.catch(() => null);
      reviewer = Hiring.contractor("reviewer");
    }
    if (reviewer === null) {
      return App.refusal("No Reviewer is hired. Hire one on the hiring board first.", "reviewer");
    }
    if (reviewer.tier !== "qualified" || !reviewer.bridgeUrl) {
      return App.refusal(`The Reviewer ${reviewer.origin} is ${reviewer.tier}: it gives no verdict this page can check. Hire a qualified Reviewer.`, "reviewer");
    }
    if (this.verifying.has(task.id)) {
      return App.refusal(`${task.id}'s card is already being verified.`, "taskId");
    }
    this.verifying.add(task.id);
    try {
      const card = task.card;
      // site.js has the page's confirmation dialog. It imports this file, so load it here,
      // once both have run.
      const { AssistantMount } = await import("./site.js");
      const agreed = await AssistantMount.confirmVerify(task.id, card, reviewer);
      if (!agreed || (signal && signal.aborted)) {
        return {
          ok: false,
          status: "cancelled",
          reason: "The visitor did not send the card. Nobody was contacted, and the review is unchanged.",
        };
      }
      if (this.tasks.get(task.id) !== task || task.card !== card) {
        return App.refusal(`${task.id}'s card changed while the dialog was open. Verify the new card.`, "card");
      }
      const current = Hiring.contractor("reviewer");
      if (current === null || current.origin !== reviewer.origin) {
        return App.refusal("The Reviewer changed while the dialog was open. Verify again with the new one.", "reviewer");
      }
      let answer = null;
      try {
        answer = await App.askReviewer(reviewer.bridgeUrl, card);
      } catch (error) {
        return App.refusal(`Could not get a verdict from ${reviewer.origin}: ${error.message} The review is unchanged.`, "reviewer");
      }
      // The card or the Reviewer may have changed while the page waited for the answer.
      if (this.tasks.get(task.id) !== task || task.card !== card) {
        return App.refusal(`${task.id}'s card changed while the Reviewer was answering, so that verdict was not kept. Verify the new card.`, "card");
      }
      const answering = Hiring.contractor("reviewer");
      if (answering === null || answering.origin !== reviewer.origin) {
        return App.refusal("The Reviewer changed while it was answering, so that verdict was not kept. Verify again with the new one.", "reviewer");
      }
      const valid = answer !== null && typeof answer === "object"
        && answer.contract === Hiring.POSITIONS.reviewer.contract
        && (answer.verdict === "pass" || answer.verdict === "send_back")
        && Array.isArray(answer.findings)
        && typeof answer.card_sha256 === "string"
        && typeof answer.policy_version === "string";
      if (!valid) {
        return App.refusal(`${reviewer.origin} did not answer in the ${Hiring.POSITIONS.reviewer.contract} format. The review is unchanged.`, "reviewer");
      }
      const findings = [];
      for (const finding of answer.findings.slice(0, App.MAX_FINDINGS)) {
        findings.push({
          id: String(finding && finding.id).slice(0, 40),
          field: String(finding && finding.field).slice(0, 40),
          message: String(finding && finding.message).slice(0, App.MAX_FINDING_TEXT),
        });
      }
      if (answer.findings.length > App.MAX_FINDINGS) {
        findings.push({id: "…", field: "card", message: `${answer.findings.length - App.MAX_FINDINGS} more findings not shown.`});
      }
      const policyVersion = answer.policy_version.slice(0, Hiring.MAX_POLICY_VERSION);
      // Hash the card that was sent here again, rather than trust a field on the task.
      const { ReleaseReviewContract } = await import("./contractor-probe.js");
      directReviews.set(task.id, {
        card: card,
        verdict: answer.verdict,
        cardSha256: answer.card_sha256,
        localSha256: await ReleaseReviewContract.sha256(card),
        policyVersion: policyVersion,
        reviewerOrigin: reviewer.origin,
      });
      task.review = {
        verdict: answer.verdict,
        findings: findings,
        card_sha256: answer.card_sha256.slice(0, 64),
        policy_version: policyVersion,
        reviewer_origin: reviewer.origin,
        verified_at: App.now().toISOString(),
      };
      if (answer.verdict === "pass") {
        task.status = "done";
      } else {
        task.status = "running";
        task.feedback = findings.map((finding) => `${finding.id}: ${finding.message}`).join(" ");
        task.rejections += 1;
      }
      this.version += 1;
      this.renderQueue();
      // The hiring board colors the line to the Reviewer from this direct verdict.
      document.dispatchEvent(new CustomEvent("opc:review", {
        detail: {taskId: task.id, verdict: answer.verdict, reviewerOrigin: reviewer.origin},
      }));
      let status = answer.verdict === "pass"
        ? `${reviewer.origin} passed the card for ${task.id}.`
        : `${reviewer.origin} sent the card for ${task.id} back.`;
      if (policyVersion !== answering.policyVersion) {
        // The Reviewer publishes new rules. Only a new interview moves the rules version
        // the gate compares with; its work samples check the new rules too.
        await HiringBoard.interview("reviewer", answering.networkUrl);
        const now = Hiring.contractor("reviewer");
        status += now !== null && now.origin === reviewer.origin
          ? ` It answered under rules ${policyVersion}, not ${answering.policyVersion}, so the page interviewed it again: ${now.tier}, rules ${now.policyVersion || "none"}.`
          : ` It answered under rules ${policyVersion}, not ${answering.policyVersion}; the page interviewed it again.`;
        this.renderQueue();
      }
      document.querySelector("#queue-status").textContent = status;
      return {
        ok: true,
        task: JSON.parse(JSON.stringify(task)),
        review: JSON.parse(JSON.stringify(task.review)),
        dispatch: this.dispatchGate(),
        queue: this.queueState(),
      };
    } finally {
      this.verifying.delete(task.id);
    }
  }

  /**
   * Call review_release_card on a Reviewer's action bridge from this page, as the runtime
   * calls a partner's bridge, but with no model in between.
   *
   * :param bridgeUrl: The Reviewer's bridge page.
   * :param card: The card, as saved.
   * :return: A promise of the bridge's answer.
   * :raises Error: When the bridge cannot be reached, refuses or does not answer in time.
   */
  static async askReviewer(bridgeUrl, card) {
    const { ActionBridgeClient } = await import("./runtime/action-transport.js");
    const client = new ActionBridgeClient(bridgeUrl, "Reviewer");
    let timer = null;
    const within = (promise, what) => Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} took longer than ${App.VERIFY_TIMEOUT_MS / 1000} seconds.`)), App.VERIFY_TIMEOUT_MS);
    })]).finally(() => clearTimeout(timer));
    try {
      await within(client.connect(false), "The bridge's handshake");
      return await within(client.request("execute", {
        name: Hiring.POSITIONS.reviewer.action,
        args: {card: card},
        requestId: crypto.randomUUID(),
        slyData: {},
      }), "The Reviewer's answer");
    } finally {
      client.dispose();
    }
  }

  /**
   * Say why one task's card does not count toward the dispatch: the verdict this page
   * fetched must be a pass for this exact card, from the current Reviewer, under the
   * rules version recorded when it was hired, and the Reviewer's hash must match the hash
   * computed here.
   *
   * :param task: The task.
   * :param reviewer: The current Reviewer, from Hiring.contractor("reviewer").
   * :return: "" when the card counts, otherwise the reason.
   */
  static cardProblem(task, reviewer) {
    if (!task.card) {
      return `${task.id} has no release card yet.`;
    }
    const record = directReviews.get(task.id);
    if (!record || record.card !== task.card) {
      return `${task.id}'s card has not been verified with the Reviewer yet.`;
    }
    if (record.reviewerOrigin !== reviewer.origin) {
      return `${task.id} was verified by ${record.reviewerOrigin}, not by the current Reviewer ${reviewer.origin}. Verify it again.`;
    }
    if (record.policyVersion !== reviewer.policyVersion) {
      return `${task.id} was checked under rules ${record.policyVersion}; the Reviewer was hired on rules ${reviewer.policyVersion}. Verify it again.`;
    }
    if (record.cardSha256 !== record.localSha256) {
      return `The Reviewer's hash for ${task.id} does not match this card.`;
    }
    if (record.verdict !== "pass") {
      return `The Reviewer sent ${task.id}'s card back. Fix the card and verify it again.`;
    }
    return "";
  }

  /**
   * The dispatch gate, shared by the page's button and form and by submit_demo_job. It
   * opens only when a qualified Reviewer is hired and every task's card counts
   * (cardProblem). An empty queue is left to checkJob().
   *
   * :return: {ok: true}, or a refusal with the first reason.
   */
  dispatchGate() {
    const reviewer = Hiring.contractor("reviewer");
    if (reviewer === null) {
      return App.refusal("No Reviewer is hired, so no card can be verified.", "review");
    }
    if (reviewer.tier !== "qualified") {
      return App.refusal(`Hire a Reviewer whose verdict this page can fetch from its bridge: ${reviewer.origin} is ${reviewer.tier}, with no sign-off.`, "review");
    }
    const reviewKey = `reviewer::${reviewer.networkUrl}`;
    if (HiringBoard.pending.has(reviewKey) && !HiringBoard.results.has(reviewKey)) {
      return App.refusal("Interviewing the Reviewer now; wait for the live check before dispatching.", "review");
    }
    for (const task of this.tasks.values()) {
      const problem = App.cardProblem(task, reviewer);
      if (problem) {
        return App.refusal(problem, "review");
      }
    }
    return {ok: true};
  }

  /**
   * Count the queue by status and by agent, with how often the reviewer sent work
   * back and the latest demo job in this tab.
   *
   * :return: The metrics as plain JSON.
   */
  getFleetMetrics() {
    const byStatus = {};
    for (const status of App.STATUSES) {
      byStatus[status] = 0;
    }
    const byAgent = {};
    for (const agent of App.AGENTS) {
      byAgent[agent.id] = 0;
    }
    let rejections = 0;
    for (const task of this.tasks.values()) {
      byStatus[task.status] += 1;
      byAgent[task.assignee] = (byAgent[task.assignee] || 0) + 1;
      rejections += task.rejections;
    }
    return {
      tasksTotal: this.tasks.size,
      byStatus: byStatus,
      byAgent: byAgent,
      rejections: rejections,
      latestJob: this.latestJob === null ? null : JSON.parse(JSON.stringify(this.latestJob)),
    };
  }

  /**
   * Render the task queue list, its review controls, the metrics bar and the submit
   * button, then send "opc:queue" for the hiring board. It moves no focus.
   */
  renderQueue() {
    this.taskList.replaceChildren();
    for (const task of this.tasks.values()) {
      const row = App.element("li");
      const line = App.element("div", undefined, "cart-line");
      // The dot only sits between the two words, so a wrapped badge never trails one.
      const meta = App.element("span", undefined, "task-meta");
      meta.append(App.element("span", `${task.assigneeName} · ${task.priority}`),
        App.element("span", task.status, `status-badge ${task.status}`));
      line.append(App.element("strong", `${task.id} ${task.title}`), meta);
      row.append(line, this.taskControls(task), this.taskFeedbackLine(task));
      this.taskList.append(row);
    }
    document.querySelector("#empty-queue").hidden = this.tasks.size > 0;
    // The empty-state picture goes with the message.
    const emptyState = document.querySelector("#queue-empty-state");
    if (emptyState) {
      emptyState.hidden = this.tasks.size > 0;
    }
    document.querySelector("#queue-total").textContent = `${this.tasks.size} ${this.tasks.size === 1 ? "task" : "tasks"}`;
    const gate = this.dispatchGate();
    document.querySelector("#submit-job").disabled = this.tasks.size === 0 || !gate.ok;
    // The muted line under the dispatch button says why it waits.
    const jobHint = document.querySelector("#job-hint");
    if (jobHint) {
      jobHint.textContent = this.tasks.size === 0 ? "Queue at least one task to dispatch." : `Locked: ${gate.reason}`;
      jobHint.hidden = this.tasks.size > 0 && gate.ok;
    }
    this.renderMetrics();
    // The hiring board shows the dispatch gate on the Reviewer's box.
    document.dispatchEvent(new CustomEvent("opc:queue"));
  }

  /**
   * Build the controls one task offers: Start for a queued task, a release card field
   * with Save card until the task is done, and Verify with Reviewer while its card does
   * not count toward the dispatch.
   *
   * :param task: The task.
   * :return: The controls, empty when there is nothing to do.
   */
  taskControls(task) {
    const controls = App.element("div", undefined, "quantity-controls");
    if (task.status === "queued") {
      controls.append(App.taskStepButton("Start", `Start ${task.id}`,
        () => this.moveFromButton(task.id, "running")));
    }
    if (task.status !== "done") {
      const field = App.element("input");
      field.type = "text";
      field.maxLength = 200;
      field.placeholder = "Title | Claim: … | Source: link or none";
      field.className = "review-feedback";
      field.value = this.cardDrafts.get(task.id) ?? task.card ?? "";
      field.addEventListener("input", () => this.cardDrafts.set(task.id, field.value));
      field.setAttribute("aria-label", `Release card for ${task.id}`);
      controls.append(field, App.taskStepButton("Save card", `Save the release card for ${task.id}`,
        () => this.saveCardFromButton(task.id, field.value)));
    }
    const reviewer = Hiring.contractor("reviewer");
    const record = directReviews.get(task.id);
    const sentBack = record && record.card === task.card && record.verdict === "send_back"
      && reviewer !== null && record.reviewerOrigin === reviewer.origin;
    if (task.card && reviewer !== null && !sentBack && App.cardProblem(task, reviewer)) {
      controls.append(App.taskStepButton("Verify with Reviewer", `Verify the card for ${task.id} with the Reviewer`,
        () => this.verifyFromButton(task.id)));
    }
    return controls;
  }

  /**
   * Build the lines under one task: its release card, the Reviewer's verdict as this page
   * fetched it with the findings, why the card does not count yet, and how often the
   * Reviewer sent it back.
   *
   * :param task: The task.
   * :return: The lines, empty when the task has none.
   */
  taskFeedbackLine(task) {
    const extra = App.element("div");
    if (task.card) {
      extra.append(App.element("p", `Release card: ${task.card}`, "task-feedback"));
    }
    if (task.review) {
      const review = task.review;
      extra.append(App.element("p",
        `${review.verdict === "pass" ? "Passed" : "Sent back"} by ${review.reviewer_origin} · rules ${review.policy_version} · card sha256 ${review.card_sha256.slice(0, 12)}…`,
        "task-feedback"));
      for (const finding of review.findings) {
        extra.append(App.element("p", `${finding.id}: ${finding.message}`, "task-feedback"));
      }
    }
    const reviewer = Hiring.contractor("reviewer");
    if (task.card && reviewer !== null) {
      const problem = App.cardProblem(task, reviewer);
      if (problem && task.review && task.review.verdict === "pass") {
        extra.append(App.element("p", problem, "task-feedback"));
      }
    }
    if (task.rejections > 0) {
      extra.append(App.element("p",
        `Sent back by the Reviewer ${task.rejections} ${task.rejections === 1 ? "time" : "times"} so far.`,
        "task-feedback"));
    }
    return extra;
  }

  /**
   * Move one task from a page button: a queued task starts.
   *
   * :param id: The task id.
   * :param status: The status to move it to.
   */
  moveFromButton(id, status) {
    const result = this.setTaskStatus({
      taskId: id,
      status: status,
      expectedVersion: this.version,
    });
    if (!result.ok) {
      document.querySelector("#queue-status").textContent = result.reason;
    }
  }

  /**
   * Save the card typed beside a task, from the page's own button.
   *
   * :param id: The task id.
   * :param card: The card text.
   */
  async saveCardFromButton(id, card) {
    const result = await this.saveCard({taskId: id, card: card});
    if (result.ok) {
      this.cardDrafts.delete(id);
    } else {
      document.querySelector("#queue-status").textContent = result.reason;
    }
  }

  /**
   * Verify one task's card from the page's own button, through the same dialog and
   * direct call as the assistant's verify_release_card.
   *
   * :param id: The task id.
   */
  async verifyFromButton(id) {
    const result = await this.verifyCard(id);
    if (!result.ok) {
      document.querySelector("#queue-status").textContent = result.reason;
    }
  }

  /**
   * Render the metrics bar: the queue by status, how often work was sent back, so the
   * visitor sees the loop's shape at a glance.
   */
  renderMetrics() {
    const metrics = this.getFleetMetrics();
    const parts = [];
    for (const status of App.STATUSES) {
      parts.push(`${status} ${metrics.byStatus[status]}`);
    }
    if (metrics.rejections > 0) {
      parts.push(`sent back ${metrics.rejections}`);
    }
    document.querySelector("#metrics-bar").textContent =
      `Fleet metrics — ${parts.join(" · ")}`;
  }

  /**
   * Render the one-click preset buttons under the task form.
   */
  renderPresets() {
    const list = document.querySelector("#presets");
    for (const preset of App.PRESETS) {
      list.append(App.button(preset.name, `Queue the ${preset.name} preset tasks`,
        this.onPreset.bind(this, preset)));
    }
  }

  /**
   * Queue one preset's tasks through the page's own queue operation — the same rules
   * the form and the assistant follow — prefill the demo job name, and tell Demo
   * Replay (replay.js) so it can run the loop when it is on.
   *
   * :param preset: The preset with its name and tasks.
   */
  onPreset(preset) {
    for (const details of preset.tasks) {
      this.queueTask(details);
    }
    this.jobNameField.value = preset.name;
    document.querySelector("#queue-status").textContent =
      `Queued the ${preset.name} preset: ${preset.tasks.length} tasks.`;
    document.dispatchEvent(new CustomEvent("opc:preset", {
      detail: {preset: JSON.parse(JSON.stringify(preset))},
    }));
  }

  /**
   * Check a demo job against the current queue without submitting it. The confirmation
   * dialog calls this too, so it shows exactly what would be dispatched.
   *
   * :param details: jobName and expectedVersion.
   * :return: A refusal, or {ok: true} with the name, tasks and dispatch plan.
   */
  checkJob(details) {
    if (!this.tasks.size) {
      return App.refusal("The queue is empty. Queue a task to get started.", "queue");
    }
    if (details.expectedVersion !== this.version) {
      return App.refusal("The queue has changed since it was read. Read it again and check it with the visitor before submitting.", "expectedVersion");
    }
    const name = String(details.jobName || "").trim();
    if (!name) {
      return App.refusal("Please give the demo job a name.", "jobName");
    }
    if (name.length > 80) {
      return App.refusal("Keep the job name under 80 characters.", "jobName");
    }
    const lines = this.taskLines();
    const dispatches = {};
    for (const line of lines) {
      (dispatches[line.assigneeName] ??= []).push(`${line.id} ${line.title} (${line.status})`);
    }
    return {
      ok: true,
      name: name,
      tasks: lines,
      dispatches: dispatches,
      plan: Object.entries(dispatches).map(([agent, tasks]) => `${agent}: ${tasks.join("; ")}`).join(" | "),
    };
  }

  /**
   * Make the job from a check that passed, with a new job number. The page and the
   * tests use it.
   *
   * :param check: The result of checkJob() when it passed.
   * :return: The job: its number, name, task lines and dispatch plan.
   */
  static jobFrom(check) {
    const reviewer = Hiring.contractor("reviewer");
    const cards = [];
    for (const line of check.tasks) {
      // The hash the Reviewer answered with, which the gate matched to this page's own.
      cards.push({taskId: line.id, cardSha256: directReviews.get(line.id).cardSha256});
    }
    return {
      jobId: `DEMO-${App.now().getTime()}`,
      name: check.name,
      tasks: check.tasks,
      dispatches: check.dispatches,
      plan: check.plan,
      review: {
        reviewerOrigin: reviewer.origin,
        policyVersion: reviewer.policyVersion,
        cards: cards,
      },
    };
  }

  /**
   * Submit the demo job for the whole queue, show its receipt and clear the queue.
   * Nothing is deployed, billed or run on a real repository. It leaves the page's form
   * and focus alone. The dispatch gate runs first: when it is locked, nothing changes.
   *
   * :param details: The same details as checkJob().
   * :return: {ok: true, job, queue}; {ok: false, refused: true, reason} when the gate is
   *   locked; or a refusal from checkJob().
   */
  submitJob(details) {
    const gate = this.dispatchGate();
    if (!gate.ok) {
      return {...gate, refused: true};
    }
    const check = this.checkJob(details);
    if (!check.ok) {
      return check;
    }
    const job = App.jobFrom(check);
    const summaryEl = document.querySelector("#job-summary");
    summaryEl.replaceChildren(
      App.element("strong", `"${job.name}"`),
      ` — ${job.plan}`
    );
    const reviewEl = document.querySelector("#job-review");
    reviewEl.replaceChildren(
      App.element("span", `Job ${job.jobId}`, "proof-chip"),
      App.element("span", `Reviewer: ${job.review.reviewerOrigin}`, "proof-chip proof-reviewer"),
      App.element("span", `rules ${job.review.policyVersion}`, "proof-chip"),
      ...job.review.cards.map((card) =>
        App.element("span", `card sha256 ${card.taskId} ${card.cardSha256.slice(0, 12)}…`, "proof-chip")
      )
    );
    this.latestJob = job;
    this.tasks.clear();
    this.version += 1;
    this.renderQueue();
    this.jobNameField.setCustomValidity("");
    this.confirmation.hidden = false;
    return {
      ok: true,
      job: JSON.parse(JSON.stringify(job)),
      queue: this.queueState(),
    };
  }

  /**
   * Find the form field a refusal is about.
   *
   * :param field: The refusal's field name.
   * :return: The form field, or null when the refusal is not about one.
   */
  formField(field) {
    if (field === "jobName") {
      return this.jobNameField;
    }
    return null;
  }

  /**
   * Handle the task form: queue the task with what the visitor typed, or show the
   * site's message on the field it is about. Then reset the form.
   *
   * :param event: The submit event.
   */
  onSubmit(event) {
    event.preventDefault();
    const result = this.queueTask({
      title: this.titleField.value,
      assignee: this.assigneeField.value,
      priority: this.priorityField.value,
    });
    if (!result.ok) {
      const field = this.formField(result.field);
      if (field !== null) {
        field.setCustomValidity(result.reason);
        this.form.reportValidity();
      } else {
        document.querySelector("#queue-status").textContent = result.reason;
      }
      return;
    }
    this.form.reset();
  }

  /**
   * Handle the demo job form: submit the job with the queue the visitor sees, or show
   * the site's message on the field it is about. Then reset the form and focus the
   * confirmation.
   *
   * :param event: The submit event.
   */
  onJobSubmit(event) {
    event.preventDefault();
    const result = this.submitJob({
      jobName: this.jobNameField.value,
      expectedVersion: this.version,
    });
    if (!result.ok) {
      const field = this.formField(result.field);
      if (field !== null) {
        field.setCustomValidity(result.reason);
        field.reportValidity();
      } else {
        document.querySelector("#queue-status").textContent = result.reason;
      }
      return;
    }
    this.jobForm.reset();
    this.confirmation.focus();
  }

  /**
   * Clear a field's message as soon as the visitor edits it.
   *
   * :param event: The input event.
   */
  clearMessage(event) {
    event.target.setCustomValidity("");
  }
}

// Start only on the site's page. The action bridge (bridge/bridge-actions.js) imports this
// file for the roster and its helpers, in a frame that has none of the page's elements.
if (typeof document !== "undefined" && document.querySelector("#fleet-roster")) {
  App.page = new App();
  App.page.start();
}
