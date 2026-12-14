#!/usr/bin/env node
// Adapted from skills/agentify-website/scripts/check_partner.mjs in
// cognizant-ai-labs/agentic-web (Apache-2.0).
// Check another site's agent network from the command line: the static layer of
// contractor-probe.js, for anyone who wants to know whether their own site can be hired.
//
// Usage:
//   node scripts/contractor-probe.mjs <network URL> --origin <caller origin> [--position reviewer|recruiter] [--json]
//
// It reads the partner's public files as a browser on the caller's origin would (it sends
// that Origin and checks Access-Control-Allow-Origin itself, since Node's fetch does not
// enforce CORS), checks the network with the runtime's own validation, and prints which
// actions the network would give to which agent, by the runtime's rule. Node cannot load
// the partner's bridge in a frame, so it cannot see which actions the bridge really
// shares: run contractor-probe.js in a browser on the caller's origin for the full grade.
//
// It also says when the official check_partner.mjs (agentify-website skill, Apache-2.0)
// describes the network differently from the runtime: in a legacy network, one without
// toolbox agents, the runtime gives every agent every shared action, while that checker,
// which reads the network file alone, lists such an agent with "nothing beyond the
// partner's own agents".
// Exit code: 0 when the static layer passes, 1 when the candidate is unreachable, 2 on a
// bad argument.

import { ContractorProbe, POSITIONS } from "../contractor-probe.js";

/**
 * Runs the static layer of the probe and prints its report.
 */
class ContractorProbeCli {
  /**
   * The Origin sent without --origin. It stands for any other site; .example is never a
   * real site (check_partner.mjs, PartnerCheck.ANY_SITE).
   */
  static ANY_SITE = "https://caller.example";

  /**
   * The usage line, printed after a bad argument.
   */
  static USAGE = `Usage: node scripts/contractor-probe.mjs <network URL> --origin <caller origin> [--position ${Object.keys(POSITIONS).join("|")}] [--json]`;

