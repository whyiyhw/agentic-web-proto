// Registers OPC Fleet Console's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Each action wraps a method on App.page, the page object script.js exports, so the
// assistant and the page's own buttons share one set of rules. This module imports
// script.js by the same URL index.html loads it from, so both use the same page state.
import { App } from "./script.js";

/**
 * Describes the fleet console's operations as actions the agents can call.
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
      description: "Read the agent roster (ids, roles, skills, statuses), the task queue with its version, the latest demo job in this tab, today's date and time, and the page's facts: what the fleet covers, its demo limits and where the one-person company publishes. Call it before answering about any of these, and again in each turn that needs it: the visitor can also use the page.",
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
      description: "Call it only when the visitor asks, or agrees to a suggestion. Sets one task's status to queued, running or done. In the turn you call it, first call website_get_fleet_state and wait for its result: this needs the queue's current version, and results from earlier turns are not kept. Returns the task and the queue with the new version, or ok false with a reason.",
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
            enum: ["queued", "running", "done"],
            description: "The new status.",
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
      description: "Submit the demo dispatch job for the whole current task queue. In the turn you call it, first call website_get_fleet_state and wait for its result: this needs the queue's current version, and results from earlier turns are not kept. First ask the visitor for a short job name. The browser asks the visitor to confirm. The site refuses a stale expectedVersion. Returns the job with its number. Nothing real is run, deployed or billed.",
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
   * :return: The job receipt, or {ok: false, reason} when the site refuses the job.
   * :raises Error: Only on an unexpected failure; the runtime then reports "unknown".
   */
  static submitDemoJob(args) {
    return App.page.submitJob(args);
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
