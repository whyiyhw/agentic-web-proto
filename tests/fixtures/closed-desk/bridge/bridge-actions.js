// Test fixture: a reviewer whose bridge shares review_release_card with one other origin
// only, so every other caller sees an empty catalog.

/**
 * Shares a review with a single partner.
 */
class BridgeActions {
  /**
   * The only site allowed to call the review.
   */
  static CALLERS = ["https://someone-else.fixture.test"];

  /**
   * Register the review with the bridge's registry.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register({
      name: "review_release_card",
      description: "Review one release card. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.CALLERS,
      inputSchema: { type: "object", properties: { card: { type: "string" } }, required: ["card"], additionalProperties: false },
      execute: () => ({ contract: "opc-release-review/1", verdict: "pass", findings: [] }),
    });
  }
}

export const registerActions = BridgeActions.registerActions;
