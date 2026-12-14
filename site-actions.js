// Registers OPC Fleet Studio's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Each action wraps a method on App.page, the page object script.js exports, so the
// assistant and the page's own buttons share one set of rules. This module imports
// script.js by the same URL index.html loads it from, so both use the same page state.
import { App } from "./script.js";
import { Hiring } from "./hiring.js";

/**
 * Describes the fleet studio's operations as actions the agents can call.
 *
 * The runtime checks arguments against inputSchema before execute runs, and asks the
 * visitor to confirm "irreversible" actions first. Operations refuse bad input by
 * returning {ok: false, reason, field} and change nothing then.
 */
class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(SiteActions.readStateAction());
    actions.register(SiteActions.queueTaskAction());
    actions.register(SiteActions.setTaskStatusAction());
    actions.register(SiteActions.submitForReviewAction());
    actions.register(SiteActions.saveReleaseCardAction());
    actions.register(SiteActions.verifyReleaseCardAction());
    actions.register(SiteActions.getHiringStateAction());
    actions.register(SiteActions.addCandidatesAction());
    actions.register(SiteActions.getFleetMetricsAction());
    actions.register(SiteActions.submitDemoJobAction());
  }

  /**
   * Describe the read action that returns the page's data and current state.
   *
   * :return: The action definition.
   */
  static readStateAction() {
    return {
      name: "get_fleet_state",
      description: "Read the roster (ids, roles, which positions are hired sites), the task queue with its version and each task's release card and verified review, whether the dispatch is unlocked and why not, the latest demo job in this tab, today's date and time, and the page's facts. Call it before answering about any of these, and again in each turn that needs it: the visitor can also use the page.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.readState,
    };
  }

  /**
   * Return a fresh copy of the page state.
   *
   * :return: The page state as plain JSON data.
   */
  static readState() {
    return App.page.getState();
  }

  /**
   * Describe the write that queues a task for one agent.
   *
   * :return: The action definition.
   */
  static queueTaskAction() {
    return {
      name: "queue_task",
      description: "Call it only when the visitor asks, or agrees to a suggestion. Queues a new task for one agent of the roster. Returns the task with its id and the queue with its new version, or ok false with a reason. Does not start or dispatch anything.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["title", "assignee", "priority"],
        properties: {
          title: {
            type: "string",
            maxLength: 120,
            description: "A short title saying what should be done.",
          },
          assignee: {
            type: "string",
            enum: App.page.agentIds(),
            description: "Agent id from website_get_fleet_state.",
          },
          priority: {
            type: "string",
            enum: ["high", "normal", "low"],
            description: "Priority, as the visitor chose or the work implies.",
          },
        },
      },
      execute: SiteActions.queueTask,
    };
  }

  /**
   * Queue the task through the page's own queue operation.
   *
   * :param args: The validated arguments with title, assignee and priority.
   * :return: The queued task and the queue, or a refusal.
   */
  static queueTask(args) {
    return App.page.queueTask(args);
  }

  /**
   * Describe the write that changes a task's status.
   *
   * :return: The action definition.
   */
  static setTaskStatusAction() {
    return {
      name: "set_task_status",
      description: "Call it only when the visitor asks, or agrees to a suggestion. Moves one task along the delivery loop queued → running → review → done: a queued task can only start (running), a running task with a release card can only be submitted for review, and only website_verify_release_card moves a task on from review. In the turn you call it, first call website_get_fleet_state and wait for its result: this needs the queue's current version, and results from earlier turns are not kept. Returns the task and the queue with the new version, or ok false with a reason.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "status", "expectedVersion"],
        properties: {
          taskId: {
            type: "string",
            description: "Task id from website_get_fleet_state, such as T-101.",
          },
          status: {
            type: "string",
            enum: ["running", "review"],
            description: "The new status, along the loop only.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "The latest queue version in this turn: from website_get_fleet_state, or from a queue change made after that read.",
          },
        },
      },
      execute: SiteActions.setTaskStatus,
    };
  }

  /**
   * Describe the write that submits a running task for review.
   *
   * :return: The action definition.
   */
  static submitForReviewAction() {
    return {
      name: "submit_for_review",
      description: "Call it only when the visitor asks, or agrees to a suggestion. Submits one running task that has a release card for review. Saving a card already does this. In the turn you call it, first call website_get_fleet_state and wait for its result: this needs the queue's current version, and results from earlier turns are not kept. Returns the task and the queue with the new version, or ok false with a reason.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "expectedVersion"],
        properties: {
          taskId: {
            type: "string",
            description: "Task id from website_get_fleet_state, such as T-101.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "The latest queue version in this turn: from website_get_fleet_state, or from a queue change made after that read.",
          },
        },
      },
      execute: SiteActions.submitForReview,
    };
  }

  /**
   * Describe the write that saves a task's release card.
   *
   * :return: The action definition.
   */
  static saveReleaseCardAction() {
    return {
      name: "save_release_card",
      description: "Call it only when the visitor asks, or agrees to a suggestion. Saves the release card for one task that is not done, and puts the task in review. A card is one line: Title | Claim: one claim | Source: a link or none, at most 110 characters. A new card clears the last review. Returns the task with the card as saved, or ok false with a reason, such as a card that is too long or has hidden or look-alike characters.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "card"],
        properties: {
          taskId: {
            type: "string",
            description: "Task id, such as T-101.",
          },
          card: {
            type: "string",
            maxLength: 400,
            description: "The release card, such as: Dark mode ships | Claim: one switch in settings | Source: none",
          },
        },
      },
      execute: SiteActions.saveReleaseCard,
    };
  }

  /**
   * Save the card through the page's own card operation.
   *
   * :param args: The validated arguments with taskId and card.
   * :return: A promise of the updated task and the queue, or a refusal.
   */
  static saveReleaseCard(args) {
    return App.page.saveCard(args);
  }

  /**
   * Describe the write that has this page check a card with the hired Reviewer.
   *
   * :return: The action definition.
   */
  static verifyReleaseCardAction() {
    return {
      name: "verify_release_card",
      description: "Call it only when the visitor asks, or after the hired Reviewer answered about a task's card. The page shows the visitor where the card goes and its exact text, and only if they agree calls the Reviewer's site itself, with no model in between. Only this verdict counts for the dispatch; what the Reviewer's agent said is advice. A pass makes the task done; a send-back puts it back to running with findings. Returns the review and whether the dispatch is unlocked, ok false with status cancelled when the visitor declines (nothing was sent), or ok false with a reason.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["taskId"],
        properties: {
          taskId: {
            type: "string",
            description: "Task id whose saved card to verify, such as T-101.",
          },
        },
      },
      execute: SiteActions.verifyReleaseCard,
    };
  }

  /**
   * Verify the card through the page's own verify operation, which asks the visitor
   * first.
   *
   * :param args: The validated arguments with taskId.
   * :param context: The runtime's context, with the signal that ends the wait.
   * :return: A promise of the review, a cancellation or a refusal.
   */
  static verifyReleaseCard(args, context) {
    return App.page.verifyCard(args.taskId, context && context.signal);
  }

  /**
   * Describe the read of who is hired, their budgets and the candidates.
   *
   * :return: The action definition.
   */
  static getHiringStateAction() {
    return {
      name: "get_hiring_state",
      description: "Read the hired positions (Reviewer, Recruiter): each contractor's name, site link, origin, tier and how many of its calls this visit has used; partners, the sites a hired site's own network called, each with its host and budget; blocked_this_turn, the calls this page stopped in this visitor message, each with its host and reason; and the candidate sites waiting for an interview. Call it after a Reviewer or Recruiter call did not answer, and before naming a contractor's site.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.getHiringState,
    };
  }

  /**
   * Return the hiring state.
   *
   * :return: The hiring state as plain JSON data.
   */
  static getHiringState() {
    return Hiring.snapshot();
  }

  /**
   * Describe the write that adds candidate sites to the hiring board.
   *
   * :return: The action definition.
   */
  static addCandidatesAction() {
    return {
      name: "add_candidates",
      description: "Call it only when the visitor asks, or after the hired Recruiter answered. Adds agent sites to the hiring board's candidate list, to be interviewed there. Pass only network URLs copied from the Recruiter's answer, such as https://partner.example/partner_network. The page keeps at most 5 new https network URLs a call and drops everything else. Returns the candidates added and each URL dropped with its reason, or ok false when none was usable.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["urls"],
        properties: {
          urls: {
            type: "array",
            maxItems: 10,
            items: {
              type: "string",
              maxLength: 300,
            },
            description: "Network URLs from the Recruiter's answer.",
          },
        },
      },
      execute: SiteActions.addCandidates,
    };
  }

  /**
   * Add the candidates through the hiring state.
   *
   * :param args: The validated arguments with urls.
   * :return: {ok: true, added, dropped}, or {ok: false, reason, dropped} when none was kept.
   */
  static addCandidates(args) {
    const result = Hiring.addCandidates(args.urls, "recruiter");
    if (!result.added.length) {
      return {
        ok: false,
        reason: "None of these is a network URL the board can use, so the Recruiter gave no usable candidates.",
        dropped: result.dropped,
      };
    }
    return {ok: true, ...result};
  }

  /**
   * Describe the read that summarizes the queue and the latest job.
   *
   * :return: The action definition.
   */
  static getFleetMetricsAction() {
    return {
      name: "get_fleet_metrics",
      description: "Read a summary of the fleet's work: the task counts by status, the counts by agent, how often the Reviewer sent cards back, and the latest demo job in this tab. Call it when the visitor asks how the fleet is doing, or before you summarize a run.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.getFleetMetrics,
    };
  }

  /**
   * Set the status through the page's own queue operation.
   *
   * :param args: The validated arguments with taskId, status and expectedVersion.
   * :return: The updated task and the queue, or a refusal.
   */
  static setTaskStatus(args) {
    return App.page.setTaskStatus(args);
  }

  /**
   * Describe the irreversible demo dispatch that the visitor must confirm.
   *
   * :return: The action definition.
   */
  static submitDemoJobAction() {
    return {
      name: "submit_demo_job",
      description: "Submit the demo dispatch job for the whole current task queue. It is locked until a qualified Reviewer is hired and every task's card got a pass from it through website_verify_release_card, for the card as it is now and under the Reviewer's current rules; while locked it returns refused true with the reason and changes nothing. In the turn you call it, first call website_get_fleet_state and wait for its result: this needs the queue's current version, and results from earlier turns are not kept. First ask the visitor for a short job name. The browser asks the visitor to confirm. The site refuses a stale expectedVersion. Returns the job with its number and who reviewed it. Nothing real is run, deployed or billed.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["jobName", "expectedVersion"],
        properties: {
          jobName: {
            type: "string",
            maxLength: 80,
            description: "The short job name the visitor gave.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "The latest queue version in this turn: from website_get_fleet_state, or from a queue change made after that read.",
          },
        },
      },
      execute: SiteActions.submitDemoJob,
    };
  }

  /**
   * Submit the job through the same operation the page's own form uses.
   *
   * :param args: The validated, visitor-confirmed arguments.
   * :return: The job receipt; {ok: false, refused: true, reason} when the dispatch gate
   *   is locked; or {ok: false, reason} when the site refuses the job.
   * :raises Error: Only on an unexpected failure; the runtime then reports "unknown".
   */
  static submitDemoJob(args) {
    return App.page.submitJob(args);
  }

  /**
   * Submit the task for review through the page's own status operation.
   *
   * :param args: The validated arguments with taskId and expectedVersion.
   * :return: The updated task and the queue, or a refusal.
   */
  static submitForReview(args) {
    return App.page.submitForReview(args);
  }

  /**
   * Return the fleet's metrics.
   *
   * :return: The metrics as plain JSON data.
   */
  static getFleetMetrics() {
    return App.page.getFleetMetrics();
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
