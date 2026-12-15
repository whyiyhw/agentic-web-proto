// contractor-probe.js: interview another site's agent network before hiring it into a
// position. Load it as a module on the page that does the hiring:
//   import { ContractorProbe, POSITIONS } from "./contractor-probe.js";
//   const report = await ContractorProbe.probe("https://partner.example/partner_net", { position: "reviewer" });
//
// It works in two layers. The static layer reads the partner's public files the way the
// runtime does before it runs a partner network: agent-manifest.json, the network file
// and links.json. Only this layer can make a candidate "unreachable". The live layer
// loads the partner's action bridge in a hidden frame, exactly as the runtime does, and
// asks it which actions it really shares with this page's origin. It then applies the
// runtime's rule for which of the partner's agents get those actions, and checks the
// position's contract, with a fixed work sample where the contract has one.
//
// The probe never runs the partner's agents and never calls a model. It only reads public
// files, asks the bridge for its catalog and runs the contract's read-only work samples.
//
// The static checks follow the official agentify-website skill's
// scripts/check_partner.mjs (Copyright Cognizant Technology Solutions, Apache License
// 2.0); the CORS and URL-form rules are adapted from its PartnerCheck class. The two
// describe one kind of network differently: in a legacy network, one without toolbox
// agents, the runtime gives every agent every shared action (runtime/runner.js,
// namesWebsiteToolbox), while check_partner.mjs, which reads the network file alone,
// lists those agents with "nothing beyond the partner's own agents". The probe grades by
// the runtime and notes "legacy network (checker differs)" for such a network.

import { ActionBridgeClient, sameOriginAsset } from "./runtime/action-transport.js";
import { ActionRegistry, validateData } from "./runtime/actions.js";
import { parseHocon } from "./runtime/hocon.js";
import { AgentNetwork, validateNetwork } from "./runtime/kernel.js";
import { resolveUrl } from "./runtime/remote.js";
import { randomUuid } from "./runtime/web-crypto.js";

/**
 * The public contract of the Reviewer position, opc-release-review/1, and the checks of
 * its work samples. A reviewer's bridge shares a read action review_release_card that
 * takes {card} and answers {contract, verdict, findings, card_sha256, policy_version}.
 */
export class ReleaseReviewContract {
  /**
   * The contract name every answer must carry.
   */
  static CONTRACT = "opc-release-review/1";

  /**
   * A card every reviewer that follows the published rules passes: three parts in order,
   * and a plain claim that needs no source. The Review Desk's README lists the same two
   * cards.
   */
  static GOLDEN_PASS = "Dark mode ships | Claim: one switch in settings | Source: none";

  /**
   * A card with a measured claim and no source, which rule R3 sends back: a number or a
   * comparison needs a link to where it was measured.
   */
  static GOLDEN_SEND_BACK = "Dark mode ships | Claim: pages load 2x faster | Source: none";

  /**
   * Bring a card to the exact text a reviewer hashes, as the Review Desk's
   * ReleasePolicy.normalize does.
   *
   * :param card: The card as written.
   * :return: The card in Unicode NFC, trimmed, with runs of whitespace made one space.
   */
  static normalize(card) {
    return String(card ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
  }

  /**
   * Hash a text with SHA-256.
   *
   * :param text: The text to hash.
   * :return: A promise of the digest as 64 lowercase hex characters.
   */
  static async sha256(text) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Check one review answer against the card that was sent and the verdict a reviewer
   * that follows the published rules must give.
   *
   * :param result: The value the bridge returned.
   * :param card: The card that was sent.
   * :param verdict: The expected verdict, "pass" or "send_back".
   * :param rule: For "send_back", a rule id that must be among the findings, such as "R3".
   * :return: A promise of "" when the answer holds, otherwise what is wrong with it.
   */
  static async checkAnswer(result, card, verdict, rule = "") {
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      return "the answer is not an object";
    }
    if (result.contract !== ReleaseReviewContract.CONTRACT) {
      return `contract is ${JSON.stringify(result.contract)}, not "${ReleaseReviewContract.CONTRACT}"`;
    }
    const expected = await ReleaseReviewContract.sha256(ReleaseReviewContract.normalize(card));
    if (typeof result.card_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(result.card_sha256)) {
      return "card_sha256 is not 64 lowercase hex characters";
    }
    if (result.card_sha256 !== expected) {
      return "card_sha256 is not the SHA-256 of the normalized card that was sent";
    }
    if (result.verdict !== verdict) {
      return `verdict is ${JSON.stringify(result.verdict)}, expected "${verdict}"`;
    }
    const findings = Array.isArray(result.findings) ? result.findings : null;
    if (findings === null) {
      return "findings is not a list";
    }
    if (rule && !findings.some((finding) => finding && finding.id === rule)) {
      return `findings do not name rule ${rule}`;
    }
    if (typeof result.policy_version !== "string" || !result.policy_version) {
      return "policy_version is missing";
    }
    return "";
  }

  /**
   * Check a recruiter's search answer: a non-empty list of results, each naming a
   * network URL another site can call.
   *
   * :param result: The value the bridge returned.
   * :return: "" when the answer holds, otherwise what is wrong with it.
   */
  static checkSearch(result) {
    if (result === null || typeof result !== "object" || result.ok === false) {
      return `the search did not succeed${result && result.reason ? `: ${result.reason}` : ""}`;
    }
    const results = Array.isArray(result.results) ? result.results : null;
    if (results === null || !results.length) {
      return "the search returned no results";
    }
    if (!results.every((hit) => hit && typeof hit.networkUrl === "string" && hit.networkUrl)) {
      return "a search result has no networkUrl";
    }
    return "";
  }
}