  /**
   * Parse command-line arguments.
   *
   * :param argv: The arguments after the script name.
   * :return: {url, origin, position, json}.
   * :raises Error: When the URL is missing, an option has no value, --origin is not an
   *   origin or --position is unknown.
   */
  static parseArgs(argv) {
    const options = { url: null, origin: null, position: null, json: false };
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === "--json") {
        options.json = true;
      } else if (arg === "--origin" || arg === "--position") {
        const value = argv[index + 1];
        if (value === undefined) {
          throw new Error(`${arg} needs a value.`);
        }
        options[arg.slice(2)] = value;
        index += 1;
      } else if (arg === "--help" || arg === "-h") {
        throw new Error(ContractorProbeCli.USAGE);
      } else if (options.url === null) {
        options.url = arg;
      } else {
        throw new Error(`Unexpected argument: ${arg}\n${ContractorProbeCli.USAGE}`);
      }
    }
    if (options.url === null) {
      throw new Error(ContractorProbeCli.USAGE);
    }
    if (options.origin !== null) {
      let origin = null;
      try {
        const url = new URL(options.origin);
        origin = url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
      } catch (error) {
        origin = null;
      }
      if (origin === null) {
        throw new Error(`--origin needs the caller's origin, such as https://fleet.whyiyhw.com, not "${options.origin}".`);
      }
      options.origin = origin;
    }
    if (options.position !== null && !Object.hasOwn(POSITIONS, options.position)) {
      throw new Error(`--position must be one of: ${Object.keys(POSITIONS).join(", ")}.`);
    }
    return options;
  }

  /**
   * Run the static layer and print the report.
   *
   * :param argv: The arguments after the script name.
   * :param print: A function that prints one line.
   * :return: The process exit code.
   */
  static async main(argv, print) {
    let options = null;
    try {
      options = ContractorProbeCli.parseArgs(argv);
    } catch (error) {
      print(error.message);
      return 2;
    }
    const origin = options.origin || ContractorProbeCli.ANY_SITE;
    const found = await ContractorProbe.inspect(options.url, { callerOrigin: origin, fetchImpl: fetch, enforceCors: true });
    const report = found.report;
    report.position = options.position;
    report.staticOnly = true;
    report.staticGrade = report.tier === "unreachable" ? "unreachable" : "reachable";
    report.bridgePage = null;
    report.positionHint = null;
    if (report.tier !== "unreachable") {
      const bridge = await ContractorProbeCli.bridgeHint(found);
      report.bridgePage = bridge.line;
      if (bridge.sharesNothing) {
        // Nothing can reach an agent, so the official checker's "nothing beyond" is right.
        report.wiring = ContractorProbe.wiring(found.network, found.manifest, []);
        report.agentWired = report.wiring.agentWired;
        report.officialCheckerWouldSay = ContractorProbe.checkerView(found.network, report.wiring, found.manifest, { confirmed: false });
      }
      if (options.position) {
        report.positionHint = ContractorProbeCli.positionHint(report, POSITIONS[options.position]);
      }
    }
    if (options.json) {
      print(JSON.stringify(report, null, 2));
    } else {
      ContractorProbeCli.printReport(report, options, print);
    }
    return report.tier === "unreachable" ? 1 : 0;
  }

  /**
   * Check the bridge as far as Node can: that it is declared and on the partner's origin,
   * that its page answers 200 without X-Frame-Options, and that the agent-manifest.json
   * next to it names an action module (check_partner.mjs, checkBridgeManifest). Without
   * one, the bridge shares no actions with anyone.
   *
   * :param found: What ContractorProbe.inspect() returned.
   * :return: A promise of {line, sharesNothing}: one line about the bridge, and whether
   *   it is certain that the bridge shares no action.
   */
  static async bridgeHint(found) {
    const actions = found.manifest.actions;
    if (actions === null || typeof actions !== "object") {
      return { line: "none: the manifest declares no actions, so the partner shares no website actions", sharesNothing: true };
    }
    if (!actions.bridge) {
      return { line: "none: the manifest has actions but no actions.bridge (the live grade is advisory, \"bridge unavailable\")", sharesNothing: true };
    }
    const bridgeUrl = new URL(String(actions.bridge), `${found.folder}/`).href;
    if (new URL(bridgeUrl).origin !== found.report.origin) {
      return { line: `${bridgeUrl} is not on the partner's own origin, so the runtime refuses it`, sharesNothing: true };
    }
    const problem = await ContractorProbe.bridgePageProblem(bridgeUrl, fetch, ContractorProbe.TIMEOUT_MS);
    if (problem) {
      return { line: problem, sharesNothing: true };
    }
    const manifestUrl = new URL("./agent-manifest.json", bridgeUrl).href;
    let module = "";
    try {
      const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(ContractorProbe.TIMEOUT_MS) });
      const manifest = response.status === 200 ? ContractorProbe.parseObject(await response.text()) : null;
      if (manifest === null) {
        return { line: `${bridgeUrl} loads, but its ${manifestUrl} cannot be read, so the bridge stops before it answers`, sharesNothing: true };
      }
      module = manifest.actions && typeof manifest.actions.module === "string" ? manifest.actions.module : "";
    } catch (error) {
      return { line: `${bridgeUrl} loads, but ${manifestUrl} did not answer`, sharesNothing: false };
    }
    if (!module) {
      return { line: `${bridgeUrl} loads, and its manifest names no action module, so it shares no actions with any site`, sharesNothing: true };
    }
    return { line: `${bridgeUrl} loads ${new URL(module, manifestUrl).href}; only a browser can ask it what it shares`, sharesNothing: false };
  }

  /**
   * Say whether the manifest and network leave room for the position's contract.
   *
   * :param report: The static report.
   * :param position: The position's entry from POSITIONS.
   * :return: One line.
   */
  static positionHint(report, position) {
    const action = position.action;
    if (!report.wiring.given.includes(action)) {
      return `cannot qualify as ${position.title}: ${action} is not in the manifest's actions.agentTools, so no agent gets it even if the bridge shares it`;
    }
    const holders = ContractorProbe.holders(report.wiring, action);
    if (!holders.length) {
      return `cannot qualify as ${position.title}: no agent lists the toolbox entry website_${action}`;
    }
    return `can qualify as ${position.title} if the bridge shares ${action} with this origin as a read in a frame${position.samplesRequired ? " and the work samples pass" : ""}; it would go to ${holders.join(", ")}`;
  }

  /**
   * Print the report as text.
   *
   * :param report: The static report.
   * :param options: The parsed options.
   * :param print: A function that prints one line.
   */
  static printReport(report, options, print) {
    print(`Candidate: ${report.url}`);
    print(`Caller origin: ${report.callerOrigin}${options.origin ? "" : " (any site; pass --origin <your origin> to check yours)"}`);
    if (options.position) {
      const position = POSITIONS[options.position];
      print(`Position: ${position.title} (${position.contract}, needs ${position.action})`);
    }
    print("");
    print("Static checks:");
    for (const item of report.checks) {
      print(`  ${item.ok ? "ok  " : "FAIL"} ${item.id.padEnd(14)} ${String(item.ms).padStart(5)} ms  ${item.detail}`);
    }
    print("");
    if (report.tier === "unreachable") {
      print(`Static grade: UNREACHABLE. ${report.summary}`);
      return;
    }
    print("Static grade: REACHABLE. The live layer (the partner's bridge, in a browser) decides qualified or advisory.");
    print(`Bridge: ${report.bridgePage}`);
    print("");
    const rule = report.wiring.mode === "toolbox"
      ? "toolbox rule: the network has toolbox agents, so an agent gets only the website actions whose toolbox entries it lists"
      : "legacy rule: the network has no toolbox agents, so every agent gets every action the bridge shares";
    print(`Wiring (runtime/runner.js), ${rule}.`);
    print(`Actions that may reach an agent: ${report.wiring.given.join(", ") || "none"} (from the manifest's actions.agentTools; each only if the bridge shares it with ${report.callerOrigin}).`);
    for (const [agent, names] of Object.entries(report.wiring.agents)) {
      print(`  - ${agent}: ${names.length ? names.join(", ") : "no website actions"}`);
    }
    if (report.positionHint) {
      print(`Position: ${report.positionHint}.`);
    }
    print("");
    print("What the official check_partner.mjs prints for each agent:");
    for (const [agent, lines] of Object.entries(report.officialCheckerWouldSay.agents)) {
      print(`  - ${agent}: ${lines.join("; ")}`);
    }
    if (report.officialCheckerWouldSay.differs) {
      print(`NOTE: legacy network (checker differs). ${report.officialCheckerWouldSay.note}`);
    }
    print("");
    print(`For the full grade, run ContractorProbe.probe() from contractor-probe.js on a page at ${report.callerOrigin}.`);
  }
}

process.exitCode = await ContractorProbeCli.main(process.argv.slice(2), console.log);
