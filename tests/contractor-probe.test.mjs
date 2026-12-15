// Unit tests for contractor-probe.js: the static grading, the runtime's wiring rule and
// the grading of the live layer, all in Node.
//   node --test tests/
//
// The fixture sites in tests/fixtures/ are served by a stand-in fetch that sends
// Access-Control-Allow-Origin on the public files only, as the skill's serve_site.mjs
// does. The live layer runs against FixtureBridge, a stand-in for ActionBridgeClient that
// loads a fixture's bridge/bridge-actions.js into the runtime's own ActionRegistry and
// answers like runtime/action-transport.js serveActionBridge. The real bridge in a real
// browser is covered by tests/contractor-probe.e2e.cjs.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ContractorProbe, POSITIONS, ReleaseReviewContract } from "../contractor-probe.js";
import { ActionRegistry, cloneData, validateData } from "../runtime/actions.js";
import { AgentNetwork } from "../runtime/kernel.js";
import { ReleasePolicy } from "./fixtures/review-desk/bridge/policy.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const CALLER = "https://fleet.fixture.test";

/**
 * Serves the fixture sites to the probe, one host per fixture folder:
 * https://<folder>.fixture.test/<path>. Two more hosts stand for failures: down.fixture.test
 * refuses connections and slow.fixture.test never answers.
 */
class FixtureWeb {
  /**
   * Make a fetch for the fixtures.
   *
   * :param options: {cors}: false sends no Access-Control-Allow-Origin on any file.
   * :return: A fetch function.
   */
  static fetch({ cors = true } = {}) {
    return async (url, init = {}) => {
      const target = new URL(url);
      if (target.hostname === "down.fixture.test") {
        throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      }
      if (target.hostname === "slow.fixture.test") {
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      const folder = path.join(FIXTURES, target.hostname.replace(/\.fixture\.test$/, ""));
      const file = path.join(folder, decodeURIComponent(target.pathname));
      if (!file.startsWith(folder) || !existsSync(file)) {
        return new Response("Not found", { status: 404 });
      }
      const headers = { "Content-Type": file.endsWith(".json") ? "application/json" : "text/html" };
      if (cors && FixtureWeb.publicPaths(folder).has(target.pathname)) {
        headers["Access-Control-Allow-Origin"] = "*";
      }
      return new Response(readFileSync(file), { status: 200, headers });
    };
  }

  /**
   * The paths that get the CORS header, as serve_site.mjs lists them.
   *
   * :param folder: The fixture folder.
   * :return: A set of URL paths.
   */
  static publicPaths(folder) {
    const paths = new Set(["/agent-manifest.json", "/links.json"]);
    const manifest = JSON.parse(readFileSync(path.join(folder, "agent-manifest.json"), "utf8"));
    for (const entry of manifest.networks) {
      paths.add(`/${entry.hocon.replace(/^(\.\/|\/)+/, "")}`);
    }
    return paths;
  }
}

/**
 * A stand-in for ActionBridgeClient that runs a fixture's bridge module in Node, with the
 * filtering and checks of serveActionBridge. A bridge page without a module script never
 * answers the handshake, as in the browser.
 */
class FixtureBridge {
  /**
   * The origin the bridge sees as its caller.
   */
  static callerOrigin = CALLER;

  /**
   * How many execute requests the bridges answered, across all instances.
   */
  static executed = 0;

  constructor(url, brand) {
    this.url = new URL(url);
    this.brand = brand;
    this.allowed = null;
    this.rejectHandshake = null;
  }

  async connect() {
    const folder = path.join(FIXTURES, this.url.hostname.replace(/\.fixture\.test$/, ""));
    const page = readFileSync(path.join(folder, decodeURIComponent(this.url.pathname)), "utf8");
    if (!/<script\b[^>]*type="module"/.test(page)) {
      await new Promise((resolve, reject) => {
        this.rejectHandshake = reject;
      });
    }
    const bridgeFolder = path.dirname(path.join(folder, decodeURIComponent(this.url.pathname)));
    const manifest = JSON.parse(readFileSync(path.join(bridgeFolder, "agent-manifest.json"), "utf8"));
    const registry = new ActionRegistry();
    const scope = { base: new URL("./", this.url).href.replace(/\/$/, ""), network: manifest.networks[0].name };
    if (manifest.actions?.module) {
      const module = await import(pathToFileURL(path.join(bridgeFolder, manifest.actions.module)).href);
      await module.registerActions({ register: (definition) => registry.register(scope, definition) });
    }
    const caller = FixtureBridge.callerOrigin;
    this.allowed = [...registry.entries.values()].filter((entry) => entry.availability !== "local-only"
      && (entry.callerOrigins.includes(caller) || entry.callerOrigins.includes("*")));
    this.seen = new Set();
  }

