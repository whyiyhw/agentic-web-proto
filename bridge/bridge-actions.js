// The actions this site shares with other agent sites, through its action bridge.
// bridge/agent-manifest.json loads this module in the bridge frame, which has no fleet
// console page. So it reads the roster, the clock, and fetches the page's HTML for its
// facts. The read has the name the page's own action has (site-actions.js), so the
// network's instructions fit both.
import { App } from "../script.js";
// Parsing a page needs the runtime's Trusted Types policy where the site turns them on.
import { trustedHtml } from "../runtime/trusted-types.js";

/**
 * Shares one read with the partner sites that call this site's network: the roster,
 * today's date and time, and the page's facts, such as what the fleet covers and where
 * the one-person company publishes.
 *
 * A partner's agent calls them from the partner's page. The read runs here, in a hidden
 * frame on this site's origin. This console shares no writes: queueing and dispatching
 * happen on the page itself.
 */
class BridgeActions {
  /**
   * The origins allowed to call this action. The read shows only public facts, so "*"
   * is allowed; narrow it to exact origins when specific partners emerge.
   */
  static CALLERS = ["*"];

  /**
   * The site's page, next to this folder.
   */
  static PAGE = new URL("../index.html", import.meta.url).href;

  /**
   * Register the shared read with the bridge's registry.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(BridgeActions.readStateAction());
  }

  /**
   * Describe the shared read of the roster, the clock and the page's facts.
   *
   * :return: The action definition.
   */
  static readStateAction() {
    return {
      name: "get_fleet_state",
      description: "Read the agent roster (ids, roles, skills, statuses), today's date and time, and the page's facts with links: what the fleet covers, its demo limits and where the one-person company publishes. Changes nothing. Call it before answering about any of these.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: BridgeActions.readState,
    };
  }

  /**
   * Read the roster and the clock, and the facts from the page's HTML.
   *
   * :return: A promise of today, the agents and the page's facts.
   */
  static async readState() {
    const page = await BridgeActions.readPage(BridgeActions.PAGE);
    return {
      today: App.today(),
      agents: App.rosterState(),
      pageFacts: App.factsIn(page),
    };
  }

  /**
   * Fetch one of the site's pages and parse it, so its facts can be read as on the page.
   *
   * :param url: The page's address.
   * :return: A promise of the parsed document, with links resolved against the page.
   * :raises Error: When there is no DOMParser, or the page cannot be read.
   */
  static async readPage(url) {
    // Check first: Node has fetch but no DOMParser, so a test never sends a real request.
    if (typeof DOMParser === "undefined") {
      throw new Error("Reading the site's page needs a browser.");
    }
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`The site's page answered ${response.status}.`);
    }
    const page = new DOMParser().parseFromString(trustedHtml(await response.text()), "text/html");
    // A parsed page resolves links against this frame's address. A base element makes
    // them resolve against the page's own address, as they do on the page.
    const base = page.createElement("base");
    base.href = url;
    page.head.prepend(base);
    return page;
  }
}

export const registerActions = BridgeActions.registerActions;
