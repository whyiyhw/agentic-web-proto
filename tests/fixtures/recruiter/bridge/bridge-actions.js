// Test fixture: a recruiter that searches a fixed index of agent sites, in the shape Rayo
// answers with. The search is a read on a public list; it calls no model.

/**
 * Shares one search with every site.
 */
class BridgeActions {
  /**
   * The fixed index the search reads.
   */
  static INDEX = [
    { networkUrl: "https://review.fixture.test/review_desk", name: "Review Desk", description: "Reviews release cards." },
    { networkUrl: "https://pizza.fixture.test/little_oven_pizza", name: "Little Oven", description: "Orders pizza." },
  ];

  /**
   * Register the search with the bridge's registry.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register({
      name: "search_agentic_web",
      description: "Search a fixed index of open agentic websites for a job. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: ["*"],
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", minLength: 2, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 10 } },
        required: ["query"],
        additionalProperties: false,
      },
      execute: BridgeActions.search,
    });
  }

  /**
   * Find the index entries whose words match the query.
   *
   * :param args: {query, limit}.
   * :return: {ok, query, results}, each result with networkUrl, name and description.
   */
  static search({ query, limit = 5 }) {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const results = BridgeActions.INDEX.filter((entry) => words.some((word) => `${entry.name} ${entry.description}`.toLowerCase().includes(word)));
    return { ok: true, query, results: results.slice(0, limit) };
  }
}

export const registerActions = BridgeActions.registerActions;
