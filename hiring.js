// hiring.js: who holds each hired position, what each contractor has used of its budget,
// and the candidates waiting for an interview. Page code, site-actions.js and site.js
// share this one state; the assistant reads it with website_get_hiring_state.
//
// This file holds only the data model and its read/write API. It imports nothing, so
// script.js can import it in the action bridge's frame too. The hiring board (its UI, the
// interviews and the link bindings) builds on it:
//
//   Hiring.POSITIONS                 The hired positions, by key: the network's link slot,
//                                    the contract and whether a verdict can sign off.
//   Hiring.contractor(position)      A copy of the current contractor, or null.
//   Hiring.hire(position, record)    Put a contractor in a position. record is
//                                    {name, networkUrl, origin, bridgeUrl, tier,
//                                    policyVersion, interviewedAt}, where tier comes from
//                                    an interview (contractor-probe.js). Refuses an
//                                    unreachable tier or a record whose URLs disagree.
//   Hiring.fire(position)            Leave a position empty.
//   Hiring.budget(origin)            {used, limit} for one contractor origin.
//   Hiring.charge(origin)            Count one engagement once the visitor allowed it;
//                                    refuses at the limit and records the block.
//   Hiring.block(origin, reason)     Record a call the page stopped in this visitor turn.
//   Hiring.startTurn()               Clear blocked_this_turn; call it on each visitor message.
//   Hiring.addCandidates(urls, from) Keep the valid network URLs as candidates.
//   Hiring.networkUrlProblem(url)    "" for a network URL another site can call, else why not.
//   Hiring.snapshot()                Plain JSON of all of it, for the assistant and the page.
//   Hiring.reset()                   Back to the default hires, for tests.
//
// Every change dispatches "opc:hiring" on document with the snapshot as detail, so the
// page can re-render and the link slot binding can follow the current contractor.
//
// What this file does not do: it never binds a link slot, never contacts a site and never
// calls a model. Load contractor-probe.js with import() where an interview runs, so this
// module stays light.

/**
 * Keeps the hired positions, the per-contractor budget and the candidate list in page
 * memory for this visit.
 */
export class Hiring {
  /**
   * The hired positions, by key. slot is the link slot in opc_fleet_console.hocon that
   * the position's contractor is bound to. signs is true when a qualified contractor's
   * verdict, checked by this page, can unlock the dispatch. contract and action are the
   * public contract the interview checks (contractor-probe.js, POSITIONS).
   */
  static POSITIONS = {
    reviewer: {
      key: "reviewer",
      title: "Reviewer",
      slot: "reviewer",
      signs: true,
      contract: "opc-release-review/1",
      action: "review_release_card",
    },
    recruiter: {
      key: "recruiter",
      title: "Recruiter",
      slot: "recruiter",
      signs: false,
      contract: "agentic-web-search/0",
      action: "search_agentic_web",
    },
  };

  /**
   * How many engagements one contractor origin may take in one visit.
   */
  static BUDGET_LIMIT = 3;

  /**
   * The most candidates the list keeps, so a long search answer cannot flood the board.
   */
  static MAX_CANDIDATES = 20;

  /**
   * The tiers an interview gives (contractor-probe.js).
   */
  static TIERS = ["qualified", "advisory", "unreachable"];

  /**
   * Hosts where a network URL may use http. Every other host needs https.
   */
  static LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

  /**
   * The contractors hired when the page opens. Both were graded by the live interview on
   * 2026-12-14 (contractor-probe, step 3): Review Desk qualified as Reviewer with rules
   * 2026-12-15.2, Rayo qualified as Recruiter. The hiring board interviews again on load.
   */
  static DEFAULT_HIRES = {
    reviewer: {
      name: "Review Desk",
      networkUrl: "https://review.whyiyhw.com/review_desk",
      origin: "https://review.whyiyhw.com",
      bridgeUrl: "https://review.whyiyhw.com/bridge/action-bridge.html",
      tier: "qualified",
      policyVersion: "2026-12-15.2",
      interviewedAt: "2026-12-14T18:26:23.982Z",
    },
    recruiter: {
      name: "Rayo",
      networkUrl: "https://akshit9162.github.io/rayo/rayo",
      origin: "https://akshit9162.github.io",
      bridgeUrl: "https://akshit9162.github.io/rayo/bridge/action-bridge.html",
      tier: "qualified",
      policyVersion: null,
      interviewedAt: "2026-12-14T18:26:23.982Z",
    },
  };

  /**
   * The candidates listed when the page opens, with the tier each got in the same live
   * interview. QuorumBus shares real tools, but not review_release_card.
   */
  static DEFAULT_CANDIDATES = [
    {networkUrl: "https://review.whyiyhw.com/review_desk", position: "reviewer", tier: "qualified"},
    {networkUrl: "https://marsone507-jpg.github.io/quorumbus/quorum_bus", position: "reviewer", tier: "advisory"},
    {networkUrl: "https://akshit9162.github.io/rayo/rayo", position: "recruiter", tier: "qualified"},
  ];

