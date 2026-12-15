// hiring.js: who holds each hired position, what each contractor has used of its budget,
// the candidates waiting for an interview, and the hiring board that shows all of it.
// Page code, site-actions.js and site.js share this one state; the assistant reads it with
// website_get_hiring_state.
//
// It has no static imports, so script.js can import it in the action bridge's frame too.
// Two classes:
//
// Hiring, the data model and its read/write API:
//
//   Hiring.POSITIONS                 The hired positions, by key: the network's link slot,
//                                    the contract and whether a verdict can sign off.
//   Hiring.contractor(position)      A copy of the current contractor, or null.
//   Hiring.contractorByHost(host)    {position, contractor} for the contractor on a host
//                                    (the runtime's consent cards and trace name hosts).
//   Hiring.hire(position, record)    Put a contractor in a position. record is
//                                    {name, networkUrl, origin, bridgeUrl, tier,
//                                    policyVersion, interviewedAt}, where tier comes from
//                                    an interview (contractor-probe.js). Refuses an
//                                    unreachable tier or a record whose URLs disagree.
//   Hiring.regrade(position, record) Update the current contractor from a new interview of
//                                    the same network, whatever its tier.
//   Hiring.fire(position)            Leave a position empty.
//   Hiring.budget(host)              {used, limit} for one partner host (host:port). Every
//                                    host that gets a consent card has one: a hired
//                                    contractor, and the partners its own network calls.
//   Hiring.charge(host, partnerOf)   Count one call once the visitor allowed it; refuses
//                                    at the limit and records the block.
//   Hiring.block(host, reason, partnerOf)
//                                    Record a call the page stopped in this visitor turn.
//   Hiring.startTurn()               Clear blocked_this_turn; call it on each visitor message.
//   Hiring.addCandidates(urls, from, position)
//                                    Keep the valid network URLs as candidates, at most
//                                    MAX_NEW_CANDIDATES a call; a full list lets the
//                                    oldest one nobody listed, holds or interviews go.
//   Hiring.recordInterview(url, position, tier, at)
//                                    Note a candidate's latest interview.
//   Hiring.networkUrlProblem(url)    "" for a network URL another site can call, else why not.
//   Hiring.snapshot()                Plain JSON of all of it, for the assistant and the page.
//   Hiring.reset()                   Back to the default hires, for tests.
//
// Every change dispatches "opc:hiring" on document with the snapshot as detail, so the
// page can re-render and the link slot binding can follow the current contractor, and
// saves the hires, the budgets and the one-click swap's way back in sessionStorage: a
// reload in the same tab keeps them (and a reload cannot reset a budget), a new tab
// starts from the default hires. What is read back is checked like any hire, keeps its
// recorded tier and is interviewed again on load, like the default hires.
//
// HiringBoard, the page's hiring board, which is also the boundary diagram: this site's
// box with its own agents and the tools they hold, and one dashed origin box per hired
// position with its contractor, tier, last interview, budget and sign-off, plus the
// candidates. It runs the interviews (contractor-probe.js, loaded with import()), binds
// the link slots to the current contractors as the runtime reads them (P-1), and lights
// boxes and lines from the runtime's trace while agents work:
//
//   HiringBoard.start()              Render the board and re-interview the default hires.
//   HiringBoard.attach(engine)       Bind the link slots and follow the trace, once the
//                                    runtime has booted (site.js).
//   HiringBoard.interview(position, networkUrl)
//                                    Interview a candidate; resolves with {report, record}.
//   HiringBoard.ready                A promise that settles when the load-time interviews
//                                    have, for tests.
//
// Demo Replay must not use up budgets: site.js asks replay.js's DemoReplay (enabled or
// busy) before it charges, so Replay needs no wiring here.