/**
 * The positions a contractor can be hired into, by key. A page may add its own entry
 * with the same shape:
 *   title:           The position's name on the page.
 *   contract:        The contract's name and version.
 *   action:          The bridge action the contract needs. It must be a read that runs
 *                    in a frame (availability "bridge"), so a page can call it directly.
 *   samplesRequired: True when the candidate is qualified only after its work samples pass.
 *   samples:         Fixed work samples: {name, args, check(result)}, where check returns
 *                    a promise of "" or what is wrong. They must be reads with no model call.
 */
export const POSITIONS = {
  reviewer: {
    title: "Reviewer",
    contract: ReleaseReviewContract.CONTRACT,
    action: "review_release_card",
    samplesRequired: true,
    samples: [
      {
        name: "pass-card",
        args: { card: ReleaseReviewContract.GOLDEN_PASS },
        check: (result) => ReleaseReviewContract.checkAnswer(result, ReleaseReviewContract.GOLDEN_PASS, "pass"),
      },
      {
        name: "send-back-card",
        args: { card: ReleaseReviewContract.GOLDEN_SEND_BACK },
        check: (result) => ReleaseReviewContract.checkAnswer(result, ReleaseReviewContract.GOLDEN_SEND_BACK, "send_back", "R3"),
      },
    ],
  },
  recruiter: {
    title: "Recruiter",
    contract: "agentic-web-search/0",
    action: "search_agentic_web",
    samplesRequired: false,
    samples: [
      {
        name: "search",
        args: { query: "review" },
        check: async (result) => ReleaseReviewContract.checkSearch(result),
      },
    ],
  },
};

/**
 * Interviews a candidate network for a position and grades it "qualified", "advisory"
 * or "unreachable".
 */
export class ContractorProbe {
  /**
   * How long each layer may take, in milliseconds: the static files; the bridge's page
   * check, handshake and catalog; and the work samples. The runtime's own handshake gives
   * up after 10 seconds, so the probe answers first.
   */
  static TIMEOUT_MS = 8000;

  /**
   * Hosts on the visitor's own machine, where a partner may use http, and which only a
   * page running on this machine may interview (allowLoopback).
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
   * The most bytes the probe reads of one public file. A network file of megabytes would
   * keep the page's main thread busy parsing and validating it for seconds, past any
   * time limit, since that work is synchronous. Real network files are tens of KB.
   */
  static MAX_FILE_BYTES = 512 * 1024;

  /**
   * The most tools entries (agents, toolboxes, links) a network file may have. The
   * runtime's validation and the wiring grow with entries times references, so a dense
   * network of a few hundred agents takes seconds; 100 takes a few milliseconds.
   */
  static MAX_TOOLS = 100;

  /**
   * The reasons an advisory grade names. "legacy network (checker differs)" is a note
   * that does not change the grade: in a network without toolbox agents, the official
   * check_partner.mjs lists the agents' tools differently from what the runtime gives
   * them.
   */
  static DIAGNOSTICS = {
    unavailable: "bridge unavailable",
    timedOut: "timed out",
    mismatch: "contract mismatch",
    mcpOnly: "mcp only",
    differs: "legacy network (checker differs)",
  };

  /**
   * What check_partner.mjs prints for an agent that reaches nothing outside its network.
   */
  static NOTHING_BEYOND = "nothing beyond the partner's own agents";

  /**
   * Interview one candidate: the static layer, then, when that passes, the live layer.
   *
   * :param networkUrl: The candidate's network URL: the folder that holds its
   *   agent-manifest.json, then the network name, such as https://partner.example/partner_net.
   * :param options: {position, callerOrigin, timeoutMs, workSamples, fetchImpl, enforceCors,
   *   bridgeClient, allowLoopback}. position is a key of POSITIONS. callerOrigin is the
   *   origin the partner sees; in a browser the bridge always sees the page's own origin.
   *   workSamples false skips the work samples. allowLoopback lets a candidate on this
   *   machine (localhost, 127.0.0.1, [::1]) be interviewed; by default only a page that is
   *   itself on this machine, or Node, may. fetchImpl, enforceCors and bridgeClient are
   *   for Node and tests: enforceCors makes the probe read Access-Control-Allow-Origin
   *   itself, since Node's fetch does not enforce CORS, and bridgeClient stands in for
   *   ActionBridgeClient.
   * :return: A promise of the report: {url, origin, callerOrigin, network, tier, position,
   *   checks, sharedActions, wiring, agentWired, officialCheckerWouldSay, links,
   *   diagnostics, summary, totalMs}. checks are {id, ok, ms, detail}. diagnostics name
   *   why a candidate is advisory ("bridge unavailable", "timed out", "contract mismatch",
   *   "mcp only"), plus "legacy network (checker differs)", a note that never changes
   *   the tier.
   * :raises RangeError: When the position is not a key of POSITIONS.
   */
  static async probe(networkUrl, {
    position,
    callerOrigin = globalThis.location?.origin,
    timeoutMs = ContractorProbe.TIMEOUT_MS,
    workSamples = true,
    fetchImpl = globalThis.fetch,
    enforceCors = typeof document === "undefined",
    bridgeClient = ActionBridgeClient,
    allowLoopback = undefined,
  } = {}) {
    if (!Object.hasOwn(POSITIONS, position)) {
      throw new RangeError(`Unknown position ${JSON.stringify(position)}. Use one of: ${Object.keys(POSITIONS).join(", ")}.`);
    }
    const started = performance.now();
    const found = await ContractorProbe.inspect(networkUrl, { callerOrigin, timeoutMs, fetchImpl, enforceCors, allowLoopback });
    const report = found.report;
    report.position = position;
    if (report.tier !== "unreachable") {
      await ContractorProbe.interview(found, POSITIONS[position], { timeoutMs, workSamples, fetchImpl, bridgeClient });
    }
    report.totalMs = Math.round(performance.now() - started);
    return report;
  }

