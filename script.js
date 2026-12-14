// OPC Fleet Studio's page: the agent roster, the task queue, the demo job form and the
// dispatch receipt. The page's own buttons and form, and the assistant (site-actions.js
// and site.js), call the same methods on App.page, so both follow one set of rules.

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
   * The agent roster. This is the data the assistant reads. Status is a demo state:
   * "ready" or "busy".
   */
  static AGENTS = [
    {
      id: "scout",
      name: "Scout",
      role: "Demand radar",
      skill: "Reads GitHub signals, competition calls and trending needs, and writes up what is worth building.",
      status: "ready",
    },
    {
      id: "builder",
      name: "Builder",
      role: "Software construction",
      skill: "Scaffolds apps, writes and refactors code, runs builds and fixes what breaks.",
      status: "ready",
    },
    {
      id: "reviewer",
      name: "Reviewer",
      role: "Independent review",
      skill: "Reviews finished diffs with a second model and lists what to fix before shipping.",
      status: "busy",
    },
    {
      id: "publisher",
      name: "Publisher",
      role: "Distribution",
      skill: "Turns finished work into blog posts, bilibili scripts and release notes.",
      status: "ready",
    },
  ];

  /**
   * The statuses a task can hold, in the order work flows.
   */
  static STATUSES = ["queued", "running", "review", "done"];

  /**
   * The moves a task may make, one entry per status. Work goes
   * queued → running → review → done, and review may go back to running when the
   * reviewer sends it back with feedback. Any other move is refused, so the loop
   * stays closed.
   */
  static TRANSITIONS = {
    queued: ["running"],
    running: ["review"],
    review: ["done", "running"],
    done: [],
  };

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
        {title: "Regression pass on the checkout flow", assignee: "reviewer", priority: "normal"},
        {title: "Write the December changelog post", assignee: "publisher", priority: "normal"},
        {title: "Scan January demand signals", assignee: "scout", priority: "low"},
      ],
    },
    {
      name: "Minigame launch",
      tasks: [
        {title: "Polish the minigame touch controls", assignee: "builder", priority: "high"},
        {title: "Playtest and balance level 3", assignee: "reviewer", priority: "normal"},
        {title: "Draft the launch post for the blog", assignee: "publisher", priority: "normal"},
        {title: "Watch trending mechanics for the next game", assignee: "scout", priority: "low"},
      ],
    },
    {
      name: "Content sprint",
      tasks: [
        {title: "Outline the agentic web explainer post", assignee: "publisher", priority: "high"},
        {title: "Cut the 60-second bilibili teaser script", assignee: "publisher", priority: "normal"},
        {title: "Fact-check the fleet metrics post", assignee: "reviewer", priority: "normal"},
        {title: "Find three demand signals worth a post", assignee: "scout", priority: "low"},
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
    // Review feedback typed beside a task in review, kept across queue rebuilds
    // (renderQueue rebuilds on every change). taskId -> draft text.
    this.reviewDrafts = new Map();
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
    this.renderRoster();
    this.renderPresets();
    this.renderQueue();
  }

  /**
   * List the agent ids, for the assistant's action schemas.
   *
   * :return: The ids in roster order.
   */
  agentIds() {
    const ids = [];
    for (const agent of App.AGENTS) {
      ids.push(agent.id);
    }
    return ids;
  }

  /**
   * Render one article per agent, with its role and what it can do.
   */
  renderRoster() {
    const list = document.querySelector("#fleet-roster");
    for (const agent of App.AGENTS) {
      const article = App.element("article", undefined, "menu-item");
      const heading = App.element("div", undefined, "item-heading");
      heading.append(App.element("h3", agent.name),
        App.element("strong", agent.status, `agent-status ${agent.status}`));
      article.append(heading, App.element("p", agent.role, "dietary"),
        App.element("p", agent.skill));
      list.append(article);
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
   * :return: One entry per task, with its review feedback and how often the reviewer
   *   sent it back.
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
    if (App.findAgent(details.assignee) === null) {
      return App.refusal(`The roster has no agent with the id "${details.assignee}".`, "assignee");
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
   * transition. Work follows queued → running → review → done, and only a review can
   * go back to running, which needs feedback on what to fix.
   *
   * :param args: taskId, status, expectedVersion and, for a send-back, feedback.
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
      return App.refusal(`A ${task.status} task cannot move straight to ${args.status}. Tasks follow queued → running → review → done, and only a review can go back to running, as the reviewer's send-back.`, "status");
    }
    const feedback = String(args.feedback || "").trim();
    if (task.status === "review" && args.status === "running" && !feedback) {
      return App.refusal("Say in a sentence what to fix, so the send-back carries feedback.", "feedback");
    }
    const sentBack = task.status === "review" && args.status === "running";
    task.status = args.status;
    if (sentBack) {
      task.feedback = feedback;
      task.rejections += 1;
    }
    this.version += 1;
    this.renderQueue();
    document.querySelector("#queue-status").textContent = sentBack
      ? `${task.id} "${task.title}" is back to running with the reviewer's feedback.`
      : `${task.id} "${task.title}" is now ${task.status}.`;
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
   * Record the reviewer's verdict on a task in review: approve makes it done,
   * send_back moves it back to running with the feedback the task carries.
   *
   * :param args: taskId, verdict ("approve" or "send_back"), expectedVersion and, for
   *   a send-back, feedback.
   * :return: {ok: true, task, queue}, or a refusal.
   */
  recordReviewVerdict(args) {
    if (args.verdict !== "approve" && args.verdict !== "send_back") {
      return App.refusal('Choose the verdict "approve" or "send_back".', "verdict");
    }
    return this.setTaskStatus({
      taskId: args.taskId,
      status: args.verdict === "approve" ? "done" : "running",
      expectedVersion: args.expectedVersion,
      feedback: args.feedback,
    });
  }

  /**
   * Leave a review note on a task without changing its status.
   *
   * :param args: taskId, feedback and expectedVersion.
   * :return: {ok: true, task, queue}, or a refusal.
   */
  addReviewFeedback(args) {
    const task = this.tasks.get(args.taskId);
    if (!task) {
      return App.refusal(`The queue has no task with the id "${args.taskId}".`, "taskId");
    }
    if (args.expectedVersion !== this.version) {
      return App.refusal("The queue has changed since it was read. Read it again and check it with the visitor before leaving a note.", "expectedVersion");
    }
    const feedback = String(args.feedback || "").trim();
    if (!feedback) {
      return App.refusal("Write the note to leave on the task.", "feedback");
    }
    if (feedback.length > 500) {
      return App.refusal("Keep the note under 500 characters.", "feedback");
    }
    if (task.status === "done") {
      return App.refusal(`${task.id} is already done; there is nothing to review on it.`, "taskId");
    }
    task.feedback = feedback;
    this.version += 1;
    this.renderQueue();
    document.querySelector("#queue-status").textContent =
      `Left a review note on ${task.id} "${task.title}".`;
    return {
      ok: true,
      task: JSON.parse(JSON.stringify(task)),
      queue: this.queueState(),
    };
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
   * button. It moves no focus.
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
    document.querySelector("#submit-job").disabled = this.tasks.size === 0;
    // The muted line under the dispatch button says why it waits.
    const jobHint = document.querySelector("#job-hint");
    if (jobHint) {
      jobHint.hidden = this.tasks.size > 0;
    }
    this.renderMetrics();
  }

  /**
   * Build the controls one task's status offers: a queued task starts, a running task
   * is submitted for review, and a task in review is approved or sent back with the
   * feedback typed beside the button.
   *
   * :param task: The task.
   * :return: The controls, empty for a done task.
   */
  taskControls(task) {
    const controls = App.element("div", undefined, "quantity-controls");
    if (task.status === "queued") {
      controls.append(App.taskStepButton("Start", `Start ${task.id}`,
        () => this.moveFromButton(task.id, "running")));
    } else if (task.status === "running") {
      controls.append(App.taskStepButton("Submit for review", `Submit ${task.id} for review`,
        () => this.moveFromButton(task.id, "review")));
    } else if (task.status === "review") {
      const note = App.element("input");
      note.type = "text";
      note.maxLength = 500;
      note.placeholder = "What should be fixed?";
      note.className = "review-feedback";
      note.value = this.reviewDrafts.get(task.id) || "";
      note.addEventListener("input", () => this.reviewDrafts.set(task.id, note.value));
      note.setAttribute("aria-label", `Feedback for ${task.id}`);
      controls.append(note, App.taskStepButton("Approve", `Approve ${task.id}`,
          () => this.verdictFromButton(task.id, "approve", "")),
        App.taskStepButton("Send back", `Send ${task.id} back to running with feedback`,
          () => this.verdictFromButton(task.id, "send_back", note.value)));
    }
    return controls;
  }

  /**
   * Build the review line under one task: the latest feedback, and how often the
   * reviewer sent it back.
   *
   * :param task: The task.
   * :return: The line, empty when the task has neither.
   */
  taskFeedbackLine(task) {
    const extra = App.element("div");
    if (task.feedback) {
      extra.append(App.element("p", `Review note: ${task.feedback}`, "task-feedback"));
    }
    if (task.rejections > 0) {
      extra.append(App.element("p",
        `Sent back by the reviewer ${task.rejections} ${task.rejections === 1 ? "time" : "times"} so far.`,
        "task-feedback"));
    }
    return extra;
  }

  /**
   * Move one task from a page button: queued starts, running goes to review.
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
   * Record the reviewer's verdict from a page button, with the feedback typed beside
   * it for a send-back.
   *
   * :param id: The task id.
   * :param verdict: "approve" or "send_back".
   * :param feedback: The feedback for a send-back.
   */
  verdictFromButton(id, verdict, feedback) {
    // 判决落定（通过或打回）后，这张卡的草稿就没有意义了（审查 P2-5）。
    this.reviewDrafts.delete(id);
    const result = this.recordReviewVerdict({
      taskId: id,
      verdict: verdict,
      expectedVersion: this.version,
      feedback: feedback,
    });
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
    return {
      jobId: `DEMO-${App.now().getTime()}`,
      name: check.name,
      tasks: check.tasks,
      dispatches: check.dispatches,
      plan: check.plan,
    };
  }

  /**
   * Submit the demo job for the whole queue, show its confirmation and clear the queue.
   * Nothing is deployed, billed or run on a real repository. It leaves the page's form
   * and focus alone.
   *
   * :param details: The same details as checkJob().
   * :return: {ok: true, job, queue}, or a refusal from checkJob().
   */
  submitJob(details) {
    const check = this.checkJob(details);
    if (!check.ok) {
      return check;
    }
    const job = App.jobFrom(check);
    document.querySelector("#job-summary").textContent =
      `Demo job ${job.jobId} "${job.name}" is dispatched. ${job.plan}`;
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