  async request(type, payload = {}) {
    if (type === "catalog") {
      return this.allowed.map(({ name, description, inputSchema, outputSchema, effect, availability, slyData }) => cloneData({ name, description, inputSchema, outputSchema, effect, availability, slyData }));
    }
    const entry = this.allowed.find((item) => item.name === payload.name);
    if (!entry) {
      throw new Error("Action is not exposed to this caller.");
    }
    if (entry.effect !== "read") {
      throw new Error("This action requires its own confirmation window.");
    }
    if (typeof payload.requestId !== "string" || this.seen.has(payload.requestId)) {
      throw new Error("Invalid or repeated request ID.");
    }
    this.seen.add(payload.requestId);
    validateData(entry.inputSchema, payload.args);
    FixtureBridge.executed += 1;
    return cloneData(await entry.execute(payload.args, { requestId: payload.requestId, callerOrigin: FixtureBridge.callerOrigin }));
  }

  dispose() {
    this.rejectHandshake?.(new Error("Action bridge closed."));
    this.rejectHandshake = null;
  }
}

const options = (extra = {}) => ({ callerOrigin: CALLER, fetchImpl: FixtureWeb.fetch(), enforceCors: true, bridgeClient: FixtureBridge, ...extra });
const check = (report, id) => report.checks.find((item) => item.id === id);

// --- static layer -------------------------------------------------------------------

test("static layer passes a toolbox network and wires each action to the agent that lists it", async () => {
  const { report } = await ContractorProbe.inspect("https://review-desk.fixture.test/review_toolbox", options());
  assert.equal(report.tier, null);
  assert.equal(report.origin, "https://review-desk.fixture.test");
  assert.equal(report.network, "review_toolbox");
  assert.deepEqual(report.checks.map((item) => [item.id, item.ok]), [
    ["url", true], ["manifest", true], ["network-name", true], ["network-file", true], ["links", true], ["network-valid", true],
  ]);
  assert.equal(report.wiring.mode, "toolbox");
  assert.deepEqual(report.wiring.agents, { release_reviewer: ["review_release_card"], desk_clerk: ["get_desk_state"] });
  assert.equal(report.officialCheckerWouldSay.differs, false);
});

test("static layer: a legacy network gives every agent every action, and the official checker describes it differently", async () => {
  const { report } = await ContractorProbe.inspect("https://review-desk.fixture.test/review_legacy", options());
  assert.equal(report.tier, null);
  assert.equal(report.wiring.mode, "legacy-all");
  assert.equal(report.agentWired, "legacy-all");
  assert.deepEqual(report.wiring.agents, {
    release_reviewer: ["review_release_card", "get_desk_state"],
    desk_clerk: ["review_release_card", "get_desk_state"],
  });
  const view = report.officialCheckerWouldSay;
  assert.equal(view.differs, true);
  assert.deepEqual(view.agents.desk_clerk, [ContractorProbe.NOTHING_BEYOND]);
  assert.match(view.note, /no toolbox agents/);
});

test("static layer: a missing links.json does not downgrade", async () => {
  const { report } = await ContractorProbe.inspect("https://recruiter.fixture.test/recruiter_desk", options());
  assert.equal(report.tier, null);
  const links = check(report, "links");
  assert.equal(links.ok, true);
  assert.match(links.detail, /optional, so no downgrade/);
});

for (const [name, url, extra, failed, pattern] of [
  ["a 404 manifest", "https://review-desk.fixture.test/missing/some_net", {}, "manifest", /answered 404/],
  ["an unknown network name", "https://review-desk.fixture.test/no_such_net", {}, "network-name", /lists no network named "no_such_net"/],
  ["a network that fails validation", "https://review-desk.fixture.test/review_invalid", {}, "network-valid", /missing tool 'ghost_agent'/],
  ["a manifest without CORS", "https://review-desk.fixture.test/review_toolbox", { fetchImpl: FixtureWeb.fetch({ cors: false }) }, "manifest", /no Access-Control-Allow-Origin/],
  ["a host that refuses connections", "https://down.fixture.test/any_net", {}, "manifest", /nothing is listening/],
  ["plain http on a public host", "http://review-desk.fixture.test/review_toolbox", {}, "url", /uses http/],
  ["a URL that ends in a slash", "https://review-desk.fixture.test/review_toolbox/", {}, "url", /must end in the network name/],
]) {
  test(`unreachable: ${name}`, async () => {
    const report = await ContractorProbe.probe(url, options({ position: "reviewer", ...extra }));
    assert.equal(report.tier, "unreachable");
    const failing = report.checks.filter((item) => !item.ok);
    assert.deepEqual(failing.map((item) => item.id), [failed]);
    assert.match(failing[0].detail, pattern);
    assert.equal(report.sharedActions, null, "the live layer must not run");
  });
}

test("unreachable: the static layer times out", async () => {
  const started = performance.now();
  const report = await ContractorProbe.probe("https://slow.fixture.test/slow_net", options({ position: "reviewer", timeoutMs: 200 }));
  assert.equal(report.tier, "unreachable");
  assert.deepEqual(report.diagnostics, ["timed out"]);
  assert.ok(performance.now() - started < 2000);
});

// --- the runtime's wiring rule ------------------------------------------------------

test("wiring follows the runtime: bridge availability, actions.agentTools, toolbox entries", () => {
  const fn = { description: "d", parameters: { type: "object", properties: {} } };
  const toolbox = new AgentNetwork({
    tools: [
      { name: "front", function: fn, instructions: "x", tools: ["website_a", "helper"] },
      { name: "helper", function: fn, instructions: "x", tools: ["website_b", "website_c"] },
      { name: "website_a", toolbox: "website_a" },
      { name: "website_b", toolbox: "website_b" },
      { name: "website_c", toolbox: "website_c" },
      // A REST toolbox with a URL is not a website action.
      { name: "rest_d", toolbox: "website_d", args: { url: "https://api.example/d" } },
    ],
  }, "net");
  const manifest = { actions: { agentTools: ["a", "b", "d"] } };
  const shared = [
    { name: "a", effect: "read", availability: "bridge" },
    { name: "b", effect: "read", availability: "top-level" }, // a partner's agent gets only "bridge"
    { name: "c", effect: "read", availability: "bridge" }, // not in agentTools
    { name: "d", effect: "read", availability: "bridge" },
  ];
  const wired = ContractorProbe.wiring(toolbox, manifest, shared);
  assert.equal(wired.mode, "toolbox");
  assert.deepEqual(wired.given, ["a", "d"]);
  assert.deepEqual(wired.agents, { front: ["a"], helper: [] });
  assert.equal(wired.agentWired, "toolbox");

  const legacy = new AgentNetwork({ tools: [
    { name: "front", function: fn, instructions: "x", tools: ["helper"] },
    { name: "helper", function: fn, instructions: "x", tools: [] },
  ] }, "net");
  const all = ContractorProbe.wiring(legacy, manifest, shared);
  assert.equal(all.mode, "legacy-all");
  assert.deepEqual(all.agents, { front: ["a", "d"], helper: ["a", "d"] });
  assert.equal(ContractorProbe.wiring(legacy, manifest, []).agentWired, "none");
  assert.equal(ContractorProbe.wiring(legacy, { actions: {} }, shared).agentWired, "none");
});

// --- the reviewer contract ----------------------------------------------------------

test("the golden cards get the expected verdicts from the Review Desk's own policy", async () => {
  const pass = await ReleasePolicy.review(ReleaseReviewContract.GOLDEN_PASS);
  const back = await ReleasePolicy.review(ReleaseReviewContract.GOLDEN_SEND_BACK);
  assert.equal(pass.verdict, "pass");
  assert.equal(back.verdict, "send_back");
  assert.deepEqual(back.findings.map((item) => item.id), ["R3"]);
  for (const [result, card] of [[pass, ReleaseReviewContract.GOLDEN_PASS], [back, ReleaseReviewContract.GOLDEN_SEND_BACK]]) {
    assert.equal(result.card_sha256, await ReleaseReviewContract.sha256(ReleaseReviewContract.normalize(card)));
  }
  const messy = "  Café ships \t|  Claim: x \n| Source: none ";
  assert.equal(ReleaseReviewContract.normalize(messy), ReleasePolicy.normalize(messy));
});

test("checkAnswer refuses a wrong contract, a wrong hash and a wrong verdict", async () => {
  const card = ReleaseReviewContract.GOLDEN_PASS;
  const good = await ReleasePolicy.review(card);
  assert.equal(await ReleaseReviewContract.checkAnswer(good, card, "pass"), "");
  assert.match(await ReleaseReviewContract.checkAnswer({ ...good, contract: "other/1" }, card, "pass"), /contract/);
  assert.match(await ReleaseReviewContract.checkAnswer({ ...good, card_sha256: "ABC" }, card, "pass"), /64 lowercase hex/);
  assert.match(await ReleaseReviewContract.checkAnswer({ ...good, card_sha256: "0".repeat(64) }, card, "pass"), /not the SHA-256/);
  assert.match(await ReleaseReviewContract.checkAnswer(good, card, "send_back", "R3"), /verdict/);
});

// --- the live layer, graded -----------------------------------------------------------

test("qualified reviewer on a toolbox network: the work samples pass", async () => {
  const report = await ContractorProbe.probe("https://review-desk.fixture.test/review_toolbox", options({ position: "reviewer" }));
  assert.equal(report.tier, "qualified", report.summary);
  assert.equal(report.agentWired, "toolbox");
  assert.deepEqual(report.sharedActions.map((item) => item.name), ["review_release_card", "get_desk_state"]);
  assert.equal(check(report, "sample:pass-card").ok, true);
  assert.equal(check(report, "sample:send-back-card").ok, true);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.officialCheckerWouldSay.differs, false);
  for (const item of report.checks) {
    assert.ok(Number.isInteger(item.ms) && item.ms >= 0);
  }
});

