// End-to-end test of contractor-probe.js in a real browser, against the fixture sites in
// tests/fixtures/, each served by the official skill's serve_site.mjs on its own origin.
//
//   node tests/contractor-probe.e2e.cjs
//   node tests/contractor-probe.e2e.cjs --live /tmp/w2-e2e/probe-live.json
//
// The fixtures are staged in a temporary folder with a copy of runtime/, since each bridge
// page loads ../runtime/action-bridge.js from its own origin. The probing page runs on
// http://127.0.0.1:8140; the fixtures run on http://localhost:8141-8146, so every probe
// crosses origins as it does on the web. Port 8149 is left closed on purpose.
//
// --live also probes three real third-party sites from a page whose origin is
// https://fleet.whyiyhw.com (Playwright answers that origin from the staged caller folder,
// so nothing reaches the real site). It reads their public files, asks their bridges for
// their catalogs and, for the recruiter only, runs the search work sample: a read of the
// public index in the partner's own frame. It never runs a partner's agents or a model.

const { chromium } = require("/Users/whyiyhw/code/github/rig-zero/node_modules/playwright");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const SERVE = "/tmp/agentic-web-ref/skills/agentify-website/scripts/serve_site.mjs";
const CALLER_PORT = 8140;
const SITES = {
  "review-desk": 8141,
  "forged-desk": 8142,
  recruiter: 8143,
  "closed-desk": 8144,
  "hanging-desk": 8145,
  "no-bridge": 8146,
};
const CLOSED_PORT = 8149;
const site = (name, network) => `http://localhost:${SITES[name]}/${network}`;

// [label, network URL, position, expected tier, expected diagnostics, extra assertion]
const CASES = [
  ["qualified reviewer, toolbox network", site("review-desk", "review_toolbox"), "reviewer", "qualified", [],
    (r) => r.agentWired === "toolbox" && r.checks.some((c) => c.id === "sample:send-back-card" && c.ok)],
  ["qualified reviewer, legacy network", site("review-desk", "review_legacy"), "reviewer", "qualified", ["legacy network (checker differs)"],
    (r) => r.agentWired === "legacy-all" && r.officialCheckerWouldSay.differs === true],
  ["advisory: review shared but wired to no agent", site("review-desk", "review_unwired"), "reviewer", "advisory", ["contract mismatch"],
    (r) => r.agentWired === "toolbox"],
  ["advisory: forged reviewer fails the work sample", site("forged-desk", "forged_desk"), "reviewer", "advisory", ["legacy network (checker differs)", "contract mismatch"],
    (r) => /not the SHA-256/.test(r.checks.find((c) => c.id === "sample:pass-card").detail)],
  ["qualified recruiter, no links.json", site("recruiter", "recruiter_desk"), "recruiter", "qualified", ["legacy network (checker differs)"],
    (r) => r.checks.find((c) => c.id === "links").ok && r.checks.some((c) => c.id === "sample:search" && c.ok)],
  ["advisory: recruiter hired as reviewer", site("recruiter", "recruiter_desk"), "reviewer", "advisory", ["legacy network (checker differs)", "contract mismatch"], null],
  ["advisory: bridge shares nothing with this origin", site("closed-desk", "closed_desk"), "reviewer", "advisory", ["contract mismatch"],
    (r) => r.sharedActions.length === 0 && r.agentWired === "none"],
  ["advisory: MCP tools only", site("closed-desk", "closed_mcp"), "reviewer", "advisory", ["mcp only"], null],
  ["advisory: bridge hangs, timed out", site("hanging-desk", "hanging_desk"), "reviewer", "advisory", ["timed out"],
    (r) => r.totalMs >= 7500 && r.totalMs < 12000],
  ["advisory: no actions.bridge", site("no-bridge", "no_bridge"), "reviewer", "advisory", ["bridge unavailable"], null],
  ["unreachable: network fails validation", site("review-desk", "review_invalid"), "reviewer", "unreachable", [],
    (r) => r.checks.some((c) => c.id === "network-valid" && !c.ok)],
  ["unreachable: unknown network name", site("review-desk", "no_such_net"), "reviewer", "unreachable", [],
    (r) => r.checks.some((c) => c.id === "network-name" && !c.ok)],
  ["unreachable: 404 manifest", `http://localhost:${SITES["review-desk"]}/missing/some_net`, "reviewer", "unreachable", [],
    (r) => r.checks.some((c) => c.id === "manifest" && !c.ok)],
  ["unreachable: nothing listening", `http://localhost:${CLOSED_PORT}/any_net`, "reviewer", "unreachable", [],
    (r) => r.totalMs < 8500],
];