/**
 * Keeps the hired positions, the per-host budgets and the candidate list in page memory
 * for this visit.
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
   * How many calls one partner host may take in one visit: a hired contractor, or a site
   * a hired contractor's own network calls (both get a consent card).
   */
  static BUDGET_LIMIT = 3;

  /**
   * The most candidates the list keeps, so a long search answer cannot flood the board.
   */
  static MAX_CANDIDATES = 20;

  /**
   * The most candidates one call adds, so two Recruiter answers cannot fill the list.
   */
  static MAX_NEW_CANDIDATES = 5;

  /**
   * The most characters of a Reviewer's rules version the page keeps, from its interview
   * and from each verdict alike, so the two still compare and a long one cannot flood
   * the board, the queue or the receipt.
   */
  static MAX_POLICY_VERSION = 64;

  /**
   * The most characters of a contractor's name the page keeps. The name is the brand
   * the site gives itself, so the page shows it after the host, marked as such.
   */
  static MAX_NAME = 60;

  /**
   * The sessionStorage key that keeps the hiring state across reloads of one tab.
   */
  static STORAGE_KEY = "opc-hiring-v1";

  /**
   * The tiers an interview gives (contractor-probe.js).
   */
  static TIERS = ["qualified", "advisory", "unreachable"];

  /**
   * Hosts on the visitor's own machine. A network URL may use http only on one of them,
   * and only a page that is itself on one of them takes such a candidate: an interview
   * from the public page would make the visitor's browser call their own machine.
   */
  static LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

  /**
   * Tell whether a URL hostname resolves to the visitor's own machine: localhost, any
   * *.localhost subdomain, 127.0.0.0/8, 0.0.0.0/8, [::1], [::] or an IPv4-mapped or
   * IPv4-compatible loopback address (with any trailing DNS dot stripped).
   *
   * :param hostname: A URL's hostname, as new URL(text).hostname returns it.
   * :return: True when the host points at this machine.
   */
  static isLoopbackHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/\.+$/, "");
    if (host === "localhost" || host.endsWith(".localhost")) {
      return true;
    }
    if (/^(?:127|0)(?:\.\d{1,3}){3}$/.test(host)) {
      return true;
    }
    return host === "[::]"
      || /^\[::(?:[0-9a-f]{1,4}|(?:ffff:(?:0:)?)?(?:(?:7f[0-9a-f]{2}|[0-9a-f]{1,2}):[0-9a-f]{1,4}|(?:127|0)(?:\.\d{1,3}){3}))\]$/.test(host);
  }

  /**
   * The contractors hired when the page opens. Both were graded by the live interview
   * (contractor-probe): Review Desk qualified as Reviewer with rules 2026-12-15.7, Rayo
   * qualified as Recruiter. The hiring board interviews again on load.
   */
  static DEFAULT_HIRES = {
    reviewer: {
      name: "Review Desk",
      networkUrl: "https://review.whyiyhw.com/review_desk",
      origin: "https://review.whyiyhw.com",
      bridgeUrl: "https://review.whyiyhw.com/bridge/action-bridge.html",
      tier: "qualified",
      policyVersion: "2026-12-15.7",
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
   * The candidates listed when the page opens, each with the record of the same live
   * interview on 2026-12-14, so a listed candidate can be hired before the board
   * interviews it again. QuorumBus shares real tools, but not review_release_card.
   */
  static DEFAULT_CANDIDATES = [
    {...Hiring.DEFAULT_HIRES.reviewer, position: "reviewer"},
    {
      name: "QuorumBus",
      networkUrl: "https://marsone507-jpg.github.io/quorumbus/quorum_bus",
      origin: "https://marsone507-jpg.github.io",
      bridgeUrl: "https://marsone507-jpg.github.io/quorumbus/bridge/action-bridge.html",
      tier: "advisory",
      policyVersion: null,
      interviewedAt: "2026-12-14T18:26:23.982Z",
      position: "reviewer",
    },
    {...Hiring.DEFAULT_HIRES.recruiter, position: "recruiter"},
  ];

  /**
   * The current state. Read it through the methods below, which return copies.
   */
  static state = Hiring.restore(Hiring.initialState());

  /**
   * Build the state a new tab opens with: the default hires, empty budgets, no partners
   * of hired sites, no blocked calls, no swap to undo and the default candidates.
   *
   * :return: The state.
   */
  static initialState() {
    const candidates = [];
    for (const entry of Hiring.DEFAULT_CANDIDATES) {
      candidates.push({
        networkUrl: entry.networkUrl,
        origin: entry.origin,
        name: entry.name,
        position: entry.position,
        tier: entry.tier,
        interviewedFor: entry.position,
        interviewedAt: entry.interviewedAt,
        source: "default",
        addedAt: null,
      });
    }
    return {
      contractors: JSON.parse(JSON.stringify(Hiring.DEFAULT_HIRES)),
      budgets: new Map(),
      partners: new Map(),
      blockedThisTurn: [],
      candidates: candidates,
      recorded: new Map(),
      swappedFrom: null,
    };
  }

  /**
   * Bring back what save() kept in this tab, into a fresh state, after checking each
   * part: a contractor must pass recordProblem() as a hire does (a vacant position stays
   * vacant), a budget is a host with a whole number of calls up to the limit, and the
   * swap's way back is a checked contractor record. Anything else is left at its default. A
   * restored contractor keeps the tier of its last interview, and the board interviews it
   * again on load; it and any swapped-from Reviewer are listed as candidates and kept in
   * recorded so "Swap back" can restore them before a fresh interview runs.
   *
   * :param state: A state from initialState(), changed in place.
   * :return: The state.
   */
  static restore(state) {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(Hiring.STORAGE_KEY));
    } catch (error) {
      // No storage here (Node, the action bridge's frame, a blocked storage): defaults.
      return state;
    }
    if (saved === null || typeof saved !== "object" || saved.version !== 1) {
      return state;
    }
    const host = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
    for (const key of Object.keys(Hiring.POSITIONS)) {
      const record = saved.contractors && typeof saved.contractors === "object" ? saved.contractors[key] : undefined;
      if (record === null) {
        state.contractors[key] = null;
        continue;
      }
      let problem = "not a record";
      try {
        problem = record && typeof record === "object" ? Hiring.recordProblem(key, record) : problem;
      } catch (error) {
        problem = error.message;
      }
      if (problem) {
        continue;
      }
      const contractor = Hiring.contractorRecord(record);
      state.contractors[key] = contractor;
      state.recorded.set(`${key}::${contractor.networkUrl}`, contractor);
      if (!state.candidates.some((item) => item.networkUrl === contractor.networkUrl)) {
        state.candidates.push({
          networkUrl: contractor.networkUrl, origin: contractor.origin, name: contractor.name,
          position: key, tier: contractor.tier, interviewedFor: key, interviewedAt: contractor.interviewedAt,
          source: "restored", addedAt: null,
        });
      }
    }
    for (const [name, used] of Array.isArray(saved.budgets) ? saved.budgets : []) {
      if (typeof name === "string" && host.test(name) && Number.isInteger(used) && used > 0) {
        state.budgets.set(name, Math.min(used, Hiring.BUDGET_LIMIT));
      }
    }
    for (const [name, partnerOf] of Array.isArray(saved.partners) ? saved.partners : []) {
      if (typeof name === "string" && host.test(name) && (partnerOf === null || (typeof partnerOf === "string" && host.test(partnerOf)))) {
        state.partners.set(name, partnerOf);
      }
    }
    const swapRecord = saved.swappedFrom;
    if (swapRecord && typeof swapRecord === "object") {
      let problem = "not a record";
      try {
        problem = Hiring.recordProblem("reviewer", swapRecord);
      } catch (error) {
        problem = error.message;
      }
      if (!problem && swapRecord.tier !== "unreachable") {
        const previous = Hiring.contractorRecord(swapRecord);
        state.swappedFrom = previous;
        state.recorded.set(`reviewer::${previous.networkUrl}`, previous);
        if (!state.candidates.some((item) => item.networkUrl === previous.networkUrl)) {
          state.candidates.push({
            networkUrl: previous.networkUrl, origin: previous.origin, name: previous.name,
            position: "reviewer", tier: previous.tier, interviewedFor: "reviewer", interviewedAt: previous.interviewedAt,
            source: "restored", addedAt: null,
          });
        }
      }
    }
    return state;
  }

  /**
   * Keep the hires, the budgets, the partners of hired sites and the swap's way back in
   * sessionStorage, for a reload of this tab (restore()).
   */
  static save() {
    try {
      sessionStorage.setItem(Hiring.STORAGE_KEY, JSON.stringify({
        version: 1,
        contractors: Hiring.state.contractors,
        budgets: [...Hiring.state.budgets],
        partners: [...Hiring.state.partners],
        swappedFrom: Hiring.state.swappedFrom,
      }));
    } catch (error) {
      // Storage can be off in a private window; this visit still works.
    }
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
   * Name a contractor or candidate for people: its host first, which the browser
   * vouches for, then the name its network gives itself, which anyone can write (a
   * site on any host can call itself "Review Desk").
   *
   * :param record: A contractor or candidate, with origin and name.
   * :return: Text such as 'review.whyiyhw.com (calls itself "Review Desk")'.
   */
  static label(record) {
    const host = new URL(record.origin).host;
    return record.name && record.name !== host ? `${host} (calls itself “${record.name}”)` : host;
  }

  /**
   * Find the contractor on a host. The runtime names a partner by host (host:port) on
   * its consent cards and in its trace.
   *
   * :param host: The host, such as review.whyiyhw.com or localhost:8150.
   * :return: {position, contractor} for the first position held from that host, or null.
   */
  static contractorByHost(host) {
    for (const key of Object.keys(Hiring.POSITIONS)) {
      const contractor = Hiring.contractor(key);
      if (contractor !== null && new URL(contractor.origin).host === host) {
        return {position: key, contractor: contractor};
      }
    }
    return null;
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
    const problem = Hiring.recordProblem(position, record);
    if (problem) {
      return {ok: false, reason: problem};
    }
    if (record.tier === "unreachable") {
      return {ok: false, reason: "An unreachable site cannot be hired."};
    }
    Hiring.state.contractors[position] = Hiring.contractorRecord(record);
    Hiring.changed();
    let note = "";
    if (record.tier === "advisory") {
      note = Hiring.POSITIONS[position].signs
        ? "Advisory only: no sign-off. The dispatch stays locked until a qualified Reviewer passes each card."
        : "Advisory only: its answers are suggestions.";
    }
    return {ok: true, contractor: Hiring.contractor(position), note: note};
  }

  /**
   * Update the current contractor from a new interview of the same network: its tier,
   * bridge, rules version and interview time. Unlike hire(), an unreachable tier is kept,
   * so the board and the dispatch gate tell the truth about a contractor that went down;
   * the link stays bound until the visitor fires or replaces it.
   *
   * :param position: A key of POSITIONS.
   * :param record: The interview's record, as for hire(), for the same networkUrl.
   * :return: {ok: true, contractor}, or {ok: false, reason} when the position is held by
   *   another network or the record is wrong.
   */
  static regrade(position, record) {
    const problem = Hiring.recordProblem(position, record);
    if (problem) {
      return {ok: false, reason: problem};
    }
    const current = Hiring.state.contractors[position];
    if (!current || current.networkUrl !== record.networkUrl) {
      return {ok: false, reason: `${record.networkUrl} does not hold the ${Hiring.POSITIONS[position].title} position.`};
    }
    Hiring.state.contractors[position] = Hiring.contractorRecord({...record, name: record.name || current.name});
    Hiring.changed();
    return {ok: true, contractor: Hiring.contractor(position)};
  }

  /**
   * Say what is wrong with a contractor record for a position, for hire() and regrade().
   *
   * :param position: A key of POSITIONS.
   * :param record: The record to check.
   * :return: "" when it may hold the position, otherwise the reason.
   */
  static recordProblem(position, record) {
    if (!Object.hasOwn(Hiring.POSITIONS, position)) {
      return `There is no position "${position}". Use reviewer or recruiter.`;
    }
    const problem = Hiring.networkUrlProblem(record && record.networkUrl);
    if (problem) {
      return problem;
    }
    const origin = new URL(record.networkUrl).origin;
    if (record.origin !== origin) {
      return `The record's origin ${record.origin} is not the network's origin ${origin}.`;
    }
    if (record.bridgeUrl && new URL(record.bridgeUrl).origin !== origin) {
      return "The bridge must be on the contractor's own origin.";
    }
    if (!Hiring.TIERS.includes(record.tier)) {
      return "Interview the site first: its tier is unknown.";
    }
    if (Hiring.POSITIONS[position].signs && record.tier === "qualified" && !record.policyVersion) {
      return "A qualified Reviewer needs the rules version from its interview.";
    }
    return "";
  }

  /**
   * Copy the fields a contractor keeps from a checked record.
   *
   * :param record: A record recordProblem() accepted.
   * :return: The contractor as the state keeps it.
   */
  static contractorRecord(record) {
    const at = typeof record.interviewedAt === "string" && !Number.isNaN(Date.parse(record.interviewedAt)) ? record.interviewedAt : null;
    return {
      name: String(record.name || new URL(record.networkUrl).pathname.split("/").pop()).slice(0, Hiring.MAX_NAME),
      networkUrl: new URL(record.networkUrl).href,
      origin: record.origin,
      bridgeUrl: record.bridgeUrl ? new URL(record.bridgeUrl).href : null,
      tier: record.tier,
      policyVersion: typeof record.policyVersion === "string" ? record.policyVersion.slice(0, Hiring.MAX_POLICY_VERSION) : null,
      interviewedAt: at,
    };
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
   * Read one partner host's budget.
   *
   * :param host: The host (host:port), as the runtime's consent card names it.
   * :return: {used, limit}.
   */
  static budget(host) {
    return {used: Hiring.state.budgets.get(host) || 0, limit: Hiring.BUDGET_LIMIT};
  }

  /**
   * Count one call to a partner host. Call it once the visitor allowed the call, so a
   * declined call costs nothing. At the limit it counts nothing, records the block in
   * blocked_this_turn and refuses.
   *
   * :param host: The host the consent card names.
   * :param partnerOf: For a host nobody hired, the host of the hired site whose network
   *   called it, or null.
   * :return: {ok: true, used, limit}, or {ok: false, reason, used, limit}.
   */
  static charge(host, partnerOf = null) {
    const {used, limit} = Hiring.budget(host);
    if (used >= limit) {
      const reason = `Budget reached (${used}/${limit}) — call blocked before consent`;
      Hiring.block(host, reason, partnerOf);
      return {ok: false, reason: reason, used: used, limit: limit};
    }
    if (Hiring.contractorByHost(host) === null && (partnerOf || !Hiring.state.partners.has(host))) {
      Hiring.state.partners.set(host, partnerOf);
    }
    Hiring.state.budgets.set(host, used + 1);
    Hiring.changed();
    return {ok: true, used: used + 1, limit: limit};
  }

  /**
   * Record a call to a partner host that the page stopped in this visitor turn, so the
   * assistant can tell a stop by the page from a visitor's "no".
   *
   * :param host: The host the consent card names.
   * :param reason: Why the page stopped it.
   * :param partnerOf: For a host nobody hired, the hired site's host that called it.
   */
  static block(host, reason, partnerOf = null) {
    const hired = Hiring.contractorByHost(host);
    if (hired === null && (partnerOf || !Hiring.state.partners.has(host))) {
      Hiring.state.partners.set(host, partnerOf);
    }
    Hiring.state.blockedThisTurn.push({
      host: host,
      origin: hired === null ? null : hired.contractor.origin,
      partner_of: hired === null ? partnerOf : null,
      reason: reason,
    });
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
   * the end. A host on this machine is taken only when this page is on this machine too.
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
    const local = Hiring.isLoopbackHost(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      return `${url.href} must use https.`;
    }
    if (local && typeof location !== "undefined" && !Hiring.isLoopbackHost(location.hostname)) {
      return `${url.href} is on your own machine. Only a copy of this page running on your machine can interview it.`;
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
   * else: other text, this site itself, URLs already listed, and any beyond
   * MAX_NEW_CANDIDATES in one call. When the list is full, the oldest candidate that the
   * page did not list itself, that holds no position and that is not being interviewed
   * makes room; with none such, the new one is dropped.
   *
   * :param urls: The texts to check, such as the network URLs in a Recruiter's answer.
   * :param source: Where they came from: "recruiter", or "pasted" from the board.
   * :param position: The position they are listed for, or null for any position.
   * :return: {added, dropped, removed}: the candidates added, {url, reason} for each text
   *   dropped, and the network URLs that made room.
   */
  static addCandidates(urls, source, position = null) {
    const added = [];
    const dropped = [];
    const removed = [];
    const own = typeof location === "undefined" ? "" : location.origin;
    for (const text of urls) {
      if (added.length >= Hiring.MAX_NEW_CANDIDATES) {
        dropped.push({url: String(text), reason: `Only ${Hiring.MAX_NEW_CANDIDATES} new candidates are taken at a time.`});
        continue;
      }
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
      } else if (Hiring.state.candidates.length >= Hiring.MAX_CANDIDATES && !Hiring.makeRoom(removed)) {
        dropped.push({url: url.href, reason: `The list is full (${Hiring.MAX_CANDIDATES}) of candidates that are listed by this page, hired or being interviewed.`});
      } else {
        const candidate = {
          networkUrl: url.href,
          origin: url.origin,
          name: url.pathname.split("/").pop(),
          position: position,
          tier: null,
          interviewedFor: null,
          interviewedAt: null,
          source: source,
          addedAt: new Date().toISOString(),
        };
        Hiring.state.candidates.push(candidate);
        added.push({...candidate});
      }
    }
    if (added.length || removed.length) {
      Hiring.changed();
    }
    return {added: added, dropped: dropped, removed: removed};
  }

  /**
   * Take the oldest candidate off a full list, for addCandidates(): one that this page
   * did not list itself, that holds no position and that is not being interviewed.
   *
   * :param removed: The list to add the removed network URL to.
   * :return: True when a candidate made room.
   */
  static makeRoom(removed) {
    const held = Object.values(Hiring.state.contractors).filter(Boolean).map((item) => item.networkUrl);
    if (Hiring.state.swappedFrom) {
      held.push(Hiring.state.swappedFrom.networkUrl);
    }
    const busy = [...HiringBoard.pending.keys()].map((key) => key.slice(key.indexOf("::") + 2));
    const index = Hiring.state.candidates.findIndex((item) => item.source !== "default"
      && !held.includes(item.networkUrl) && !busy.includes(item.networkUrl));
    if (index < 0) {
      return false;
    }
    removed.push(Hiring.state.candidates[index].networkUrl);
    Hiring.state.candidates.splice(index, 1);
    return true;
  }

  /**
   * Note a candidate's latest interview, so the board and the assistant see its tier.
   *
   * :param networkUrl: The candidate's network URL.
   * :param position: The position it was interviewed for.
   * :param tier: The tier the interview gave.
   * :param interviewedAt: When, as an ISO date-time string.
   */
  static recordInterview(networkUrl, position, tier, interviewedAt) {
    const candidate = Hiring.state.candidates.find((item) => item.networkUrl === networkUrl);
    if (candidate) {
      candidate.tier = tier;
      candidate.interviewedFor = position;
      candidate.interviewedAt = interviewedAt;
      Hiring.changed();
    }
  }

  /**
   * Describe the hiring state as plain JSON: each position with its contractor, the
   * contractor's page and budget, the partners hired sites called with their budgets,
   * the calls blocked in this visitor turn, and the candidates.
   *
   * :return: {positions, partners, blocked_this_turn, candidates}. partners are
   *   {host, partner_of, budget}: sites nobody hired that a hired site's network called.
   */
  static snapshot() {
    const positions = [];
    for (const position of Object.values(Hiring.POSITIONS)) {
      const contractor = Hiring.contractor(position.key);
      if (contractor !== null) {
        // The network URL is not a page; the folder that holds the manifest is the site.
        contractor.pageUrl = new URL("./", contractor.networkUrl).href;
        contractor.budget = Hiring.budget(new URL(contractor.origin).host);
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
    const partners = [];
    for (const [host, partnerOf] of Hiring.state.partners) {
      if (Hiring.contractorByHost(host) === null) {
        partners.push({host: host, partner_of: partnerOf, budget: Hiring.budget(host)});
      }
    }
    return {
      positions: positions,
      partners: partners,
      blocked_this_turn: JSON.parse(JSON.stringify(Hiring.state.blockedThisTurn)),
      candidates: JSON.parse(JSON.stringify(Hiring.state.candidates)),
    };
  }

  /**
   * Tell the page that the hiring state changed, and keep it for a reload of this tab.
   */
  static changed() {
    if (typeof document !== "undefined") {
      Hiring.save();
      document.dispatchEvent(new CustomEvent("opc:hiring", {detail: Hiring.snapshot()}));
    }
  }
}

/**
 * The hiring board: an org chart that is also the boundary diagram. This site's box holds
 * its own agents with the tools they hold; each hired position is a box with a dashed
 * origin boundary, its contractor, tier, last interview, budget and who can sign off,
 * plus its candidates. Read-only as a diagram: nothing is dragged or edited.
 *
 * The board keeps the link slots bound to whoever Hiring says holds each position, in
 * both places the runtime reads (P-1): the network's in-memory link and this origin's
 * localStorage. Firing also takes the origin out of engine.runtimeAllowedPeers, which the
 * runtime never clears itself.
 */
export class HiringBoard {
  /**
   * The booted runtime engine, or null until attach() (or when the assistant failed).
   */
  static engine = null;

  /**
   * App from script.js, for its element helpers and the dispatch gate. Set in start().
   */
  static App = null;

  /**
   * This site's own agents from the published network file: name -> tool names.
   */
  static agentTools = new Map();

  /**
   * The interviews run in this visit, by "position::networkUrl": {report, record}, where
   * record is ready for Hiring.hire().
   */
  static results = new Map();

  /**
   * The interviews running or waiting now, by the same key: a promise of {report, record}.
   */
  static pending = new Map();

  /**
   * The end of the line of interviews. They run one at a time, so a burst of them (the
   * load-time ones, a visitor clicking Interview on many candidates) never loads several
   * partner bridges and network files at once.
   */
  static queue = Promise.resolve();

  /**
   * The origin each link slot is bound to now, by slot, so a swap or a fire knows which
   * origin to take out of runtimeAllowedPeers.
   */
  static bound = {};

  /**
   * The consent card's token estimate for the last call to each contractor origin.
   */
  static estimates = new Map();

  /**
   * The last verdict this page fetched from each Reviewer origin ("pass" or "send_back"),
   * from the "opc:review" event script.js sends after a direct verify. The line to the
   * Reviewer's box takes its color; trace previews are never parsed for it.
   */
  static verdicts = new Map();

  /**
   * The elements each running trace span lit, by span id.
   */
  static lit = new Map();

  /**
   * A promise that settles once the load-time interviews of the default hires have.
   */
  static ready = Promise.resolve();

  /**
   * The advisory Reviewer the one-click swap hires, to show the dispatch gate locking.
   */
  static QUORUMBUS = "https://marsone507-jpg.github.io/quorumbus/quorum_bus";

  /**
   * What matters about each of this site's agents, shown as a tag on its node.
   */
  static AGENT_TAGS = {
    opc_fleet_assistant: "Triggers the dispatch, after you confirm",
    release_builder: "Writes the card",
    publisher_agent: "Writes the release note",
  };

  /**
   * The tools that decide the release: who writes the card, who fetches the verdict,
   * who gives it and who dispatches. They stand out among the tools a box holds.
   */
  static KEY_TOOLS = [
    "website_save_release_card",
    "website_verify_release_card",
    "website_submit_demo_job",
    "review_release_card",
    "search_agentic_web",
  ];

  /**
   * The words on each tier's badge.
   */
  static TIER_LABELS = {qualified: "Qualified", advisory: "Advisory", unreachable: "Unreachable"};

  /**
   * Render the board in #hiring-board and start the load-time interviews of the default
   * hires: the Review Desk with its work samples (pure code, and its answer refreshes the
   * rules version), Rayo with its catalog only. Until they answer, the records in
   * Hiring.DEFAULT_HIRES stand.
   */
  static async start() {
    const root = document.querySelector("#hiring-board");
    if (!root) {
      return;
    }
    const { App } = await import("./script.js");
    HiringBoard.App = App;
    HiringBoard.root = root;
    HiringBoard.build(root);
    document.addEventListener("opc:hiring", HiringBoard.onHiring);
    document.addEventListener("opc:queue", HiringBoard.renderGate);
    document.addEventListener("opc:review", HiringBoard.onReview);
    HiringBoard.renderPositions();
    HiringBoard.loadAgentTools();
    const interviews = [];
    for (const position of Object.keys(Hiring.POSITIONS)) {
      const contractor = Hiring.contractor(position);
      if (contractor !== null) {
        interviews.push(HiringBoard.interview(position, contractor.networkUrl));
      }
    }
    HiringBoard.ready = Promise.allSettled(interviews);
  }

  /**
   * Take the booted runtime: bind the link slots to the current contractors and follow
   * the trace to light the boxes. site.js calls this right after boot.
   *
   * :param engine: The runtime's engine.
   */
  static attach(engine) {
    HiringBoard.engine = engine;
    HiringBoard.bindSlots();
    engine.trace.addEventListener("event", HiringBoard.onTrace);
  }

  /**
   * Make each link slot follow Hiring, in both places the runtime reads: the network's
   * in-memory link, which wins, and this origin's localStorage, which a reload reads. A
   * vacant position's link is deleted from both. An origin no slot is bound to any more
   * leaves runtimeAllowedPeers, so the runtime cannot call it again unasked.
   */
  static bindSlots() {
    const engine = HiringBoard.engine;
    if (!engine || !engine.top) {
      return;
    }
    const network = engine.top.network;
    const before = {...HiringBoard.bound};
    for (const position of Object.values(Hiring.POSITIONS)) {
      const ref = position.slot;
      const key = `nsdeploy-link-v1::${engine.top.base}::${network.name}::${ref}`;
      const contractor = Hiring.contractor(position.key);
      try {
        if (contractor !== null) {
          network.setLink(ref, contractor.networkUrl);
          localStorage.setItem(key, contractor.networkUrl);
        } else {
          delete network.links[ref];
          localStorage.removeItem(key);
        }
      } catch (error) {
        // Storage can be off in a private window; the in-memory link still holds.
        console.warn("Could not store the link binding", error);
      }
      if (contractor !== null) {
        HiringBoard.bound[ref] = contractor.origin;
      } else {
        delete HiringBoard.bound[ref];
      }
    }
    const still = Object.values(HiringBoard.bound);
    for (const origin of Object.values(before)) {
      if (!still.includes(origin)) {
        engine.runtimeAllowedPeers.delete(origin);
      }
    }
  }

  /**
   * Interview a candidate for a position with contractor-probe.js, keep the result, and
   * regrade the current contractor when it is the one interviewed. A Reviewer runs its
   * work samples, which are pure code and give its rules version; a Recruiter is graded
   * on its catalog only, so no search runs on the partner's site. Interviews wait in
   * one line (queue); asking again for one that is waiting or running joins it.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param networkUrl: The candidate's network URL. Its canonical form (url.href) names
   *   the interview, as it names the candidate on the list.
   * :return: A promise of {report, record}: the probe's report, and the record
   *   Hiring.hire() takes.
   */
  static interview(position, networkUrl) {
    try {
      networkUrl = new URL(networkUrl).href;
    } catch (error) {
      // Not a URL: the probe says so in its report.
    }
    const key = `${position}::${networkUrl}`;
    if (HiringBoard.pending.has(key)) {
      return HiringBoard.pending.get(key);
    }
    const running = HiringBoard.queue.then(() => HiringBoard.runInterview(position, networkUrl)).finally(() => {
      HiringBoard.pending.delete(key);
      HiringBoard.renderPositions();
      const current = Hiring.contractor("reviewer");
      if (position === "reviewer" && current !== null && current.networkUrl === networkUrl) {
        HiringBoard.App?.page?.renderQueue();
      }
    });
    HiringBoard.queue = running.catch(() => {});
    HiringBoard.pending.set(key, running);
    HiringBoard.renderPositions();
    const current = Hiring.contractor("reviewer");
    if (position === "reviewer" && current !== null && current.networkUrl === networkUrl) {
      HiringBoard.App?.page?.renderQueue();
    }
    return running;
  }

  /**
   * Run one interview for interview().
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param networkUrl: The candidate's network URL.
   * :return: A promise of {report, record}.
   */
  static async runInterview(position, networkUrl) {
    // What the probe's bridge client saw: the bridge page, the partner's brand and the
    // rules version its work samples answered with. The report itself has none of them.
    const seen = {bridgeUrl: null, brand: null, policyVersion: null};
    let report = null;
    try {
      const { ContractorProbe } = await import("./contractor-probe.js");
      const { ActionBridgeClient } = await import("./runtime/action-transport.js");
      report = await ContractorProbe.probe(networkUrl, {
        position: position,
        workSamples: Hiring.POSITIONS[position].signs,
        bridgeClient: HiringBoard.recordingClient(ActionBridgeClient, seen),
      });
    } catch (error) {
      report = {
        url: networkUrl, origin: null, network: null, tier: "unreachable", position: position,
        checks: [], diagnostics: [], officialCheckerWouldSay: null, sharedActions: null,
        summary: `The interview could not run: ${error.message}`, totalMs: 0,
      };
    }
    const candidate = Hiring.state.candidates.find((item) => item.networkUrl === networkUrl);
    const record = {
      name: seen.brand || (candidate && candidate.name) || report.network || networkUrl,
      networkUrl: networkUrl,
      origin: report.origin,
      bridgeUrl: seen.bridgeUrl,
      tier: report.tier,
      policyVersion: report.tier === "qualified" && Hiring.POSITIONS[position].signs ? seen.policyVersion : null,
      interviewedAt: new Date().toISOString(),
    };
    const key = `${position}::${networkUrl}`;
    const result = {report: report, record: record};
    HiringBoard.results.set(key, result);
    HiringBoard.pending.delete(key);
    Hiring.recordInterview(networkUrl, position, report.tier, record.interviewedAt);
    const current = Hiring.contractor(position);
    if (current !== null && current.networkUrl === networkUrl) {
      Hiring.regrade(position, record);
    }
    return result;
  }

  /**
   * Make a stand-in for the runtime's ActionBridgeClient that the probe constructs as
   * usual, and that notes what the probe does not report: the bridge page, the brand and
   * the policy_version in the work samples' answers.
   *
   * :param ActionBridgeClient: The runtime's client class.
   * :param seen: The object to note into.
   * :return: A constructor for the probe's bridgeClient option.
   */
  static recordingClient(ActionBridgeClient, seen) {
    return function RecordingBridgeClient(url, brand) {
      seen.bridgeUrl = url;
      seen.brand = brand;
      const client = new ActionBridgeClient(url, brand);
      const request = client.request.bind(client);
      client.request = async (kind, payload) => {
        const value = await request(kind, payload);
        if (kind === "execute" && value && typeof value.policy_version === "string") {
          seen.policyVersion = value.policy_version.slice(0, Hiring.MAX_POLICY_VERSION);
        }
        return value;
      };
      return client;
    };
  }

  /**
   * Find the record to hire a candidate with: its latest interview in this visit, or the
   * record of the interview listed with it.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param networkUrl: The candidate's network URL.
   * :return: {record, live}, or null when nobody interviewed it for this position.
   */
  static hireRecord(position, networkUrl) {
    const key = `${position}::${networkUrl}`;
    const result = HiringBoard.results.get(key);
    if (result) {
      return {record: result.record, live: true};
    }
    const restored = Hiring.state.recorded.get(key);
    if (restored) {
      return {record: JSON.parse(JSON.stringify(restored)), live: false};
    }
    const listed = Hiring.DEFAULT_CANDIDATES.find((item) => item.networkUrl === networkUrl && item.position === position);
    if (listed) {
      const record = {...listed};
      delete record.position;
      return {record: record, live: false};
    }
    return null;
  }

  /**
   * Say why a candidate cannot be hired into a position now.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param networkUrl: The candidate's network URL.
   * :return: "" when it can be, otherwise the reason.
   */
  static hireProblem(position, networkUrl) {
    if (HiringBoard.pending.has(`${position}::${networkUrl}`)) {
      return "Interviewing now.";
    }
    const found = HiringBoard.hireRecord(position, networkUrl);
    if (found === null) {
      return `Interview it for ${Hiring.POSITIONS[position].title} first.`;
    }
    if (found.record.tier === "unreachable") {
      return "Unreachable: it cannot be hired.";
    }
    return "";
  }

  /**
   * Hire a candidate that passed the hiring rules, from a board button.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param networkUrl: The candidate's network URL.
   */
  static hireFromBoard(position, networkUrl) {
    const problem = HiringBoard.hireProblem(position, networkUrl);
    const found = HiringBoard.hireRecord(position, networkUrl);
    const result = problem ? {ok: false, reason: problem} : Hiring.hire(position, found.record);
    if (result.ok && position === "reviewer" && networkUrl !== HiringBoard.QUORUMBUS) {
      Hiring.state.swappedFrom = null;
      Hiring.save();
    }
    const reinterview = result.ok && Hiring.POSITIONS[position].signs && !found.live;
    if (reinterview) {
      HiringBoard.interview(position, networkUrl);
    }
    HiringBoard.say(position, result.ok
      ? `Hired ${Hiring.label(result.contractor)} as ${Hiring.POSITIONS[position].title}. ${result.note}${reinterview ? " Interviewing again now…" : ""}`.trim()
      : result.reason);
  }

  /**
   * Fire the current contractor from a board button. The link is unbound, so the
   * assistant can no longer call it.
   *
   * :param position: A key of Hiring.POSITIONS.
   */
  static fireFromBoard(position) {
    const result = Hiring.fire(position);
    HiringBoard.say(position, result.fired
      ? `Fired ${Hiring.label(result.fired)}. Its link is unbound: it gets no more calls until someone is hired.`
      : "Nobody held this position.");
  }

  /**
   * The Reviewer box's one-click switch: hire QuorumBus, which does not implement the
   * Reviewer contract, so the dispatch gate locks; or, when it holds the position, swap
   * back to the Reviewer it replaced (the Review Desk by default). Both go through
   * hireProblem() and hireRecord(), like any hire from the board, so swapping back uses
   * the latest interview in this visit: a Reviewer that a new interview graded advisory
   * or unreachable does not come back qualified.
   */
  static swapQuorumBus() {
    const current = Hiring.contractor("reviewer");
    const back = current !== null && current.networkUrl === HiringBoard.QUORUMBUS;
    const backUrl = (Hiring.state.swappedFrom && Hiring.state.swappedFrom.networkUrl) || Hiring.DEFAULT_HIRES.reviewer.networkUrl;
    const target = back ? backUrl : HiringBoard.QUORUMBUS;
    const problem = HiringBoard.hireProblem("reviewer", target);
    const found = problem ? null : HiringBoard.hireRecord("reviewer", target);
    const result = problem ? {ok: false, reason: problem} : Hiring.hire("reviewer", found.record);
    if (!result.ok) {
      HiringBoard.say("reviewer", result.reason);
      return;
    }
    // Keep the replaced Reviewer's checked record so "Swap back" works after a reload
    // too, and re-interview it on the spot if this visit has not interviewed it yet.
    Hiring.state.swappedFrom = back ? null : current;
    Hiring.save();
    if (back && !found.live) {
      HiringBoard.interview("reviewer", target);
      HiringBoard.say("reviewer", `Swapped back to ${Hiring.label(result.contractor)} (recorded; interviewing again now…).`);
      return;
    }
    HiringBoard.say("reviewer", back
      ? `Swapped back to ${Hiring.label(result.contractor)} (${result.contractor.tier}, interviewed ${HiringBoard.time(result.contractor.interviewedAt)}). ${result.note}`.trim()
      : `Swapped to QuorumBus. ${result.note}`);
  }

  /**
   * Add a pasted network URL to a position's candidates and interview it.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param event: The paste form's submit event.
   */
  static onPaste(position, event) {
    event.preventDefault();
    const form = event.currentTarget;
    const field = form.querySelector("input");
    const message = form.querySelector(".org-paste-msg");
    let text = field.value.trim();
    try {
      // The list and the interview both use the canonical form, such as a lower-case host.
      text = new URL(text).href;
    } catch (error) {
      // addCandidates() says why it is not a network URL.
    }
    const listed = Hiring.state.candidates.find((item) => item.networkUrl === text);
    if (!listed) {
      const added = Hiring.addCandidates([text], "pasted", position);
      if (!added.added.length) {
        message.textContent = added.dropped[0].reason;
        return;
      }
    }
    message.textContent = `Interviewing ${text}…`;
    field.value = "";
    HiringBoard.interview(position, text).then((result) => {
      message.textContent = `${text}: ${HiringBoard.TIER_LABELS[result.report.tier]}.`;
    });
  }

  /**
   * Show a short message in a position's box, such as the result of a hire.
   *
   * :param position: A key of Hiring.POSITIONS.
   * :param text: The message.
   */
  static say(position, text) {
    const note = HiringBoard.root.querySelector(`[data-box="${position}"] .org-note`);
    if (note) {
      note.textContent = text;
    }
  }

  /**
   * Keep the consent card's token estimate for a contractor, for its box (site.js).
   *
   * :param origin: The contractor's origin.
   * :param est: The card's estimate, {totalTokens}, or undefined.
   */
  static noteEstimate(origin, est) {
    if (est && est.totalTokens) {
      HiringBoard.estimates.set(origin, est.totalTokens);
    }
  }

  /**
   * Follow a change of the hiring state: rebind the slots and redraw the boxes.
   */
  static onHiring() {
    HiringBoard.bindSlots();
    HiringBoard.renderPositions();
  }

  /**
   * Keep the verdict this page fetched from a Reviewer, to color the line to its box.
   *
   * :param event: The "opc:review" event, with {taskId, verdict, reviewerOrigin}.
   */
  static onReview(event) {
    HiringBoard.verdicts.set(event.detail.reviewerOrigin, event.detail.verdict);
    HiringBoard.renderPositions();
  }

  /**
   * Light what a trace span is about while it runs: this site's agent nodes and tool
   * chips; a hired box and the line to it for a call to its origin (remote_call, and the
   * partner's own agent and tool spans); the line for the link slot tool.
   *
   * :param event: The trace bus's "event", with the flat span in detail.
   */
  static onTrace(event) {
    const span = event.detail || {};
    if (span.phase === "start") {
      const targets = HiringBoard.traceTargets(span);
      if (targets.length) {
        HiringBoard.lit.set(span.id, targets);
        for (const element of targets) {
          element.classList.add("is-live");
        }
      }
    } else if (span.phase === "end" && HiringBoard.lit.has(span.id)) {
      const targets = HiringBoard.lit.get(span.id);
      HiringBoard.lit.delete(span.id);
      const still = new Set([...HiringBoard.lit.values()].flat());
      for (const element of targets) {
        if (!still.has(element)) {
          element.classList.remove("is-live");
        }
      }
    }
  }

  /**
   * Find the board's elements a trace span is about.
   *
   * :param span: The span's fields: kind, origin (host), agent, tool, peerOrigin.
   * :return: The elements, possibly none.
   */
  static traceTargets(span) {
    const root = HiringBoard.root;
    if (!root) {
      return [];
    }
    const targets = [];
    const own = span.origin === location.host;
    const hired = Hiring.contractorByHost(span.kind === "remote_call" ? span.peerOrigin : span.origin);
    if (span.kind === "remote_call" && hired !== null) {
      targets.push(root.querySelector(`[data-box="${hired.position}"]`), root.querySelector(`[data-wire="${hired.position}"]`));
    } else if (span.kind === "agent" && own) {
      targets.push(root.querySelector(`[data-node="${CSS.escape(String(span.agent))}"]`));
    } else if (span.kind === "tool" && own) {
      targets.push(...root.querySelectorAll(`[data-home] [data-tool="${CSS.escape(String(span.tool))}"]`));
      if (Object.hasOwn(Hiring.POSITIONS, span.tool)) {
        targets.push(root.querySelector(`[data-wire="${span.tool}"]`));
      }
    } else if ((span.kind === "agent" || span.kind === "tool") && hired !== null) {
      const box = root.querySelector(`[data-box="${hired.position}"]`);
      targets.push(box);
      if (span.kind === "tool" && box) {
        targets.push(...box.querySelectorAll(`[data-tool="${CSS.escape(String(span.tool).replace(/^website_/, ""))}"]`));
      }
    }
    return targets.filter(Boolean);
  }

  /**
   * Read this site's agents and their tools from the published network file, the same
   * file the runtime runs, and draw them in this site's box.
   */
  static async loadAgentTools() {
    try {
      const manifest = await (await fetch(new URL("agent-manifest.json", import.meta.url))).json();
      const entry = manifest.networks[0];
      const network = await (await fetch(new URL(entry.hocon, new URL("agent-manifest.json", import.meta.url)))).json();
      for (const spec of network.tools) {
        if (typeof spec.instructions === "string") {
          HiringBoard.agentTools.set(spec.name, spec.tools || []);
        }
      }
    } catch (error) {
      console.warn("Could not read the network file for the hiring board", error);
    }
    HiringBoard.renderHome();
  }

  /**
   * Build the board's frame once: this site's box and an empty box per position, with
   * the line to it, a message line, the candidate list and the paste form. The parts
   * that change are filled by renderHome() and renderPositions(), so a re-render never
   * takes the visitor's text or focus out of the paste field.
   *
   * :param root: The board's container.
   */
  static build(root) {
    const el = HiringBoard.App.element;
    const home = el("section", undefined, "org-home");
    home.dataset.home = "";
    home.setAttribute("aria-label", `This site, ${location.host}`);
    const origin = el("p", undefined, "org-origin");
    const legend = el("span", undefined, "org-legend");
    legend.append(el("span", "key", "org-tool key"), document.createTextNode(" deciding tool"));
    origin.append(el("span", location.host, "domain-badge"), el("span", "This site: its own agents, on its own origin", "org-origin-note"), legend);
    home.append(origin, el("div", undefined, "org-nodes"));
    const hired = el("div", undefined, "org-hired");
    for (const position of Object.values(Hiring.POSITIONS)) {
      const box = el("article", undefined, "org-box");
      box.dataset.box = position.key;
      box.setAttribute("aria-labelledby", `org-${position.key}-title`);
      const wire = el("div", undefined, "org-wire");
      wire.dataset.wire = position.key;
      wire.append(el("span", `link slot "${position.slot}"`));
      const head = el("header", undefined, "org-box-head");
      const title = el("h3", position.title);
      title.id = `org-${position.key}-title`;
      head.append(title, el("span", "Hired site", "org-kind"));
      const current = el("div", undefined, "org-current");
      const note = el("p", undefined, "org-note");
      note.setAttribute("role", "status");
      const candidates = el("details", undefined, "org-candidates");
      const summary = el("summary", "Candidates");
      const list = el("ul", undefined, "org-candidate-list");
      const form = el("form", undefined, "org-paste");
      const label = el("label", "Paste any network URL");
      label.htmlFor = `org-${position.key}-paste`;
      const row = el("div", undefined, "org-paste-row");
      const field = el("input");
      field.id = `org-${position.key}-paste`;
      field.type = "url";
      field.required = true;
      field.placeholder = "https://partner.example/partner_network";
      row.append(field, el("button", "Interview"));
      const message = el("p", undefined, "org-paste-msg");
      message.setAttribute("role", "status");
      form.append(label, row, message);
      form.addEventListener("submit", HiringBoard.onPaste.bind(null, position.key));
      candidates.append(summary, list, form);
      box.append(wire, head, current, note);
      if (position.signs) {
        box.append(el("p", undefined, "org-gate"));
      }
      box.append(candidates);
      hired.append(box);
    }
    root.replaceChildren(home, hired);
  }

  /**
   * Draw this site's agents in its box: each with its name, its network agent, what it
   * decides and the tools it holds, the deciding ones marked.
   */
  static renderHome() {
    const el = HiringBoard.App.element;
    const nodes = HiringBoard.root.querySelector(".org-nodes");
    nodes.replaceChildren();
    for (const agent of HiringBoard.App.AGENTS) {
      if (agent.hired) {
        continue;
      }
      const node = el("div", undefined, "org-node");
      node.dataset.node = agent.network;
      const head = el("div", undefined, "org-node-head");
      head.append(el("strong", agent.name), el("code", agent.network));
      node.append(head);
      if (HiringBoard.AGENT_TAGS[agent.network]) {
        node.append(el("span", HiringBoard.AGENT_TAGS[agent.network], "org-tag"));
      }
      const tools = (HiringBoard.agentTools.get(agent.network) || []).filter((name) => name.startsWith("website_"));
      node.append(HiringBoard.toolList(tools, (name) => name.replace(/^website_/, ""), tools.length > 4));
      nodes.append(node);
    }
  }

  /**
   * Build a list of tool chips, the deciding tools marked. When collapseExtra is true,
   * secondary chips can be collapsed on small viewports behind a toggle button.
   *
   * :param names: The tool names as data-tool values.
   * :param shown: Turns a name into its label.
   * :param collapseExtra: Whether to add a mobile toggle for non-key chips.
   * :return: The list.
   */
  static toolList(names, shown, collapseExtra = false) {
    const el = HiringBoard.App.element;
    const list = el("ul", undefined, "org-tools");
    list.setAttribute("aria-label", "Tools");
    let extraCount = 0;
    for (const name of names) {
      const chip = el("li", shown(name), "org-tool");
      chip.dataset.tool = name;
      if (HiringBoard.KEY_TOOLS.includes(name)) {
        chip.classList.add("key");
      } else if (collapseExtra) {
        chip.classList.add("org-tool-extra");
        extraCount += 1;
      }
      list.append(chip);
    }
    if (collapseExtra && extraCount > 0) {
      const item = el("li", undefined, "org-tool-more");
      const toggle = HiringBoard.App.button(`+${extraCount} tools`, `Show ${extraCount} more tools`, () => {
        const expanded = list.classList.toggle("tools-expanded");
        toggle.textContent = expanded ? "Show fewer" : `+${extraCount} tools`;
        toggle.setAttribute("aria-expanded", String(expanded));
      });
      toggle.className = "org-tools-toggle";
      toggle.setAttribute("aria-expanded", "false");
      item.append(toggle);
      list.append(item);
    }
    return list;
  }

  /**
   * Redraw every position's box: its contractor, its line's verdict color and its
   * candidates. The frame from build() stays.
   */
  static renderPositions() {
    if (!HiringBoard.root) {
      return;
    }
    for (const position of Object.values(Hiring.POSITIONS)) {
      HiringBoard.renderPosition(position);
    }
    HiringBoard.renderGate();
  }

  /**
   * Redraw one position's box.
   *
   * :param position: The position's entry in Hiring.POSITIONS.
   */
  static renderPosition(position) {
    const el = HiringBoard.App.element;
    const box = HiringBoard.root.querySelector(`[data-box="${position.key}"]`);
    const contractor = Hiring.contractor(position.key);
    // A message about the last holder is stale once someone else holds the position.
    const holder = contractor ? contractor.networkUrl : "";
    if (box.dataset.holder !== undefined && box.dataset.holder !== holder) {
      box.querySelector(".org-note").textContent = "";
    }
    box.dataset.holder = holder;
    box.classList.toggle("vacant", contractor === null);
    box.dataset.tier = contractor ? contractor.tier : "";
    box.dataset.domain = contractor ? new URL(contractor.origin).host : "";
    const wire = box.querySelector(".org-wire");
    const verdict = contractor && position.signs ? HiringBoard.verdicts.get(contractor.origin) : undefined;
    wire.classList.toggle("sent-back", verdict === "send_back");
    wire.classList.toggle("passed", verdict === "pass");
    const current = box.querySelector(".org-current");
    current.replaceChildren();
    if (contractor === null) {
      current.append(el("p", `Vacant. Interview a candidate below, then hire it. Until then the assistant cannot call a ${position.title}.`, "org-vacant"));
    } else {
      current.append(...HiringBoard.contractorParts(position, contractor));
    }
    const candidates = Hiring.state.candidates.filter((item) => item.position === position.key || item.position === null);
    box.querySelector(".org-candidates > summary").textContent = `Candidates (${candidates.length})`;
    const list = box.querySelector(".org-candidate-list");
    list.replaceChildren();
    for (const candidate of candidates) {
      list.append(HiringBoard.candidateRow(position, candidate, contractor));
    }
  }

  /**
   * Build the lines about a position's current contractor: who it is, its tier and
   * sign-off, the tools it shares, its last interview, its budget and its buttons.
   *
   * :param position: The position's entry in Hiring.POSITIONS.
   * :param contractor: The current contractor.
   * :return: The elements, in order.
   */
  static contractorParts(position, contractor) {
    const el = HiringBoard.App.element;
    const App = HiringBoard.App;
    const key = `${position.key}::${contractor.networkUrl}`;
    // The live interview is shown only when it is the one the contractor was hired or
    // regraded on; a contractor hired from an older record says "recorded".
    const found = HiringBoard.results.get(key);
    const result = found && found.record.interviewedAt === contractor.interviewedAt ? found : null;
    const checking = HiringBoard.pending.has(key) && !result;
    const parts = [];
    const who = el("div", undefined, "org-who");
    // The host first: the browser vouches for it. The name is the network's own claim.
    who.append(el("strong", new URL(contractor.origin).host, "domain-badge"));
    if (contractor.name && contractor.name !== new URL(contractor.origin).host) {
      who.append(el("span", `calls itself “${contractor.name}”`, "self-name"));
    }
    who.append(checking ? el("span", "Checking…", "tier-badge pending") : HiringBoard.tierBadge(contractor.tier));
    parts.push(who);
    let sign = "";
    let signs = false;
    if (!position.signs) {
      sign = "No sign-off: it only suggests.";
    } else if (checking) {
      sign = "Checking this site's bridge before it can sign off…";
    } else if (contractor.tier === "qualified") {
      signs = true;
      sign = `Signs off (rules ${contractor.policyVersion}): this page fetches its verdict straight from its bridge, so no model can change it. A pass checks these rules, not that the claim is true.`;
    } else {
      sign = "No sign-off: its verdict cannot be checked by this page, so the dispatch stays locked.";
    }
    parts.push(el("p", sign, `org-sign ${signs ? "signs" : "no-sign"}`));
    const shared = result && result.report.sharedActions ? result.report.sharedActions.map((item) => item.name) : [position.action];
    parts.push(HiringBoard.toolList(shared, (name) => name));
    const when = HiringBoard.pending.has(key)
      ? `Interviewed ${HiringBoard.time(contractor.interviewedAt)}${result ? "" : " (recorded)"} · interviewing again now…`
      : `Interviewed ${HiringBoard.time(contractor.interviewedAt)}${result ? " (live, this visit)" : " (recorded)"}`;
    parts.push(el("p", when, "org-meta"));
    const host = new URL(contractor.origin).host;
    const budget = Hiring.budget(host);
    const meter = el("div", undefined, "org-budget");
    const pips = el("span", undefined, "budget-pips");
    pips.setAttribute("aria-hidden", "true");
    for (let index = 0; index < budget.limit; index += 1) {
      pips.append(el("i", undefined, index < budget.used ? "on" : ""));
    }
    const full = budget.used >= budget.limit;
    meter.append(el("span", "Budget", "budget-label"), pips,
      el("span", full ? `Budget reached (${budget.used}/${budget.limit})` : `${budget.used}/${budget.limit} calls this visit`, "budget-count"));
    meter.classList.toggle("full", full);
    parts.push(meter);
    const blocked = Hiring.state.blockedThisTurn.find((item) => item.host === host);
    if (blocked) {
      parts.push(el("p", blocked.reason, "org-blocked"));
    }
    // The sites this contractor's own network called: each gets its own consent card
    // and budget, and the page stops it the same way.
    const partners = [...Hiring.state.partners].filter(([, partnerOf]) => partnerOf === host).map(([other]) => {
      const used = Hiring.budget(other);
      const stopped = Hiring.state.blockedThisTurn.some((item) => item.host === other) ? ", blocked this message" : "";
      return `${other} ${used.used}/${used.limit}${stopped}`;
    });
    if (partners.length) {
      parts.push(el("p", `Its own partners, each with its own budget: ${partners.join(" · ")}`, "org-meta"));
    }
    if (HiringBoard.estimates.has(contractor.origin)) {
      parts.push(el("p", `The consent card estimates ~${HiringBoard.estimates.get(contractor.origin)} tokens a call; real use is higher.`, "org-meta"));
    }
    if (result) {
      parts.push(HiringBoard.reportDetails(result.report));
    }
    const actions = el("div", undefined, "org-actions");
    const again = App.button("Interview", `Interview ${Hiring.label(contractor)} again for ${position.title}`,
      () => HiringBoard.interview(position.key, contractor.networkUrl));
    again.classList.add("org-neutral");
    again.disabled = HiringBoard.pending.has(key);
    const fire = App.button("Fire", `Fire ${Hiring.label(contractor)} from ${position.title}`,
      () => HiringBoard.fireFromBoard(position.key));
    fire.classList.add("org-fire");
    actions.append(again, fire);
    if (position.key === "reviewer") {
      const onQuorum = contractor.networkUrl === HiringBoard.QUORUMBUS;
      const backUrl = (Hiring.state.swappedFrom && Hiring.state.swappedFrom.networkUrl) || Hiring.DEFAULT_HIRES.reviewer.networkUrl;
      const back = new URL(backUrl).host;
      const swap = App.button(onQuorum ? `Swap back to ${back}` : "Swap to QuorumBus",
        onQuorum ? `Swap the Reviewer back to ${back}` : "Swap the Reviewer to QuorumBus, which does not implement opc-release-review/1, to see the dispatch lock",
        HiringBoard.swapQuorumBus);
      swap.classList.add("org-swap", "org-neutral");
      if (!onQuorum) {
        swap.title = "QuorumBus does not implement opc-release-review/1";
      }
      actions.append(swap);
    }
    parts.push(actions);
    return parts;
  }

  /**
   * Build one candidate's row: who, its tier for this position and when it was
   * interviewed, and its Interview and Hire (or Swap) buttons. A button that cannot work
   * is disabled, with the reason beside it.
   *
   * :param position: The position's entry in Hiring.POSITIONS.
   * :param candidate: The candidate, from Hiring.state.candidates.
   * :param contractor: The position's current contractor, or null.
   * :return: The row.
   */
  static candidateRow(position, candidate, contractor) {
    const el = HiringBoard.App.element;
    const App = HiringBoard.App;
    const key = `${position.key}::${candidate.networkUrl}`;
    const result = HiringBoard.results.get(key);
    const found = HiringBoard.hireRecord(position.key, candidate.networkUrl);
    const row = el("li", undefined, "org-candidate");
    const who = el("div", undefined, "org-who");
    const name = found && found.record.name ? found.record.name : candidate.name;
    who.append(el("strong", new URL(candidate.origin).host, "domain-badge"));
    if (name && name !== new URL(candidate.origin).host) {
      who.append(el("span", `calls itself “${name}”`, "self-name"));
    }
    const pending = HiringBoard.pending.has(key);
    if (pending) {
      who.append(el("span", "Interviewing…", "tier-badge pending"));
    } else if (found) {
      who.append(HiringBoard.tierBadge(found.record.tier));
    } else {
      who.append(el("span", "Not interviewed", "tier-badge none"));
    }
    row.append(who);
    const source = {default: "Listed", pasted: "Pasted", recruiter: "Found by the Recruiter", restored: "Hired before you reloaded"}[candidate.source] || candidate.source;
    const when = found ? ` · interviewed ${HiringBoard.time(found.record.interviewedAt)}${found.live ? "" : " (recorded)"}` : "";
    row.append(el("p", `${source}${when}`, "org-meta"));
    if (result) {
      row.append(HiringBoard.reportDetails(result.report));
    }
    const isCurrent = contractor !== null && contractor.networkUrl === candidate.networkUrl;
    const actions = el("div", undefined, "org-actions");
    const interview = App.button("Interview", `Interview ${Hiring.label(candidate)} for ${position.title}`,
      () => HiringBoard.interview(position.key, candidate.networkUrl));
    interview.classList.add("org-neutral");
    interview.disabled = pending;
    actions.append(interview);
    if (isCurrent) {
      actions.append(el("span", `Holds the position`, "org-why"));
    } else {
      const label = contractor === null ? "Hire" : "Swap";
      const hire = App.button(label, `${label} ${Hiring.label(candidate)} as ${position.title}`,
        () => HiringBoard.hireFromBoard(position.key, candidate.networkUrl));
      hire.classList.add("org-hire");
      const problem = HiringBoard.hireProblem(position.key, candidate.networkUrl);
      if (problem) {
        hire.disabled = true;
        const why = el("span", problem, "org-why");
        why.id = `org-why-${position.key}-${Hiring.state.candidates.indexOf(candidate)}`;
        hire.setAttribute("aria-describedby", why.id);
        actions.append(hire, why);
      } else {
        actions.append(hire);
        if (position.signs && found.record.tier === "advisory") {
          actions.append(el("span", "Advisory: no sign-off", "org-why"));
        }
      }
    }
    row.append(actions);
    return row;
  }

  /**
   * Build the collapsible interview report: the summary, each check with its time, what
   * the official checker would say and the diagnostics.
   *
   * :param report: The probe's report.
   * :return: The details element.
   */
  static reportDetails(report) {
    const el = HiringBoard.App.element;
    const details = el("details", undefined, "org-report");
    details.append(el("summary", `Interview checks · ${report.checks.length} in ${(report.totalMs / 1000).toFixed(1)} s`));
    details.append(el("p", report.summary));
    const list = el("ol", undefined, "org-checks");
    for (const check of report.checks) {
      const item = el("li", undefined, check.ok ? "ok" : "fail");
      item.append(el("span", `${check.ok ? "✓" : "✗"} ${check.id}`, "check-id"), el("span", `${check.ms} ms`, "check-ms"), el("span", check.detail, "check-detail"));
      list.append(item);
    }
    details.append(list);
    if (report.officialCheckerWouldSay) {
      details.append(el("p", `Official checker would say: ${report.officialCheckerWouldSay.note}`, report.officialCheckerWouldSay.differs ? "org-checker differs" : "org-checker"));
    }
    if (report.diagnostics.length) {
      details.append(el("p", `Diagnostics: ${report.diagnostics.join(", ")}`, "org-meta"));
    }
    return details;
  }

  /**
   * Build a tier badge.
   *
   * :param tier: "qualified", "advisory" or "unreachable".
   * :return: The badge.
   */
  static tierBadge(tier) {
    return HiringBoard.App.element("span", HiringBoard.TIER_LABELS[tier] || tier, `tier-badge ${tier}`);
  }

  /**
   * Show the dispatch gate on the Reviewer's box: open, or locked with its reason.
   */
  static renderGate() {
    const line = HiringBoard.root && HiringBoard.root.querySelector(".org-gate");
    const page = HiringBoard.App && HiringBoard.App.page;
    if (!line || !page) {
      return;
    }
    const gate = page.dispatchGate();
    line.textContent = gate.ok
      ? `Dispatch gate: open${page.tasks.size ? ", every card passed" : ""}.`
      : `Dispatch gate: locked. ${gate.reason}`;
    line.classList.toggle("locked", !gate.ok);
  }

  /**
   * Write a date-time the way the board shows it.
   *
   * :param iso: An ISO date-time string, or null.
   * :return: Such as "Dec 14, 10:26", or "never".
   */
  static time(iso) {
    if (!iso) {
      return "never";
    }
    return new Intl.DateTimeFormat("en-US", {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"}).format(new Date(iso));
  }
}