test("qualified reviewer on a legacy network, with the checker-differs note", async () => {
  const report = await ContractorProbe.probe("https://review-desk.fixture.test/review_legacy", options({ position: "reviewer" }));
  assert.equal(report.tier, "qualified", report.summary);
  assert.equal(report.agentWired, "legacy-all");
  assert.deepEqual(report.diagnostics, ["legacy network (checker differs)"]);
  assert.match(report.officialCheckerWouldSay.note, /runtime gives each of them every shared action/);
});

test("advisory: shared, but no agent lists the toolbox entry", async () => {
  const report = await ContractorProbe.probe("https://review-desk.fixture.test/review_unwired", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["contract mismatch"]);
  assert.match(check(report, "contract").detail, /no agent lists its toolbox entry/);
});

test("advisory: a forged reviewer fails the work sample", async () => {
  const report = await ContractorProbe.probe("https://forged-desk.fixture.test/forged_desk", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.ok(report.diagnostics.includes("contract mismatch"));
  assert.equal(check(report, "contract").ok, true);
  assert.match(check(report, "sample:pass-card").detail, /not the SHA-256/);
});

test("advisory: a bridge that shares nothing with this origin", async () => {
  const report = await ContractorProbe.probe("https://closed-desk.fixture.test/closed_desk", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["contract mismatch"]);
  assert.deepEqual(report.sharedActions, []);
  assert.equal(report.agentWired, "none");
  assert.match(check(report, "contract").detail, /shares nothing/);
});

test("advisory: MCP tools only", async () => {
  const report = await ContractorProbe.probe("https://closed-desk.fixture.test/closed_mcp", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["mcp only"]);
});

test("advisory: a bridge that never answers times out, it is not unreachable", async () => {
  const report = await ContractorProbe.probe("https://hanging-desk.fixture.test/hanging_desk", options({ position: "reviewer", timeoutMs: 300 }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["timed out"]);
  assert.equal(check(report, "bridge").ok, false);
});

test("advisory: a manifest without actions.bridge is bridge unavailable", async () => {
  const report = await ContractorProbe.probe("https://no-bridge.fixture.test/no_bridge", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["bridge unavailable"]);
  assert.match(check(report, "bridge").detail, /no actions.bridge/);
});

test("advisory: a bridge page that answers 404 is bridge unavailable, at once", async () => {
  const report = await ContractorProbe.probe("https://lost-bridge.fixture.test/lost_bridge", options({ position: "reviewer" }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["bridge unavailable"]);
  assert.match(check(report, "bridge").detail, /answered 404/);
  assert.ok(report.totalMs < 1000);
});

test("recruiter: qualified on search_agentic_web; the same site is a contract mismatch as reviewer", async () => {
  const recruiter = await ContractorProbe.probe("https://recruiter.fixture.test/recruiter_desk", options({ position: "recruiter" }));
  assert.equal(recruiter.tier, "qualified", recruiter.summary);
  assert.equal(check(recruiter, "sample:search").ok, true);
  const reviewer = await ContractorProbe.probe("https://recruiter.fixture.test/recruiter_desk", options({ position: "reviewer" }));
  assert.equal(reviewer.tier, "advisory");
  assert.deepEqual(reviewer.diagnostics, ["legacy network (checker differs)", "contract mismatch"]);
});

test("without work samples a recruiter still qualifies and a reviewer does not", async () => {
  const before = FixtureBridge.executed;
  const recruiter = await ContractorProbe.probe("https://recruiter.fixture.test/recruiter_desk", options({ position: "recruiter", workSamples: false }));
  const reviewer = await ContractorProbe.probe("https://review-desk.fixture.test/review_toolbox", options({ position: "reviewer", workSamples: false }));
  assert.equal(FixtureBridge.executed, before, "no action may run");
  assert.equal(recruiter.tier, "qualified");
  assert.equal(reviewer.tier, "advisory");
  assert.deepEqual(reviewer.diagnostics, ["contract mismatch"]);
});

test("review #4: a network file over 512 KB is not read to the end, and one with over 100 entries is refused", async () => {
  const web = FixtureWeb.fetch();
  const network = (count, instructions) => JSON.stringify({
    tools: Array.from({ length: count }, (_, index) => ({
      name: `a${index}`,
      function: { description: "d", parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } },
      instructions,
      tools: [],
    })),
  });
  const files = {
    "/agent-manifest.json": JSON.stringify({ networks: [{ name: "big_net", hocon: "big_net.network.json" }, { name: "dense_net", hocon: "dense_net.network.json" }] }),
    "/big_net.network.json": network(4, "x".repeat(3 * 1024 * 1024 / 4)),
    "/dense_net.network.json": network(ContractorProbe.MAX_TOOLS + 1, "i"),
  };
  const fetchImpl = async (url, init) => {
    const target = new URL(url);
    if (target.hostname !== "big.fixture.test") {
      return web(url, init);
    }
    const body = files[target.pathname];
    return body ? new Response(body, { status: 200, headers: { "Access-Control-Allow-Origin": "*" } }) : new Response("Not found", { status: 404 });
  };
  const started = performance.now();
  const big = await ContractorProbe.probe("https://big.fixture.test/big_net", options({ position: "reviewer", fetchImpl }));
  assert.equal(big.tier, "unreachable");
  assert.match(check(big, "network-file").detail, /larger than 512 KB/);
  assert.ok(performance.now() - started < 2000);
  const dense = await ContractorProbe.probe("https://big.fixture.test/dense_net", options({ position: "reviewer", fetchImpl }));
  assert.equal(dense.tier, "unreachable");
  assert.match(check(dense, "network-file").detail, /101 tools entries; the probe reads networks of at most 100/);
  const declared = async (url, init) => {
    const answer = await fetchImpl(url, init);
    return new URL(url).pathname === "/big_net.network.json"
      ? new Response("{}", { status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Length": String(5 * 1024 * 1024) } })
      : answer;
  };
  const header = await ContractorProbe.probe("https://big.fixture.test/big_net", options({ position: "reviewer", fetchImpl: declared }));
  assert.match(check(header, "network-file").detail, /larger than 512 KB/);
});

test("review #10: a catalog the runtime's registry refuses gives the callers nothing, so it is not qualified", async () => {
  class SloppyBridge extends FixtureBridge {
    async request(type, payload) {
      const value = await super.request(type, payload);
      return type === "catalog" ? value.map(({ description, ...rest }) => rest) : value;
    }
  }
  const report = await ContractorProbe.probe("https://review-desk.fixture.test/review_toolbox", options({ position: "reviewer", bridgeClient: SloppyBridge }));
  assert.equal(report.tier, "advisory");
  assert.deepEqual(report.diagnostics, ["bridge unavailable"]);
  assert.match(check(report, "catalog").detail, /the runtime refuses this catalog.*review_release_card: Action requires name, description/);
  assert.deepEqual(report.sharedActions, []);
  class BadSchemaBridge extends FixtureBridge {
    async request(type, payload) {
      const value = await super.request(type, payload);
      return type === "catalog" ? value.map((item) => ({ ...item, inputSchema: { ...item.inputSchema, pattern: ".*" } })) : value;
    }
  }
  const schema = await ContractorProbe.probe("https://review-desk.fixture.test/review_toolbox", options({ position: "reviewer", bridgeClient: BadSchemaBridge }));
  assert.equal(schema.tier, "advisory");
  assert.match(check(schema, "catalog").detail, /Unsupported action schema keyword: pattern/);
});

test("review #20 & #33: a candidate on the visitor's own machine needs a page on that machine", async () => {
  for (const url of [
    "http://localhost:8149/any_net",
    "https://127.0.0.1/any_net",
    "http://[::1]:8149/any_net",
    "http://foo.localhost:8149/any_net",
    "https://foo.localhost/any_net",
    "https://localhost./any_net",
    "https://127.0.0.2/any_net",
    "https://0.0.0.0/any_net",
    "https://[::ffff:127.0.0.1]/any_net",
    "https://[::127.0.0.1]/any_net",
    "https://[::0.0.0.2]/any_net",
    "https://[::0.0.1.2]/any_net",
    "https://[::ffff:0:127.0.0.1]/any_net",
    "https://[::]/any_net",
  ]) {
    const { report } = await ContractorProbe.inspect(url, options({ allowLoopback: false }));
    assert.equal(report.tier, "unreachable", url);
    assert.match(check(report, "url").detail, /visitor's own machine/);
  }
  for (const url of [
    "https://notlocalhost.example/any_net",
    "https://[::ffff:8.8.8.8]/any_net",
    "https://[2001:db8::1]/any_net",
  ]) {
    const { report } = await ContractorProbe.inspect(url, options({ allowLoopback: false }));
    assert.equal(check(report, "url").ok, true, url);
  }
  // Node, and a page that is itself on this machine, may.
  const { report } = await ContractorProbe.inspect("http://localhost:8149/any_net", options({ callerOrigin: "http://127.0.0.1:8124" }));
  assert.equal(check(report, "url").ok, true);
});

test("an unknown position is refused", async () => {
  await assert.rejects(ContractorProbe.probe("https://review-desk.fixture.test/review_toolbox", options({ position: "janitor" })), RangeError);
  assert.deepEqual(Object.keys(POSITIONS), ["reviewer", "recruiter"]);
});

// --- the Node CLI ----------------------------------------------------------------------

/**
 * Serve one fixture folder at the root of a loopback port, for the CLI, with the same
 * files and CORS headers as FixtureWeb.
 *
 * :param folder: The fixture folder's name.
 * :param port: The port, in the range the tests may use.
 * :return: A promise of the server.
 */
function serveFixture(folder, port) {
  const web = FixtureWeb.fetch();
  const server = http.createServer(async (request, response) => {
    const answer = await web(`https://${folder}.fixture.test${request.url}`);
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

/**
 * Run the CLI.
 *
 * :param args: Its arguments.
 * :return: A promise of {code, stdout}.
 */
function runCli(args) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "contractor-probe.mjs");
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
  });
}

test("CLI: static grade, wiring by the legacy rule, and the checker-differs note", async () => {
  const server = await serveFixture("review-desk", 8147);
  try {
    const text = await runCli(["http://127.0.0.1:8147/review_legacy", "--origin", "https://fleet.example", "--position", "reviewer"]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /Static grade: REACHABLE/);
    assert.match(text.stdout, /legacy rule/);
    assert.match(text.stdout, /- desk_clerk: review_release_card, get_desk_state/);
    assert.match(text.stdout, /NOTE: legacy network \(checker differs\)/);
    assert.match(text.stdout, /can qualify as Reviewer/);
    const json = await runCli(["http://127.0.0.1:8147/review_toolbox", "--origin", "https://fleet.example", "--json"]);
    const report = JSON.parse(json.stdout);
    assert.equal(report.staticGrade, "reachable");
    assert.equal(report.wiring.mode, "toolbox");
    assert.equal(report.officialCheckerWouldSay.differs, false);
    const bad = await runCli(["http://127.0.0.1:8147/review_invalid", "--origin", "https://fleet.example"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /Static grade: UNREACHABLE/);
    const usage = await runCli([]);
    assert.equal(usage.code, 2);
  } finally {
    server.close();
  }
});