  /**
   * Run the static layer: read and check the manifest, the network file and links.json,
   * and work out which agents would get which actions, from the manifest alone.
   *
   * :param networkUrl: The candidate's network URL.
   * :param options: {callerOrigin, timeoutMs, fetchImpl, enforceCors, allowLoopback}, as
   *   for probe().
   * :return: A promise of {report, manifest, network, folder}. report.tier is
   *   "unreachable" when a check failed, otherwise null until the live layer grades it.
   *   report.wiring is then the most the network could give: it treats every action in
   *   the manifest's actions.agentTools as shared.
   */
  static async inspect(networkUrl, {
    callerOrigin = globalThis.location?.origin,
    timeoutMs = ContractorProbe.TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    enforceCors = typeof document === "undefined",
    allowLoopback = undefined,
  } = {}) {
    const started = performance.now();
    if (allowLoopback === undefined) {
      let callerHost = "";
      try {
        callerHost = new URL(callerOrigin).hostname;
      } catch (error) {
        callerHost = "";
      }
      allowLoopback = typeof document === "undefined" || ContractorProbe.isLoopbackHost(callerHost);
    }
    const report = {
      url: String(networkUrl),
      origin: null,
      callerOrigin: callerOrigin || null,
      network: null,
      tier: null,
      position: null,
      checks: [],
      sharedActions: null,
      wiring: null,
      agentWired: "none",
      officialCheckerWouldSay: null,
      links: {},
      diagnostics: [],
      summary: "",
      totalMs: 0,
    };
    const found = { report, manifest: null, network: null, folder: null };
    const unreachable = (summary) => {
      report.tier = "unreachable";
      report.summary = summary;
      report.totalMs = Math.round(performance.now() - started);
      return found;
    };
    // URL form, as check_partner.mjs (checkUrl) and the runtime read it.
    let t0 = performance.now();
    let url = null;
    try {
      url = new URL(String(networkUrl));
    } catch (error) {
      url = null;
    }
    let problem = "";
    if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
      problem = "not a full http or https URL";
    } else if (url.pathname.endsWith("/") || url.search || url.hash) {
      problem = "must end in the network name, with no \"/\" at the end, no query and no \"#\"";
    } else if (url.protocol === "http:" && !ContractorProbe.isLoopbackHost(url.hostname)) {
      problem = "uses http; use https for every host but localhost, 127.0.0.1 and [::1]";
    } else if (!allowLoopback && ContractorProbe.isLoopbackHost(url.hostname)) {
      problem = "is on the visitor's own machine; only a page that runs on that machine may interview it";
    }
    ContractorProbe.record(report.checks, "url", !problem, t0, problem || "network URL is well formed");
    if (problem) {
      return unreachable(`${networkUrl} ${problem}.`);
    }
    const segments = url.pathname.split("/");
    report.origin = url.origin;
    report.network = segments[segments.length - 1];
    found.folder = new URL("./", url).href.replace(/\/$/, "");
    const limit = ContractorProbe.deadline(timeoutMs);
    const context = { callerOrigin, enforceCors, fetchImpl, signal: limit.signal };
    try {
      // Manifest: the folder before the network name holds it (runtime/remote.js, fetchManifest).
      t0 = performance.now();
      const manifestFile = await ContractorProbe.read(`${found.folder}/agent-manifest.json`, context);
      const manifest = manifestFile.ok ? ContractorProbe.parseObject(manifestFile.text) : null;
      let detail = manifestFile.ok ? (manifest ? `read ${manifestFile.url}` : `${manifestFile.url} is not a JSON object`) : manifestFile.problem;
      ContractorProbe.record(report.checks, "manifest", manifest !== null, t0, detail);
      if (manifest === null) {
        if (manifestFile.timedOut) {
          report.diagnostics.push(ContractorProbe.DIAGNOSTICS.timedOut);
        }
        return unreachable(`The manifest: ${detail}.`);
      }
      found.manifest = manifest;
      // The network name: a caller runs only the exact network the URL names.
      t0 = performance.now();
      const networks = Array.isArray(manifest.networks) ? manifest.networks : [];
      const entry = networks.find((item) => item && typeof item === "object" && item.name === report.network) || null;
      const names = networks.map((item) => (item && typeof item.name === "string" ? item.name : "")).filter(Boolean);
      detail = entry ? `manifest lists "${report.network}"` : `manifest lists no network named "${report.network}"; it lists: ${names.join(", ") || "none"}`;
      ContractorProbe.record(report.checks, "network-name", entry !== null, t0, detail);
      if (entry === null) {
        return unreachable(`The ${detail}.`);
      }
      // The network file, parsed and validated as the runtime does before it runs a partner
      // (runtime/engine.js, _compile).
      t0 = performance.now();
      if (typeof entry.hocon !== "string" || !entry.hocon) {
        ContractorProbe.record(report.checks, "network-file", false, t0, `the manifest's entry for "${report.network}" names no network file in "hocon"`);
        return unreachable("The manifest names no network file.");
      }
      const networkFile = await ContractorProbe.read(new URL(resolveUrl(found.folder, entry.hocon)).href, context);
      let config = null;
      detail = networkFile.problem;
      if (networkFile.ok) {
        try {
          config = parseHocon(networkFile.text);
          detail = `read ${networkFile.url}`;
        } catch (error) {
          detail = `${networkFile.url} does not parse: ${error.message}`;
        }
      }
      const entries = config !== null && Array.isArray(config.tools) ? config.tools.length : 0;
      if (entries > ContractorProbe.MAX_TOOLS) {
        detail = `${networkFile.url} has ${entries} tools entries; the probe reads networks of at most ${ContractorProbe.MAX_TOOLS}`;
        config = null;
      }
      ContractorProbe.record(report.checks, "network-file", config !== null, t0, detail);
      if (config === null) {
        if (networkFile.timedOut) {
          report.diagnostics.push(ContractorProbe.DIAGNOSTICS.timedOut);
        }
        return unreachable(`The network file: ${detail}.`);
      }
      // links.json is optional: the runtime ignores one it cannot read, so it never
      // downgrades. Its bound links join the network's own before validation.
      t0 = performance.now();
      const linksFile = await ContractorProbe.read(resolveUrl(found.folder, "/links.json"), context);
      const linksDoc = linksFile.ok ? ContractorProbe.parseObject(linksFile.text) : null;
      const links = linksDoc && linksDoc.networks && typeof linksDoc.networks[report.network] === "object" ? linksDoc.networks[report.network] || {} : {};
      report.links = { ...links };
      detail = linksDoc ? `${Object.keys(links).length} link(s) for this network` : `none read (${linksFile.ok ? "not a JSON object" : linksFile.problem}); optional, so no downgrade`;
      ContractorProbe.record(report.checks, "links", true, t0, detail);
      config.links = { ...(config.links || {}), ...links };
      t0 = performance.now();
      let network = null;
      let validation = null;
      try {
        network = new AgentNetwork(config, entry.name);
        validation = validateNetwork(network);
      } catch (error) {
        validation = { errors: [error.message], mcps: [] };
      }
      const valid = network !== null && !validation.errors.length;
      detail = valid ? "the runtime's validation passes" : `the runtime refuses to run it: ${validation.errors.join("; ")}`;
      ContractorProbe.record(report.checks, "network-valid", valid, t0, detail);
      if (!valid) {
        return unreachable(`The network file fails the runtime's validation: ${validation.errors.join("; ")}`);
      }
      found.network = network;
      found.mcps = validation.mcps || [];
      // Until the bridge answers, assume it shares everything the manifest lets agents use.
      const agentTools = ContractorProbe.agentTools(manifest);
      report.wiring = ContractorProbe.wiring(network, manifest, agentTools.map((name) => ({ name, effect: "read", availability: "bridge" })));
      report.agentWired = report.wiring.agentWired;
      report.officialCheckerWouldSay = ContractorProbe.checkerView(network, report.wiring, manifest, { confirmed: false });
      report.totalMs = Math.round(performance.now() - started);
      return found;
    } finally {
      limit.clear();
    }
  }

  /**
   * Run the live layer on a candidate that passed the static layer, and grade it.
   *
   * :param found: What inspect() returned.
   * :param position: The position's entry from POSITIONS.
   * :param options: {timeoutMs, workSamples, fetchImpl, bridgeClient}, as for probe().
   */
  static async interview(found, position, { timeoutMs, workSamples, fetchImpl, bridgeClient }) {
    const { report, manifest, network, folder } = found;
    const diagnostics = report.diagnostics;
    const advisory = (summary) => {
      report.tier = "advisory";
      report.summary = summary;
    };
    // Where the bridge is, as the runtime finds it (action-transport.js, registerRemoteActions).
    // The page check, the handshake and the catalog share one layer's time.
    let t0 = performance.now();
    const deadline = t0 + timeoutMs;
    let bridgeUrl = "";
    let problem = "";
    const actions = manifest.actions;
    if (actions === null || typeof actions !== "object") {
      problem = "the manifest declares no actions, so the runtime loads no bridge";
    } else if (actions.version !== 1) {
      problem = `actions.version is ${JSON.stringify(actions.version)}; the runtime needs 1`;
    } else if (!actions.bridge) {
      problem = "the manifest has actions but no actions.bridge";
    } else {
      try {
        bridgeUrl = sameOriginAsset(folder, String(actions.bridge));
      } catch (error) {
        problem = `actions.bridge "${actions.bridge}" is not on the partner's own origin`;
      }
    }
    if (!problem) {
      problem = await ContractorProbe.bridgePageProblem(bridgeUrl, fetchImpl, timeoutMs);
    }
    if (problem) {
      ContractorProbe.record(report.checks, "bridge", false, t0, problem);
      ContractorProbe.noShared(found);
      if (found.mcps.length && !bridgeUrl) {
        diagnostics.push(ContractorProbe.DIAGNOSTICS.mcpOnly);
        advisory(`Only MCP tools (${found.mcps.join(", ")}) and no bridge actions: ${problem}.`);
      } else {
        diagnostics.push(ContractorProbe.DIAGNOSTICS.unavailable);
        advisory(`Bridge unavailable: ${problem}.`);
      }
      return;
    }
    // Handshake and catalog, in one hidden frame.
    const client = new bridgeClient(bridgeUrl, manifest.brand || report.network);
    try {
      let catalog = null;
      try {
        const connecting = client.connect(false);
        connecting.catch(() => {});
        await ContractorProbe.within(connecting, Math.max(0, deadline - performance.now()), "the bridge's handshake");
        ContractorProbe.record(report.checks, "bridge", true, t0, `connected to ${bridgeUrl}`);
        t0 = performance.now();
        catalog = await ContractorProbe.within(client.request("catalog"), Math.max(0, deadline - performance.now()), "the bridge's catalog");
      } catch (error) {
        const timedOut = error && error.timedOut === true;
        ContractorProbe.record(report.checks, report.checks.some((check) => check.id === "bridge") ? "catalog" : "bridge", false, t0, error.message);
        ContractorProbe.noShared(found);
        diagnostics.push(timedOut ? ContractorProbe.DIAGNOSTICS.timedOut : ContractorProbe.DIAGNOSTICS.unavailable);
        advisory(timedOut ? `The bridge did not answer within ${timeoutMs} ms (it may block framing, need a login or load slowly).` : `Bridge unavailable: ${error.message}`);
        return;
      }
      if (!Array.isArray(catalog) || catalog.length > 100) {
        ContractorProbe.record(report.checks, "catalog", false, t0, "the bridge's catalog is not a list of at most 100 actions");
        ContractorProbe.noShared(found);
        diagnostics.push(ContractorProbe.DIAGNOSTICS.unavailable);
        advisory("The bridge answered with an invalid catalog.");
        return;
      }
      // The runtime registers the whole catalog or none of it (action-transport.js,
      // discoverRemoteActions): one entry its registry refuses, such as one without a
      // description or with a schema it does not support, leaves the callers nothing.
      const registry = new ActionRegistry();
      let refused = "";
      for (const definition of catalog) {
        try {
          registry.register({ base: folder, network: report.network }, definition, () => null);
        } catch (error) {
          const name = definition && typeof definition.name === "string" ? definition.name : "an action";
          refused = `${name}: ${error.message}`;
          break;
        }
      }
      if (refused) {
        ContractorProbe.record(report.checks, "catalog", false, t0, `the runtime refuses this catalog, so it registers none of its actions (${refused})`);
        ContractorProbe.noShared(found);
        diagnostics.push(ContractorProbe.DIAGNOSTICS.unavailable);
        advisory(`Bridge unavailable: the runtime refuses its catalog (${refused}).`);
        return;
      }
      report.sharedActions = catalog.filter((item) => item && typeof item.name === "string").map((item) => ({
        name: item.name, effect: item.effect, availability: item.availability,
      }));
      ContractorProbe.record(report.checks, "catalog", true, t0, report.sharedActions.length ? `shares ${report.sharedActions.map((item) => item.name).join(", ")}` : "shares no action with this origin");
      // Which agents get which shared actions: the runtime's rule, not the checker's.
      t0 = performance.now();
      report.wiring = ContractorProbe.wiring(network, manifest, report.sharedActions);
      report.agentWired = report.wiring.agentWired;
      report.officialCheckerWouldSay = ContractorProbe.checkerView(network, report.wiring, manifest, { confirmed: true });
      if (report.officialCheckerWouldSay.differs) {
        diagnostics.push(ContractorProbe.DIAGNOSTICS.differs);
      }
      const given = Object.values(report.wiring.agents).some((names) => names.length);
      ContractorProbe.record(report.checks, "wiring", given, t0, ContractorProbe.describeWiring(report.wiring));
      if (!given && found.mcps.length) {
        diagnostics.push(ContractorProbe.DIAGNOSTICS.mcpOnly);
        advisory(`Only MCP tools (${found.mcps.join(", ")}); the bridge gives this origin's callers no action.`);
        return;
      }
      // The position's contract.
      t0 = performance.now();
      problem = ContractorProbe.contractProblem(report, position);
      ContractorProbe.record(report.checks, "contract", !problem, t0, problem || `${position.action} is shared, a read the bridge runs in a frame, and given to ${ContractorProbe.holders(report.wiring, position.action).join(", ")}`);
      if (problem) {
        diagnostics.push(ContractorProbe.DIAGNOSTICS.mismatch);
        advisory(`Contract mismatch for ${position.title} (${position.contract}): ${problem}.`);
        return;
      }
      problem = await ContractorProbe.runSamples(client, report, position, { timeoutMs, workSamples, catalog });
      if (problem) {
        diagnostics.push(problem.timedOut ? ContractorProbe.DIAGNOSTICS.timedOut : ContractorProbe.DIAGNOSTICS.mismatch);
        advisory(`${position.title} work sample: ${problem.message}.`);
        return;
      }
      report.tier = "qualified";
      report.summary = `Qualified ${position.title}: ${position.action} is shared with this origin and given to ${ContractorProbe.holders(report.wiring, position.action).join(", ")}.`;
    } finally {
      client.dispose();
    }
  }

  /**
   * Check, before loading it in a frame, that the bridge page is there. A page that is
   * missing or a host that does not answer is "bridge unavailable" at once, rather than
   * after the handshake times out.
   *
   * A browser shows a cross-origin page's status only when it sends a CORS header, which
   * bridge pages usually do not. So a failed CORS read is followed by an opaque read,
   * which fails only when the host cannot be reached at all.
   *
   * :param bridgeUrl: The bridge page's URL.
   * :param fetchImpl: The fetch function.
   * :param timeoutMs: How long the reads may take.
   * :return: A promise of "" when the page may be there, otherwise the problem.
   */
  static async bridgePageProblem(bridgeUrl, fetchImpl, timeoutMs) {
    const limit = ContractorProbe.deadline(timeoutMs);
    const signal = limit.signal;
    try {
      return await ContractorProbe.bridgePageRead(bridgeUrl, fetchImpl, signal);
    } finally {
      limit.clear();
    }
  }

  /**
   * Read the bridge page for bridgePageProblem(), within its time.
   *
   * :param bridgeUrl: The bridge page's URL.
   * :param fetchImpl: The fetch function.
   * :param signal: The signal that ends the reads.
   * :return: A promise of "" when the page may be there, otherwise the problem.
   */
  static async bridgePageRead(bridgeUrl, fetchImpl, signal) {
    try {
      const response = await fetchImpl(bridgeUrl, { cache: "no-store", signal });
      if (response.status !== 200) {
        return `the bridge page ${bridgeUrl} answered ${response.status}, not 200`;
      }
      if (response.headers && typeof response.headers.get === "function" && response.headers.get("x-frame-options")) {
        return `the bridge page ${bridgeUrl} sends X-Frame-Options "${response.headers.get("x-frame-options")}", so it cannot load in a frame`;
      }
      return "";
    } catch (error) {
      if (signal.aborted) {
        // A slow host is left to the handshake, which has its own time limit.
        return "";
      }
    }
    try {
      await fetchImpl(bridgeUrl, { cache: "no-store", mode: "no-cors", signal });
      return "";
    } catch (error) {
      return signal.aborted ? "" : `the bridge page ${bridgeUrl} cannot be reached`;
    }
  }

  /**
   * Say why the shared actions do not meet a position's contract.
   *
   * :param report: The report, with sharedActions and wiring set.
   * :param position: The position's entry from POSITIONS.
   * :return: "" when they meet it, otherwise the reason.
   */
  static contractProblem(report, position) {
    const entry = report.sharedActions.find((item) => item.name === position.action);
    if (!entry) {
      const shared = report.sharedActions.map((item) => item.name);
      return `the bridge does not share ${position.action} with this origin${shared.length ? ` (it shares ${shared.join(", ")})` : " (it shares nothing)"}`;
    }
    if (entry.effect !== "read" || entry.availability !== "bridge") {
      return `${position.action} is ${entry.effect} with availability ${entry.availability}; the contract needs a read the bridge runs in a frame`;
    }
    if (!report.wiring.given.includes(position.action)) {
      return `${position.action} is shared but not in the manifest's actions.agentTools, so no agent gets it`;
    }
    if (!ContractorProbe.holders(report.wiring, position.action).length) {
      return `${position.action} is shared but no agent lists its toolbox entry website_${position.action}`;
    }
    return "";
  }

  /**
   * Run a position's work samples on the bridge, one at a time, within one layer's time.
   *
   * :param client: The connected bridge client.
   * :param report: The report; each sample adds a check.
   * :param position: The position's entry from POSITIONS.
   * :param options: {timeoutMs, workSamples, catalog}. catalog is the bridge's catalog;
   *   each sample's arguments are first checked against the action's input schema, as
   *   the bridge checks them.
   * :return: A promise of null when the samples pass or are not needed, otherwise
   *   {message, timedOut}.
   */
  static async runSamples(client, report, position, { timeoutMs, workSamples, catalog }) {
    const samples = position.samples || [];
    if (!samples.length || !workSamples) {
      if (position.samplesRequired) {
        return { message: "the contract needs its work samples, and they were not run", timedOut: false };
      }
      return null;
    }
    const catalogEntry = catalog.find((item) => item && item.name === position.action);
    const deadline = performance.now() + timeoutMs;
    for (const sample of samples) {
      const t0 = performance.now();
      const id = `sample:${sample.name}`;
      try {
        if (catalogEntry && catalogEntry.inputSchema) {
          validateData(catalogEntry.inputSchema, sample.args);
        }
        const result = await ContractorProbe.within(client.request("execute", {
          name: position.action,
          args: sample.args,
          requestId: randomUuid(),
          slyData: {},
        }), Math.max(0, deadline - performance.now()), `work sample ${sample.name}`);
        const problem = await sample.check(result);
        let shown = "answer holds";
        if (result && typeof result === "object" && "verdict" in result) {
          shown = `verdict ${String(result.verdict).slice(0, 20)}, card_sha256 ${String(result.card_sha256).slice(0, 12)}…, policy ${String(result.policy_version).slice(0, 64)}`;
        } else if (result && Array.isArray(result.results)) {
          shown = `${result.results.length} result(s), first ${result.results[0] ? result.results[0].networkUrl : "none"}`;
        }
        ContractorProbe.record(report.checks, id, !problem, t0, problem || shown);
        if (problem) {
          return { message: `${sample.name}: ${problem}`, timedOut: false };
        }
      } catch (error) {
        ContractorProbe.record(report.checks, id, false, t0, error.message);
        return { message: `${sample.name}: ${error.message}`, timedOut: error.timedOut === true };
      }
    }
    return null;
  }

  /**
   * Work out which of a partner's agents get which shared actions, by the runtime's rule
   * (runtime/runner.js, websiteToolRefusal, buildToolTable and namesWebsiteToolbox).
   *
   * A partner's agents may use an action only when its bridge shares it with the caller
   * (availability "bridge") and the partner's manifest lists it in actions.agentTools.
   * In a network with toolbox agents (tools entries with toolbox "website_<name>"), an
   * agent gets only the actions whose toolbox entries it lists. In a network with none,
   * as built before toolbox agents existed, every agent gets every such action.
   *
   * :param network: The partner's runtime AgentNetwork.
   * :param manifest: The partner's manifest.
   * :param shared: The actions the bridge shares, each {name, effect, availability}.
   * :return: {mode: "toolbox"|"legacy-all", given, agents, agentWired}. given lists the
   *   shared actions the partner's agents may use; agents maps each agent with
   *   instructions to the actions it gets; agentWired is mode when some agent gets one,
   *   otherwise "none".
   */
  static wiring(network, manifest, shared) {
    const agentTools = ContractorProbe.agentTools(manifest);
    const given = shared.filter((item) => item.availability === "bridge" && agentTools.includes(item.name)).map((item) => item.name);
    const specs = Array.isArray(network.config.tools) ? network.config.tools : [];
    const toolbox = specs.some((spec) => ContractorProbe.siteActionName(spec) !== null);
    const agents = {};
    for (const spec of specs) {
      if (!spec || typeof spec.instructions !== "string") {
        continue;
      }
      if (!toolbox) {
        agents[spec.name] = [...given];
        continue;
      }
      const names = [];
      for (const ref of Array.isArray(spec.tools) ? spec.tools : []) {
        const action = typeof ref === "string" ? ContractorProbe.siteActionName(network.getAgentSpec(ref)) : null;
        if (action !== null && given.includes(action) && !names.includes(action)) {
          names.push(action);
        }
      }
      agents[spec.name] = names;
    }
    const mode = toolbox ? "toolbox" : "legacy-all";
    const wired = Object.values(agents).some((names) => names.length);
    return { mode, given, agents, agentWired: wired ? mode : "none" };
  }

  /**
   * Say what the official check_partner.mjs prints for each agent of the network
   * (PartnerCheck.printReach and describeTool), and whether that disagrees with what the
   * runtime gives the agents.
   *
   * :param network: The partner's runtime AgentNetwork.
   * :param wiring: What wiring() returned.
   * :param manifest: The partner's manifest.
   * :param options: {confirmed}: true when wiring comes from the bridge's real catalog,
   *   false when it is the most the manifest allows.
   * :return: {agents, differs, note}. agents maps each agent to the lines the checker
   *   prints under it. differs is true when an agent that the runtime gives website
   *   actions is shown with no website action at all.
   */
  static checkerView(network, wiring, manifest, { confirmed }) {
    const agents = {};
    const missed = [];
    for (const spec of Array.isArray(network.config.tools) ? network.config.tools : []) {
      if (!spec || typeof spec.instructions !== "string") {
        continue;
      }
      const lines = [];
      for (const ref of Array.isArray(spec.tools) ? spec.tools : []) {
        const kind = network.classifyTool(ref).kind;
        if (kind === "remote") {
          lines.push(`partner network ${ref}`);
        } else if (kind === "mcp") {
          lines.push(`MCP server ${typeof ref === "string" ? ref : String((ref || {}).url || "")}`);
        } else if (kind === "coded") {
          lines.push(`coded tool ${ref}`);
        } else if (kind === "toolbox") {
          const entry = network.getAgentSpec(ref) || {};
          const action = ContractorProbe.siteActionName(entry);
          lines.push(action !== null ? `website action ${action}, if the partner's bridge shares it with this site` : `REST tool ${ref}`);
        } else if (kind === "link") {
          lines.push(`link slot ${ref}`);
        }
      }
      if (!lines.length) {
        lines.push(ContractorProbe.NOTHING_BEYOND);
      }
      agents[spec.name] = lines;
      const shownWebsite = lines.some((line) => line.startsWith("website action "));
      if (!shownWebsite && (wiring.agents[spec.name] || []).length) {
        missed.push(spec.name);
      }
    }
    const differs = missed.length > 0;
    let note = "The official checker's description matches the runtime.";
    if (differs) {
      const actions = [...new Set(missed.flatMap((name) => wiring.agents[name]))].join(", ");
      note = confirmed
        ? `check_partner.mjs shows ${missed.join(", ")} with no website action, but this network has no toolbox agents, so the runtime gives each of them every shared action: ${actions}.`
        : `This network has no toolbox agents, so the runtime gives every agent each action the bridge shares from actions.agentTools (${actions}); check_partner.mjs would show ${missed.join(", ")} with no website action.`;
    }
    return { agents, differs, note };
  }

  /**
   * Describe a wiring in one line, for a check's detail.
   *
   * :param wiring: What wiring() returned.
   * :return: The line.
   */
  static describeWiring(wiring) {
    const parts = Object.entries(wiring.agents).map(([agent, names]) => `${agent}: ${names.length ? names.join(", ") : "none"}`);
    const rule = wiring.mode === "toolbox" ? "toolbox rule (an agent gets the actions whose toolbox entries it lists)" : "legacy rule (no toolbox agents, so every agent gets every shared action)";
    return `${rule}; ${parts.join("; ") || "no agents"}`;
  }

  /**
   * List the agents that get one action.
   *
   * :param wiring: What wiring() returned.
   * :param action: The action's name.
   * :return: The agents' names.
   */
  static holders(wiring, action) {
    return Object.entries(wiring.agents).filter(([, names]) => names.includes(action)).map(([agent]) => agent);
  }

  /**
   * Record that the bridge gave nothing, after the live layer failed before its catalog.
   *
   * :param found: What inspect() returned; its report's wiring and checker view are reset.
   */
  static noShared(found) {
    const report = found.report;
    report.sharedActions = [];
    report.wiring = ContractorProbe.wiring(found.network, found.manifest, []);
    report.agentWired = "none";
    report.officialCheckerWouldSay = ContractorProbe.checkerView(found.network, report.wiring, found.manifest, { confirmed: true });
  }

  /**
   * The website action a toolbox agent names (runtime/runner.js, siteActionName).
   *
   * :param spec: A tools entry of the network.
   * :return: The action's name, or null when the entry is not a website toolbox agent.
   */
  static siteActionName(spec) {
    if (!spec || typeof spec.toolbox !== "string" || (spec.args && spec.args.url)) {
      return null;
    }
    return spec.toolbox.startsWith("website_") ? spec.toolbox.slice("website_".length) : null;
  }

  /**
   * The actions the partner's manifest lets its agents use.
   *
   * :param manifest: The partner's manifest.
   * :return: The names in actions.agentTools.
   */
  static agentTools(manifest) {
    const list = manifest && manifest.actions && Array.isArray(manifest.actions.agentTools) ? manifest.actions.agentTools : [];
    return list.filter((name) => typeof name === "string");
  }

  /**
   * Read one public file, the way a calling browser reads it.
   *
   * With enforceCors, the request sends the caller's Origin and the file must answer with
   * an Access-Control-Allow-Origin that allows it (check_partner.mjs, corsProblem). In a
   * browser the browser enforces that, and a refused read fails like a network error.
   *
   * :param url: The file's URL.
   * :param context: {callerOrigin, enforceCors, fetchImpl, signal}.
   * :return: A promise of {ok, url, text, problem, timedOut}.
   */
  static async read(url, context) {
    let response = null;
    try {
      const init = { cache: "no-store", signal: context.signal };
      if (context.enforceCors && context.callerOrigin) {
        init.headers = { Origin: context.callerOrigin };
      }
      // Called on its own, not as context.fetchImpl(), since a browser's fetch refuses
      // to run with another object as "this".
      const fetchImpl = context.fetchImpl;
      response = await fetchImpl(url, init);
    } catch (error) {
      if (context.signal.aborted) {
        return { ok: false, url, problem: `${url} did not answer in time`, timedOut: true };
      }
      // A browser reports a read its CORS rules refuse just like a network failure.
      const cors = context.enforceCors ? "" : "; a missing CORS header fails the same way";
      return { ok: false, url, problem: `${url} cannot be read from ${context.callerOrigin || "this origin"} (${ContractorProbe.reason(error)}${cors})` };
    }
    const finalUrl = response.url || url;
    if (new URL(finalUrl).origin !== new URL(url).origin) {
      return { ok: false, url, problem: `${url} redirects to another origin: ${finalUrl}` };
    }
    if (response.status !== 200) {
      return { ok: false, url: finalUrl, problem: `${finalUrl} answered ${response.status}, not 200` };
    }
    if (context.enforceCors && context.callerOrigin && new URL(finalUrl).origin !== context.callerOrigin) {
      const allowed = response.headers.get("access-control-allow-origin");
      if (allowed === null) {
        return { ok: false, url: finalUrl, problem: `${finalUrl} sends no Access-Control-Allow-Origin header, so a browser on ${context.callerOrigin} cannot read it` };
      }
      if (allowed.trim() !== "*" && allowed.trim() !== context.callerOrigin) {
        return { ok: false, url: finalUrl, problem: `${finalUrl} sends Access-Control-Allow-Origin "${allowed}", which leaves out ${context.callerOrigin}` };
      }
    }
    // Read at most MAX_FILE_BYTES, so a huge file stops here instead of in the parser.
    const limit = ContractorProbe.MAX_FILE_BYTES;
    const tooBig = { ok: false, url: finalUrl, problem: `${finalUrl} is larger than ${limit / 1024} KB, the most the probe reads` };
    if (Number(response.headers.get("content-length")) > limit) {
      return tooBig;
    }
    try {
      if (!response.body) {
        const text = await response.text();
        return text.length > limit ? tooBig : { ok: true, url: finalUrl, text };
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > limit) {
          reader.cancel().catch(() => {});
          return tooBig;
        }
        text += decoder.decode(value, { stream: true });
      }
      return { ok: true, url: finalUrl, text: text + decoder.decode() };
    } catch (error) {
      return { ok: false, url: finalUrl, problem: `${finalUrl} could not be read to the end`, timedOut: context.signal.aborted };
    }
  }

  /**
   * Parse a text as a JSON object.
   *
   * :param text: The text.
   * :return: The object, or null when the text is not a JSON object.
   */
  static parseObject(text) {
    try {
      const value = JSON.parse(text);
      return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Add one check to a report.
   *
   * :param checks: The report's checks.
   * :param id: The check's id, such as "manifest".
   * :param ok: Whether it passed.
   * :param started: When it started, from performance.now().
   * :param detail: What was found.
   */
  static record(checks, id, ok, started, detail) {
    checks.push({ id, ok, ms: Math.round(performance.now() - started), detail });
  }

  /**
   * Make a signal that aborts after a time, for every read of one layer.
   *
   * :param ms: The time, in milliseconds.
   * :return: {signal, clear}: the AbortSignal, and a function that stops the timer once
   *   the layer is done.
   */
  static deadline(ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
  }

  /**
   * Wait for a promise, or fail once a time has passed.
   *
   * :param promise: The promise.
   * :param ms: The time, in milliseconds.
   * :param what: What is awaited, for the message.
   * :return: A promise of the promise's value.
   * :raises Error: With timedOut true when the time passes first.
   */
  static within(promise, ms, what) {
    let timer = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${what} timed out after ${Math.round(ms)} ms`);
        error.timedOut = true;
        reject(error);
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * Explain why a fetch failed (check_partner.mjs, reason).
   *
   * :param error: The error fetch threw.
   * :return: A short reason.
   */
  static reason(error) {
    const cause = error && error.cause ? error.cause : null;
    if (cause && cause.code === "ECONNREFUSED") {
      return "nothing is listening there";
    }
    if (cause && cause.message) {
      return cause.message;
    }
    return error && error.message ? error.message : String(error);
  }
}