  /**
   * The current state. Read it through the methods below, which return copies.
   */
  static state = Hiring.initialState();

  /**
   * Build the state the page opens with: the default hires, empty budgets, no blocked
   * calls and the default candidates.
   *
   * :return: The state.
   */
  static initialState() {
    const candidates = [];
    for (const entry of Hiring.DEFAULT_CANDIDATES) {
      const url = new URL(entry.networkUrl);
      candidates.push({
        networkUrl: entry.networkUrl,
        origin: url.origin,
        name: url.pathname.split("/").pop(),
        position: entry.position,
        tier: entry.tier,
        source: "default",
        addedAt: null,
      });
    }
    return {
      contractors: JSON.parse(JSON.stringify(Hiring.DEFAULT_HIRES)),
      budgets: new Map(),
      blockedThisTurn: [],
      candidates: candidates,
    };
  }

  /**
   * Put the state back to how the page opens, and tell the page.
   */
  static reset() {
    Hiring.state = Hiring.initialState();
    Hiring.changed();
  }

  /**
   * Return a copy of the contractor in one position.
   *
   * :param position: A key of POSITIONS.
   * :return: The contractor record, or null when the position is empty or unknown.
   */
  static contractor(position) {
    const record = Hiring.state.contractors[position];
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  /**
   * Put a contractor in a position, after checking the record. The hiring board calls
   * this after an interview; it must not hire a site nobody interviewed.
   *
   * :param position: A key of POSITIONS.
   * :param record: {name, networkUrl, origin, bridgeUrl, tier, policyVersion,
   *   interviewedAt}. bridgeUrl may be null for an advisory site without a bridge.
   *   policyVersion is the rules version a qualified Reviewer answered with in its
   *   interview, and null for other positions.
   * :return: {ok: true, contractor, note}, where note says what the hire cannot do, or
   *   {ok: false, reason}.
   */
  static hire(position, record) {
    if (!Object.hasOwn(Hiring.POSITIONS, position)) {
      return {ok: false, reason: `There is no position "${position}". Use reviewer or recruiter.`};
    }
    const problem = Hiring.networkUrlProblem(record && record.networkUrl);
    if (problem) {
      return {ok: false, reason: problem};
    }
    const origin = new URL(record.networkUrl).origin;
    if (record.origin !== origin) {
      return {ok: false, reason: `The record's origin ${record.origin} is not the network's origin ${origin}.`};
    }
    const bridgeUrl = record.bridgeUrl || null;
    if (bridgeUrl !== null && new URL(bridgeUrl).origin !== origin) {
      return {ok: false, reason: "The bridge must be on the contractor's own origin."};
    }
    if (!Hiring.TIERS.includes(record.tier)) {
      return {ok: false, reason: "Interview the site first: its tier is unknown."};
    }
    if (record.tier === "unreachable") {
      return {ok: false, reason: "An unreachable site cannot be hired."};
    }
    const signs = Hiring.POSITIONS[position].signs;
    if (signs && record.tier === "qualified" && !record.policyVersion) {
      return {ok: false, reason: "A qualified Reviewer needs the rules version from its interview."};
    }
    Hiring.state.contractors[position] = {
      name: String(record.name || new URL(record.networkUrl).pathname.split("/").pop()),
      networkUrl: record.networkUrl,
      origin: origin,
      bridgeUrl: bridgeUrl,
      tier: record.tier,
      policyVersion: record.policyVersion || null,
      interviewedAt: record.interviewedAt || null,
    };
    Hiring.changed();
    let note = "";
    if (record.tier === "advisory") {
      note = signs
        ? "Advisory only: no sign-off. The dispatch stays locked until a qualified Reviewer passes each card."
        : "Advisory only: its answers are suggestions.";
    }
    return {ok: true, contractor: Hiring.contractor(position), note: note};
  }

  /**
   * Leave a position empty.
   *
   * :param position: A key of POSITIONS.
   * :return: {ok: true, fired}, with the contractor that left or null.
   */
  static fire(position) {
    const fired = Hiring.contractor(position);
    if (fired !== null) {
      Hiring.state.contractors[position] = null;
      Hiring.changed();
    }
    return {ok: true, fired: fired};
  }

  /**
   * Read one contractor origin's budget.
   *
   * :param origin: The contractor's origin.
   * :return: {used, limit}.
   */
  static budget(origin) {
    return {used: Hiring.state.budgets.get(origin) || 0, limit: Hiring.BUDGET_LIMIT};
  }

  /**
   * Count one engagement for a contractor origin. Call it once the visitor allowed the
   * call, so a declined call costs nothing. At the limit it counts nothing, records the
   * block in blocked_this_turn and refuses.
   *
   * :param origin: The contractor's origin.
   * :return: {ok: true, used, limit}, or {ok: false, reason, used, limit}.
   */
  static charge(origin) {
    const {used, limit} = Hiring.budget(origin);
    if (used >= limit) {
      const reason = `Budget reached (${used}/${limit}) — call blocked before consent`;
      Hiring.block(origin, reason);
      return {ok: false, reason: reason, used: used, limit: limit};
    }
    Hiring.state.budgets.set(origin, used + 1);
    Hiring.changed();
    return {ok: true, used: used + 1, limit: limit};
  }

  /**
   * Record a call to a contractor that the page stopped in this visitor turn, so the
   * assistant can tell a budget stop from a visitor's "no".
   *
   * :param origin: The contractor's origin.
   * :param reason: Why the page stopped it.
   */
  static block(origin, reason) {
    Hiring.state.blockedThisTurn.push({origin: origin, reason: reason});
    Hiring.changed();
  }

  /**
   * Start a new visitor turn: the calls blocked in the last one no longer apply.
   */
  static startTurn() {
    if (Hiring.state.blockedThisTurn.length) {
      Hiring.state.blockedThisTurn = [];
      Hiring.changed();
    }
  }

  /**
   * Say why a text is not a network URL another site can call. A network URL is the
   * folder that holds agent-manifest.json, then the network name, as the runtime reads it
   * (runtime/remote.js): https, or http on this machine, no query, no "#" and no "/" at
   * the end.
   *
   * :param text: The text to check.
   * :return: "" for a network URL, otherwise the reason.
   */
  static networkUrlProblem(text) {
    let url = null;
    try {
      url = new URL(String(text));
    } catch (error) {
      return `${JSON.stringify(text)} is not a URL.`;
    }
    const local = Hiring.LOOPBACK_HOSTS.includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      return `${url.href} must use https.`;
    }
    if (url.username || url.password || url.search || url.hash || String(text).includes("#")) {
      return `${url.href} must have no login, query or "#".`;
    }
    if (!/^\/(?:[^/]+\/)*[A-Za-z][\w-]*$/.test(url.pathname)) {
      return `${url.href} must end in the network name, such as https://partner.example/partner_network.`;
    }
    return "";
  }

