// Test fixture: a reviewer that follows the public contract opc-release-review/1, as the
// Review Desk does. Its bridge shares review_release_card and get_desk_state with every
// site. Both are reads that change nothing.
import { ReleasePolicy } from "./policy.js";

/**
 * Shares the Review Desk's two reads with any calling site.
 */
class BridgeActions {
  /**
   * The review rules are public, so every site may call these reads.
   */
  static CALLERS = ["*"];

  /**
   * Register both reads with the bridge's registry.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register({
      name: "review_release_card",
      description: "Review one release card against the published rules (contract opc-release-review/1). Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: {
        type: "object",
        properties: { card: { type: "string", minLength: 1, maxLength: ReleasePolicy.MAX_INPUT } },
        required: ["card"],
        additionalProperties: false,
      },
      execute: ({ card }) => ReleasePolicy.review(card),
    });
    actions.register({
      name: "get_desk_state",
      description: "Read the desk's contract and rule version. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => ({ contract: ReleasePolicy.CONTRACT, policy_version: ReleasePolicy.VERSION }),
    });
  }
}

export const registerActions = BridgeActions.registerActions;