const LIVE = [
  ["QuorumBus as reviewer", "https://marsone507-jpg.github.io/quorumbus/quorum_bus", "reviewer", "advisory", ["legacy network (checker differs)", "contract mismatch"]],
  ["Rayo as recruiter", "https://akshit9162.github.io/rayo/rayo", "recruiter", "qualified", []],
  ["Shutdown Clerk as reviewer", "https://shutdown-clerk.pages.dev/shutdown_clerk", "reviewer", "advisory", ["contract mismatch"]],
];

/**
 * Stages the caller page and the fixture sites, serves them and runs the probes.
 */
class ProbeE2e {
  /**
   * Copy the caller page and every fixture, each with its own copy of runtime/.
   *
   * :return: The staging folder.
   */
  static stage() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contractor-probe-e2e-"));
    const caller = path.join(dir, "caller");
    fs.mkdirSync(caller);
    fs.cpSync(path.join(ROOT, "runtime"), path.join(caller, "runtime"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "contractor-probe.js"), path.join(caller, "contractor-probe.js"));
    fs.writeFileSync(path.join(caller, "index.html"), "<!doctype html><meta charset=\"utf-8\"><title>contractor-probe e2e</title>\n");
    for (const name of Object.keys(SITES)) {
      const target = path.join(dir, name);
      fs.cpSync(path.join(ROOT, "tests", "fixtures", name), target, { recursive: true });
      fs.cpSync(path.join(ROOT, "runtime"), path.join(target, "runtime"), { recursive: true });
    }
    return dir;
  }

  /**
   * Start serve_site.mjs on one folder and wait until it listens.
   *
   * :param folder: The folder to serve.
   * :param port: The port.
   * :param openAs: The host name it prints.
   * :return: A promise of the child process.
   */
  static serve(folder, port, openAs) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVE, folder, "--port", String(port), "--open-as", openAs], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const timer = setTimeout(() => reject(new Error(`serve_site on ${port} did not start: ${output}`)), 5000);
      const onData = (chunk) => {
        output += chunk;
        if (output.includes(`:${port}`)) {
          clearTimeout(timer);
          resolve(child);
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => reject(new Error(`serve_site on ${port} exited with ${code}: ${output}`)));
    });
  }

  /**
   * Run one probe in the page.
   *
   * :param page: The Playwright page, on the caller's origin.
   * :param url: The network URL.
   * :param position: The position.
   * :param extra: More probe options, such as {workSamples: false}.
   * :return: A promise of the report.
   */
  static probe(page, url, position, extra = {}) {
    return page.evaluate(async ([url, position, extra]) => {
      const { ContractorProbe } = await import("/contractor-probe.js");
      return ContractorProbe.probe(url, { position, ...extra });
    }, [url, position, extra]);
  }

  /**
   * Compare a report with what a case expects.
   *
   * :param report: The probe's report.
   * :param tier: The expected tier.
   * :param diagnostics: The expected diagnostics, in order.
   * :param extra: A further check of the report, or null.
   * :return: "" when it matches, otherwise what differs.
   */
  static compare(report, tier, diagnostics, extra) {
    if (report.tier !== tier) {
      return `tier ${report.tier}, expected ${tier} (${report.summary})`;
    }
    if (JSON.stringify(report.diagnostics) !== JSON.stringify(diagnostics)) {
      return `diagnostics ${JSON.stringify(report.diagnostics)}, expected ${JSON.stringify(diagnostics)}`;
    }
    if (extra && !extra(report)) {
      return `extra check failed: ${JSON.stringify(report.checks)}`;
    }
    return "";
  }

  /**
   * Run the fixture cases, and the live cases with --live.
   *
   * :return: A promise of the exit code.
   */
  static async main() {
    const liveIndex = process.argv.indexOf("--live");
    const liveOut = liveIndex > 0 ? process.argv[liveIndex + 1] || "/tmp/w2-e2e/probe-live.json" : null;
    const dir = ProbeE2e.stage();
    const servers = [];
    let browser = null;
    let failures = 0;
    try {
      servers.push(await ProbeE2e.serve(path.join(dir, "caller"), CALLER_PORT, "127.0.0.1"));
      for (const [name, port] of Object.entries(SITES)) {
        servers.push(await ProbeE2e.serve(path.join(dir, name), port, "localhost"));
      }
      browser = await chromium.launch({ channel: "chrome" });
      const page = await (await browser.newContext()).newPage();
      await page.goto(`http://127.0.0.1:${CALLER_PORT}/`);
      for (const [label, url, position, tier, diagnostics, extra] of CASES) {
        const report = await ProbeE2e.probe(page, url, position);
        const problem = ProbeE2e.compare(report, tier, diagnostics, extra);
        failures += problem ? 1 : 0;
        console.log(`${problem ? "FAIL" : "ok  "} ${label}: ${report.tier} ${JSON.stringify(report.diagnostics)} ${report.totalMs} ms${problem ? `\n     ${problem}` : ""}`);
      }
      const frames = await page.evaluate(() => document.querySelectorAll("iframe").length);
      failures += frames ? 1 : 0;
      console.log(`${frames ? "FAIL" : "ok  "} every bridge frame is removed after its probe (${frames} left)`);
      if (liveOut) {
        failures += await ProbeE2e.live(browser, path.join(dir, "caller"), liveOut);
      }
    } finally {
      if (browser) {
        await browser.close();
      }
      for (const child of servers) {
        child.removeAllListeners("exit");
        child.kill();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log(failures ? `FAILED: ${failures}` : "PASS");
    return failures ? 1 : 0;
  }

  /**
   * Probe the real third-party sites from a page on https://fleet.whyiyhw.com and write
   * the reports to a file.
   *
   * :param browser: The browser.
   * :param caller: The staged caller folder.
   * :param out: The file to write.
   * :return: A promise of the number of cases that did not grade as expected.
   */
  static async live(browser, caller, out) {
    const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".json": "application/json" };
    const context = await browser.newContext();
    await context.route("https://fleet.whyiyhw.com/**", (route) => {
      let rel = new URL(route.request().url()).pathname;
      if (rel.endsWith("/")) {
        rel += "index.html";
      }
      const file = path.join(caller, rel);
      if (!file.startsWith(caller + path.sep) || !fs.existsSync(file)) {
        return route.fulfill({ status: 404, body: "" });
      }
      return route.fulfill({ status: 200, body: fs.readFileSync(file), headers: { "content-type": types[path.extname(file)] || "application/octet-stream" } });
    });
    const page = await context.newPage();
    await page.goto("https://fleet.whyiyhw.com/");
    const records = [];
    let failures = 0;
    const runs = [];
    for (const [label, url, position, tier, diagnostics] of LIVE) {
      // The recorded grade uses catalog calls only; the recruiter's work sample runs once more below.
      runs.push([label, url, position, tier, diagnostics, { workSamples: false }]);
    }
    runs.push(["Rayo as recruiter, with the search work sample", LIVE[1][1], "recruiter", "qualified", [], { workSamples: true }]);
    // Our own Review Desk: its golden-card work samples are pure code on the desk's bridge.
    runs.push(["Review Desk as reviewer, with the golden cards", "https://review.whyiyhw.com/review_desk", "reviewer", "qualified", [], { workSamples: true }]);
    for (const [label, url, position, tier, diagnostics, extra] of runs) {
      const report = await ProbeE2e.probe(page, url, position, extra);
      const problem = ProbeE2e.compare(report, tier, diagnostics, null);
      failures += problem ? 1 : 0;
      console.log(`${problem ? "FAIL" : "ok  "} live ${label}: ${report.tier} ${JSON.stringify(report.diagnostics)} ${report.totalMs} ms${problem ? `\n     ${problem}` : ""}`);
      records.push({ label, expected: { tier, diagnostics }, options: extra, callerOrigin: await page.evaluate(() => location.origin), report });
    }
    fs.writeFileSync(out, `${JSON.stringify({ probedAt: new Date().toISOString(), records }, null, 2)}\n`);
    console.log(`live reports written to ${out}`);
    await context.close();
    return failures;
  }
}

ProbeE2e.main().then((code) => {
  process.exitCode = code;
}, (error) => {
  console.error(error);
  process.exitCode = 1;
});