  /**
   * Keep the network URLs as candidates waiting for an interview, and drop everything
   * else: other text, this site itself, and URLs already listed.
   *
   * :param urls: The texts to check, such as the network URLs in a Recruiter's answer.
   * :param source: Where they came from, such as "recruiter".
   * :return: {added, dropped}: the candidates added, and {url, reason} for each text
   *   dropped.
   */
  static addCandidates(urls, source) {
    const added = [];
    const dropped = [];
    const own = typeof location === "undefined" ? "" : location.origin;
    for (const text of urls) {
      const problem = Hiring.networkUrlProblem(text);
      if (problem) {
        dropped.push({url: String(text), reason: problem});
        continue;
      }
      const url = new URL(text);
      if (url.origin === own) {
        dropped.push({url: url.href, reason: "That is this site."});
      } else if (Hiring.state.candidates.some((item) => item.networkUrl === url.href)) {
        dropped.push({url: url.href, reason: "Already on the candidate list."});
      } else if (Hiring.state.candidates.length >= Hiring.MAX_CANDIDATES) {
        dropped.push({url: url.href, reason: `The list is full (${Hiring.MAX_CANDIDATES}).`});
      } else {
        const candidate = {
          networkUrl: url.href,
          origin: url.origin,
          name: url.pathname.split("/").pop(),
          position: null,
          tier: null,
          source: source,
          addedAt: new Date().toISOString(),
        };
        Hiring.state.candidates.push(candidate);
        added.push({...candidate});
      }
    }
    if (added.length) {
      Hiring.changed();
    }
    return {added: added, dropped: dropped};
  }

  /**
   * Describe the hiring state as plain JSON: each position with its contractor, the
   * contractor's page and budget, the calls blocked in this visitor turn, and the
   * candidates.
   *
   * :return: {positions, blocked_this_turn, candidates}.
   */
  static snapshot() {
    const positions = [];
    for (const position of Object.values(Hiring.POSITIONS)) {
      const contractor = Hiring.contractor(position.key);
      if (contractor !== null) {
        // The network URL is not a page; the folder that holds the manifest is the site.
        contractor.pageUrl = new URL("./", contractor.networkUrl).href;
        contractor.budget = Hiring.budget(contractor.origin);
      }
      positions.push({
        key: position.key,
        title: position.title,
        slot: position.slot,
        signs: position.signs,
        contract: position.contract,
        contractor: contractor,
      });
    }
    return {
      positions: positions,
      blocked_this_turn: JSON.parse(JSON.stringify(Hiring.state.blockedThisTurn)),
      candidates: JSON.parse(JSON.stringify(Hiring.state.candidates)),
    };
  }

  /**
   * Tell the page that the hiring state changed.
   */
  static changed() {
    if (typeof document !== "undefined") {
      document.dispatchEvent(new CustomEvent("opc:hiring", {detail: Hiring.snapshot()}));
    }
  }
}
