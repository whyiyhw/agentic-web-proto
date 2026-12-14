// OPC Fleet Console's page: the agent roster, the task queue, the demo job form and the
// dispatch receipt. The page's own buttons and form, and the assistant (site-actions.js
// and site.js), call the same methods on App.page, so both follow one set of rules.

/**
 * Runs the OPC Fleet Console page and keeps its state in page memory.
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
  static STATUSES = ["queued", "running", "done"];

  /**
   * The task priorities the form offers.
   */
  static PRIORITIES = ["high", "normal", "low"];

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
   * Connect the forms and render the roster and the empty queue.
   */
  start() {
    this.form.addEventListener("input", this.clearMessage.bind(this));
    this.form.addEventListener("submit", this.onSubmit.bind(this));
    this.jobForm.addEventListener("submit", this.onJobSubmit.bind(this));
    this.jobNameField.addEventListener("input", this.clearMessage.bind(this));
    this.renderRoster();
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
      heading.append(App.element("h3", agent.name), App.element("strong", agent.status));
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
   * :return: One entry per task.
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
   * Change one task's status after checking the input and the queue version.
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
      return App.refusal("Set the status queued, running or done.", "status");
    }
    if (args.expectedVersion !== this.version) {
      return App.refusal("The queue has changed since it was read. Read it again and check it with the visitor before changing a task.", "expectedVersion");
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
   * Render the task queue list and the submit button. It moves no focus.
   */
  renderQueue() {
    this.taskList.replaceChildren();
    for (const task of this.tasks.values()) {
      const row = App.element("li");
      const line = App.element("div", undefined, "cart-line");
      line.append(App.element("strong", `${task.id} ${task.title}`),
        App.element("span", `${task.assigneeName} · ${task.priority} · ${task.status}`));
      const controls = App.element("div", undefined, "quantity-controls");
      if (task.status !== "done") {
        controls.append(App.button(
          task.status === "queued" ? "Start" : "Done",
          `${task.status === "queued" ? "Start" : "Complete"} ${task.id}`,
          this.stepFromButton.bind(this, task.id)));
      }
      row.append(line, controls);
      this.taskList.append(row);
    }
    document.querySelector("#empty-queue").hidden = this.tasks.size > 0;
    document.querySelector("#queue-total").textContent = `${this.tasks.size} ${this.tasks.size === 1 ? "task" : "tasks"}`;
    document.querySelector("#submit-job").disabled = this.tasks.size === 0;
  }

  /**
   * Move one task forward by a step from a page button: queued starts, running completes.
   *
   * :param id: The task id.
   */
  stepFromButton(id) {
    const task = this.tasks.get(id);
    if (!task) {
      return;
    }
    const next = task.status === "queued" ? "running" : "done";
    this.setTaskStatus({
      taskId: id,
      status: next,
      expectedVersion: this.version,
    });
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
