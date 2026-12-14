#!/usr/bin/env node
/**
 * contract-check.mjs — agentic-web MVP Profile 0.3 local contract self-check.
 *
 * An independent pre-flight for the official validator (released at the deadline).
 * Zero dependencies: node:fs / node:path only (runs on node >= 18, written for 22).
 *
 * What it verifies, in order:
 *   1. agent-manifest.json          shape: brand, networks[], llm_router, allowed_peers,
 *                                   peer_policy, optional agent_mcp/theme/linking/deployment,
 *                                   actions {version, module, agentTools, bridge}
 *   2. actions artifacts            module exists and exports registerActions (static text
 *                                   check — the script never executes site code), each
 *                                   agentTool is registered by name, bridge html exists
 *   3. <network>.network.json       Neuro SAN resolved JSON: metadata.description,
 *                                   metadata.sample_queries, llm_config.model_name,
 *                                   max_steps, tools[] with agent/toolbox entries;
 *                                   every agent ref resolves (website_* -> agentTools,
 *                                   link slots -> link_slots, used by some agent,
 *                                   others -> agent entries or external URLs)
 *   4. cross-file consistency       network name vs hocon file name, manifest
 *                                   sample_queries vs network metadata.sample_queries,
 *                                   agent_mcp / linking / nsdeploy* / links.json agree
 *   5. security red line            public JSON/hocon must not carry sk- keys, Bearer
 *                                   tokens or secret-like keys. Prompt text is public by
 *                                   design; a literal "password" in prose is a warning,
 *                                   not a failure.
 *   6. roster vs network            every App.AGENTS entry in script.js names an agent or
 *                                   a link slot of the network, and every agent and slot
 *                                   is on the roster: no more, no fewer. Read as text,
 *                                   like the actions module: no site code runs.
 *                                   Copy that counts website actions ("N website
 *                                   actions" in README.md and index.html) must match
 *                                   actions.agentTools.
 *   7. official build (optional)    with --build, runs the official build_network.mjs
 *                                   --check and sorts its WARNING lines: the known ones
 *                                   (KNOWN_BUILD_WARNINGS) are reported, any other fails.
 *
 * Known warnings are trade-offs the site makes on purpose. They are listed with the
 * reason, counted apart, and never fail the run. Without --build, the link slot warning
 * the build would print is still listed, from the network file.
 *
 * Usage:   node scripts/contract-check.mjs [siteDir] [--build <build_network.mjs>]
 *          (siteDir defaults to the current directory; AGENTIFY_BUILD may name the build)
 * Exit:    0 = every check passed, 1 = at least one failed. Warnings never flip exit.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const cliArgs = process.argv.slice(2);
const buildFlag = cliArgs.indexOf("--build");
const buildScript = buildFlag >= 0 ? cliArgs[buildFlag + 1] : process.env.AGENTIFY_BUILD;
if (buildFlag >= 0) cliArgs.splice(buildFlag, 2);
if (buildFlag >= 0 && !buildScript) {
  console.error("contract-check: --build needs the path of build_network.mjs");
  process.exit(1);
}

const siteDir = resolve(cliArgs[0] ?? ".");
if (!existsSync(siteDir) || !statSync(siteDir).isDirectory()) {
  console.error(`contract-check: site directory not found: ${siteDir}`);
  process.exit(1);
}

/**
 * The official build's warnings this site keeps on purpose, each with the reason. Any
 * other build warning fails the check.
 */
const KNOWN_BUILD_WARNINGS = [
  {
    id: "link-slots",
    match: /^WARNING: link_slots\b/,
    why: "the hired positions (Reviewer, Recruiter) are link slots so a visitor can hire, swap and fire "
      + "the site in each one at run time. The risk the build names is closed in site.js: the slots are bound "
      + "only by the hiring board after an interview, and engine.onLinkRequired always returns null, so the "
      + "chat never asks the visitor for a URL.",
  },
];

/**
 * Where the roster lives: App.AGENTS in script.js. Each entry's network field names an
 * agent or a link slot of the network.
 */
const ROSTER_SOURCE = "script.js";

const rel = (abs) => relative(siteDir, abs).split("\\").join("/") || ".";

// ---------------------------------------------------------------------------
// Result collection
// ---------------------------------------------------------------------------

const results = [];
let passed = 0;
let failed = 0;
let warned = 0;
let knownCount = 0;

const pass = (name, detail = "") => { results.push({ ok: true, name, detail }); passed++; };
const fail = (name, detail = "") => { results.push({ ok: false, name, detail }); failed++; };
const warn = (name, detail = "") => { results.push({ warn: true, name, detail }); warned++; };
const known = (name, detail = "") => { results.push({ known: true, name, detail }); knownCount++; };
const note = (name, detail = "") => { results.push({ note: true, name, detail }); };
const section = (title) => { results.push({ section: true, name: title }); };

const report = (ok, name, detail = "") => (ok ? pass : fail)(name, detail);

// ---------------------------------------------------------------------------
// Small helpers (zero-dep)
// ---------------------------------------------------------------------------

const isStr = (v) => typeof v === "string";
const nonEmpty = (v) => isStr(v) && v.trim().length > 0;
const isArr = Array.isArray;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isBool = (v) => typeof v === "boolean";
const isHttpUrl = (v) => {
  if (!isStr(v)) return false;
  try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; }
  catch { return false; }
};

/** Order-insensitive deep equality (objects: key order ignored; arrays: order matters). */
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function readText(absPath) {
  return readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
}

/** Parse a JSON file; on failure record a fail and return null. */
function loadJson(label, absPath, checkName = `${label} exists and parses as JSON`) {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    fail(checkName, `missing file: ${label}`);
    return null;
  }
  try {
    return JSON.parse(readText(absPath));
  } catch (e) {
    fail(checkName, `invalid JSON: ${e.message}`);
    return null;
  }
}

/** Must-have key: non-empty string. Records pass/fail, returns the value or null. */
function requireStr(obj, key, label, sink = {}) {
  const v = obj?.[key];
  const ok = nonEmpty(v);
  report(ok, `${label}: "${key}" is a non-empty string`,
    ok ? String(v).length > 60 ? String(v).slice(0, 57) + "..." : String(v) : `got ${v === undefined ? "missing" : JSON.stringify(v)}`);
  if (ok) sink[key] = v;
  return ok ? v : null;
}

// ---------------------------------------------------------------------------
// Section 1: agent-manifest.json
// ---------------------------------------------------------------------------

section("agent-manifest.json");

const manifestPath = resolve(siteDir, "agent-manifest.json");
const manifest = loadJson("agent-manifest.json", manifestPath);

const networkNames = new Set();        // name -> true
const declaredFrontMan = new Map();    // name -> front_man
const agentTools = new Set();          // from actions.agentTools
const networkTargets = [];             // [{name, frontMan, hoconRef}]

if (manifest === null) {
  fail("manifest shape checkable", "agent-manifest.json missing or unparsable; skipping manifest-dependent checks");
} else if (!isObj(manifest)) {
  fail("manifest is a JSON object", `got ${typeof manifest}`);
} else {
  // brand
  report(nonEmpty(manifest.brand), "brand is a non-empty string", String(manifest.brand ?? ""));

  // networks[]
  if (!isArr(manifest.networks) || manifest.networks.length === 0) {
    fail("networks is a non-empty array", `got ${manifest.networks === undefined ? "missing" : isArr(manifest.networks) ? "empty array" : typeof manifest.networks}`);
  } else {
    pass("networks is a non-empty array", `${manifest.networks.length} network(s)`);
    manifest.networks.forEach((net, i) => {
      const label = `networks[${i}]`;
      if (!isObj(net)) {
        fail(`${label} is an object`, `got ${typeof net}`);
        return;
      }
      const name = requireStr(net, "name", label);
      const frontMan = requireStr(net, "front_man", label);
      const hoconRef = requireStr(net, "hocon", label);
      if (name) {
        networkNames.add(name);
        if (frontMan) declaredFrontMan.set(name, frontMan);
      }
      if (name && hoconRef) networkTargets.push({ name, hoconRef });

      // optional per-network fields
      if (net.description !== undefined) {
        report(nonEmpty(net.description), `${label}: description is a non-empty string (optional field)`);
      }
      if (net.tags !== undefined) {
        report(isArr(net.tags) && net.tags.every(isStr), `${label}: tags is an array of strings (optional field)`);
      }
      if (net.sample_queries !== undefined) {
        report(isArr(net.sample_queries) && net.sample_queries.every(nonEmpty),
          `${label}: sample_queries is an array of strings (optional field)`);
      }
    });
  }

  // llm_router
  const lr = manifest.llm_router;
  if (!isObj(lr)) {
    fail("llm_router is an object", `got ${lr === undefined ? "missing" : typeof lr}`);
  } else {
    report(nonEmpty(lr.base_url) && isHttpUrl(lr.base_url), "llm_router.base_url is an http(s) URL", String(lr.base_url ?? ""));
    if (lr.byok_router !== undefined) {
      report(isHttpUrl(lr.byok_router), "llm_router.byok_router is an http(s) URL (optional field)", String(lr.byok_router));
    }
    report(isBool(lr.mock), "llm_router.mock is a boolean", String(lr.mock));
    if (lr.publisher_funded !== undefined) {
      report(isBool(lr.publisher_funded), "llm_router.publisher_funded is a boolean (optional field)", String(lr.publisher_funded));
    } else {
      warn("llm_router.publisher_funded absent", "listed in the MVP profile field set but missing here; treated as optional so the site can pass");
    }
  }

  // allowed_peers / peer_policy
  report(isArr(manifest.allowed_peers), "allowed_peers is an array",
    `${manifest.allowed_peers?.length ?? "-"} entries`);
  const pp = manifest.peer_policy;
  if (!isObj(pp)) {
    fail("peer_policy is an object", `got ${pp === undefined ? "missing" : typeof pp}`);
  } else {
    report(nonEmpty(pp.mode), "peer_policy.mode is a non-empty string", String(pp.mode ?? ""));
    report(isArr(pp.deny_origins), "peer_policy.deny_origins is an array", `${pp.deny_origins?.length ?? "-"} entries`);
    report(nonEmpty(pp.note), "peer_policy.note is a non-empty string");
  }

  // optional: agent_mcp
  if (manifest.agent_mcp !== undefined) {
    const am = manifest.agent_mcp;
    if (!isObj(am)) {
      fail("agent_mcp is an object (optional field)", `got ${typeof am}`);
    } else {
      report(nonEmpty(am.protocol), "agent_mcp.protocol is a non-empty string (optional field)", String(am.protocol ?? ""));
      const okNet = nonEmpty(am.network) && networkNames.has(am.network);
      report(okNet, "agent_mcp.network names a manifest network (optional field)", String(am.network ?? ""));
      if (okNet && am.front_man !== undefined) {
        report(am.front_man === declaredFrontMan.get(am.network),
          "agent_mcp.front_man matches the network's declared front_man", String(am.front_man));
      }
      if (am.available !== undefined) report(isBool(am.available), "agent_mcp.available is a boolean (optional field)", String(am.available));
    }
  }

  // optional: theme
  if (manifest.theme !== undefined) {
    report(isObj(manifest.theme), "theme is an object (optional field)");
    if (isObj(manifest.theme) && manifest.theme.primary !== undefined) {
      report(nonEmpty(manifest.theme.primary), "theme.primary is a non-empty string (optional field)", String(manifest.theme.primary));
    }
  }

  // optional: linking
  if (manifest.linking !== undefined) {
    const lk = manifest.linking;
    if (!isObj(lk)) {
      fail("linking is an object (optional field)", `got ${typeof lk}`);
    } else {
      report(nonEmpty(lk.protocol), "linking.protocol is a non-empty string (optional field)", String(lk.protocol ?? ""));
      report(isArr(lk.exports), "linking.exports is an array (optional field)", `${lk.exports?.length ?? "-"} entries`);
      if (isArr(lk.exports)) {
        lk.exports.forEach((ex, i) => {
          if (!isObj(ex)) { fail(`linking.exports[${i}] is an object`, `got ${typeof ex}`); return; }
          const okNet = nonEmpty(ex.network) && networkNames.has(ex.network);
          report(okNet, `linking.exports[${i}].network names a manifest network`, String(ex.network ?? ""));
          report(nonEmpty(ex.front_man), `linking.exports[${i}].front_man is a non-empty string`, String(ex.front_man ?? ""));
        });
      }
      report(isArr(lk.imports), "linking.imports is an array (optional field)", `${lk.imports?.length ?? "-"} entries`);
    }
  }

  // optional: deployment
  if (manifest.deployment !== undefined) {
    report(isObj(manifest.deployment), "deployment is an object (optional field)");
  }

  // actions
  const act = manifest.actions;
  if (!isObj(act)) {
    fail("actions is an object", `got ${act === undefined ? "missing" : typeof act}`);
  } else {
    report(typeof act.version === "number", "actions.version is a number", String(act.version));
    report(nonEmpty(act.module), 'actions.module is a non-empty string', String(act.module ?? ""));
    if (!isArr(act.agentTools) || !act.agentTools.every(isStr)) {
      fail("actions.agentTools is an array of strings", `got ${act.agentTools === undefined ? "missing" : typeof act.agentTools}`);
    } else {
      act.agentTools.forEach(agentTools.add, agentTools);
      pass("actions.agentTools is an array of strings", `${act.agentTools.length} tool(s)`);
      if (act.agentTools.length === 0) warn("actions.agentTools is empty", "no model-facing site actions; module would be pointless");
    }
    report(nonEmpty(act.bridge), "actions.bridge is a non-empty string", String(act.bridge ?? ""));
  }
}

// ---------------------------------------------------------------------------
// Section 2: actions artifacts
// ---------------------------------------------------------------------------

section("actions artifacts");

if (manifest?.actions && nonEmpty(manifest.actions.module)) {
  const modulePath = resolve(siteDir, manifest.actions.module);
  if (!existsSync(modulePath) || !statSync(modulePath).isFile()) {
    fail("actions.module exists", `missing file: ${manifest.actions.module}`);
  } else {
    pass("actions.module exists", rel(modulePath));
    const src = readText(modulePath);
    const exportsRegister =
      /export\s+(?:async\s+)?function\s+registerActions\b/.test(src) ||
      /export\s+const\s+registerActions\b/.test(src) ||
      /export\s*\{[^}]*\bregisterActions\b[^}]*\}/.test(src);
    report(exportsRegister, "actions.module exports registerActions",
      "static text check (script never executes site code)");
    // every agentTool must be registered by its literal action name
    if (agentTools.size > 0) {
      let allFound = true;
      const missing = [];
      for (const tool of agentTools) {
        const re = new RegExp(`(?:name|["'])\\s*[:=]?\\s*["']${escapeRe(tool)}["']`);
        if (!re.test(src)) { allFound = false; missing.push(tool); }
      }
      report(allFound, "every agentTool appears as a registered action name in the module",
        allFound ? [...agentTools].join(", ") : `not found in module source: ${missing.join(", ")}`);
    }
  }
}

if (manifest?.actions && nonEmpty(manifest.actions.bridge)) {
  const bridgePath = resolve(siteDir, manifest.actions.bridge);
  const ok = existsSync(bridgePath) && statSync(bridgePath).isFile()
    && /\.html?$/i.test(basename(bridgePath));
  report(ok, "actions.bridge exists and is an html file", ok ? rel(bridgePath) : `missing: ${manifest.actions.bridge}`);
}

// ---------------------------------------------------------------------------
// Section 3: network definition files
// ---------------------------------------------------------------------------

section("network definitions");

const securityScanFiles = []; // {label, absPath}
const networkMembers = { agents: new Set(), slots: new Set() }; // over every network, for section 6
const hoconSources = []; // {name, absPath}, for section 7

// The manifest usually points at the resolved `<name>.network.json`; some sites
// point at the `<name>.hocon` source. For a .hocon target we fall back to the
// sibling .network.json (what the official build generates and deploys), since
// the browser HOCON subset (comments, triple-quoted strings) is not plain JSON.
function resolveNetworkTarget(hoconRef) {
  const direct = resolve(siteDir, hoconRef);
  if (existsSync(direct) && statSync(direct).isFile()) {
    return { path: direct, kind: /\.hocon$/i.test(direct) ? "hocon" : "json", via: "manifest hocon field" };
  }
  if (/\.hocon$/i.test(direct)) {
    const sibling = direct.replace(/\.hocon$/i, ".network.json");
    if (existsSync(sibling) && statSync(sibling).isFile()) {
      return { path: sibling, kind: "json", via: `sibling of ${basename(direct)} (manifest points at the hocon source)` };
    }
  }
  return null;
}

for (const target of networkTargets) {
  const resolved = resolveNetworkTarget(target.hoconRef);
  if (!resolved) {
    fail(`network "${target.name}" definition file exists`, `manifest hocon field: ${target.hoconRef} (no sibling .network.json either)`);
    continue;
  }
  pass(`network "${target.name}" definition file exists`, `${rel(resolved.path)} (${resolved.via})`);

  // hocon file name consistency: basename must start with "<name>."
  const fileStemOk = basename(resolved.path).startsWith(`${target.name}.`);
  report(fileStemOk, `network "${target.name}" name matches definition file name`,
    fileStemOk ? basename(resolved.path) : `${basename(resolved.path)} does not start with "${target.name}."`);

  securityScanFiles.push({ label: rel(resolved.path), absPath: resolved.path });

  // the hocon source, when present next to the resolved json, is scanned too
  const hoconSource = resolved.path.replace(/\.network\.json$/i, ".hocon");
  if (resolved.kind === "json" && existsSync(hoconSource)) {
    securityScanFiles.push({ label: rel(hoconSource), absPath: hoconSource });
    hoconSources.push({ name: target.name, absPath: hoconSource });
    pass(`hocon source present for "${target.name}"`, `${rel(hoconSource)} (scanned for secrets; deep checks run on the resolved json)`);
  }

  if (resolved.kind !== "json") {
    warn(`network "${target.name}" deep shape checks skipped`, "manifest points at a .hocon source; zero-dep HOCON parsing is out of scope");
    continue;
  }

  let net;
  try {
    net = JSON.parse(readText(resolved.path));
  } catch (e) {
    fail(`network "${target.name}" parses as JSON`, e.message);
    continue;
  }
  pass(`network "${target.name}" parses as JSON`);

  if (!isObj(net)) {
    fail(`network "${target.name}" is a JSON object`, `got ${typeof net}`);
    continue;
  }

  // metadata
  const meta = net.metadata;
  if (!isObj(meta)) {
    fail(`network "${target.name}" metadata is an object`, `got ${meta === undefined ? "missing" : typeof meta}`);
  } else {
    report(nonEmpty(meta.description), `network "${target.name}" metadata.description is a non-empty string`);
    const okQ = isArr(meta.sample_queries) && meta.sample_queries.length > 0 && meta.sample_queries.every(nonEmpty);
    report(okQ, `network "${target.name}" metadata.sample_queries is a non-empty array of strings`,
      okQ ? `${meta.sample_queries.length} queries` : `got ${meta.sample_queries === undefined ? "missing" : typeof meta.sample_queries}`);

    // manifest sample_queries must equal the network's (official build checks; independent re-check)
    const manifestNet = manifest.networks?.find((n) => n?.name === target.name);
    if (manifestNet?.sample_queries !== undefined) {
      const same = deepEqual(manifestNet.sample_queries, meta.sample_queries);
      report(same, `network "${target.name}" sample_queries match manifest sample_queries`,
        same ? `${meta.sample_queries.length} queries, order and content identical`
             : "differ (order or content); the official build compares these");
    } else {
      warn(`network "${target.name}" manifest sample_queries absent`,
        "manifest entry has no sample_queries to compare against");
    }
  }

  // llm_config.model_name
  const modelName = net.llm_config?.model_name;
  report(nonEmpty(modelName), `network "${target.name}" llm_config.model_name is a non-empty string`, String(modelName ?? ""));

  // max_steps
  report(Number.isInteger(net.max_steps) && net.max_steps > 0,
    `network "${target.name}" max_steps is a positive integer`, String(net.max_steps));

  // tools[]
  const tools = net.tools;
  if (!isArr(tools) || tools.length === 0) {
    fail(`network "${target.name}" tools is a non-empty array`, `got ${tools === undefined ? "missing" : isArr(tools) ? "empty" : typeof tools}`);
    continue;
  }
  pass(`network "${target.name}" tools is a non-empty array`, `${tools.length} entries`);

  const toolNames = new Set();
  const agentEntries = [];
  const toolboxEntries = [];
  let everyNamed = true;
  for (const entry of tools) {
    if (!isObj(entry) || !nonEmpty(entry.name)) { everyNamed = false; continue; }
    toolNames.add(entry.name);
    if (entry.function !== undefined) agentEntries.push(entry);
    else if (entry.toolbox !== undefined) toolboxEntries.push(entry);
  }
  report(everyNamed, `network "${target.name}" every tool entry has a name`);
  agentEntries.forEach((agent) => networkMembers.agents.add(agent.name));

  // agent entries: name, function.description, function.parameters, instructions, tools[]
  let agentsOk = true;
  const agentProblems = [];
  for (const agent of agentEntries) {
    const who = `agent "${agent.name}"`;
    const problems = [];
    if (!isObj(agent.function)) problems.push("function is not an object");
    else {
      if (!nonEmpty(agent.function.description)) problems.push("function.description missing/empty");
      if (!isObj(agent.function.parameters)) problems.push("function.parameters missing/not an object");
      else if (agent.function.parameters.type !== undefined && agent.function.parameters.type !== "object") {
        problems.push(`function.parameters.type is "${agent.function.parameters.type}", expected "object"`);
      }
    }
    if (!nonEmpty(agent.instructions)) problems.push("instructions missing/empty");
    if (!isArr(agent.tools) || !agent.tools.every(isStr)) problems.push("tools is not an array of strings");
    if (problems.length > 0) { agentsOk = false; agentProblems.push(`${who}: ${problems.join("; ")}`); }
  }
  report(agentsOk, `network "${target.name}" agent entries have function.description, function.parameters, instructions, tools[]`,
    agentsOk ? `${agentEntries.length} agent(s)` : agentProblems.join(" | "));

  // front man declared in the manifest must exist in the network
  const frontMan = declaredFrontMan.get(target.name);
  report(frontMan !== undefined && toolNames.has(frontMan),
    `network "${target.name}" front man "${frontMan ?? ""}" is a tool entry`,
    frontMan === undefined ? "manifest entry declares no front_man" : frontMan);

  // reference resolution: website_* -> agentTools; http(s)|/ -> external; a declared
  // link slot -> bound at runtime (the hiring board binds it); else agent entry
  const refProblems = [];
  const websiteRefs = new Set();
  const linkSlots = new Set(isObj(net.link_slots) ? Object.keys(net.link_slots) : []);
  const usedSlots = new Set();
  for (const agent of agentEntries) {
    for (const ref of isArr(agent.tools) ? agent.tools : []) {
      if (linkSlots.has(ref)) {
        usedSlots.add(ref);
      } else if (ref.startsWith("website_")) {
        websiteRefs.add(ref);
        if (!agentTools.has(ref.slice("website_".length))) {
          refProblems.push(`${agent.name} references "${ref}" but it is absent from actions.agentTools`);
        }
      } else if (ref.startsWith("http://") || ref.startsWith("https://") || ref.startsWith("/")) {
        // external agent / MCP reference; resolvable only with the peer online
      } else if (!toolNames.has(ref)) {
        refProblems.push(`${agent.name} references missing tool "${ref}"`);
      }
    }
  }
  for (const entry of toolboxEntries) {
    if (isStr(entry.toolbox) && entry.toolbox.startsWith("website_")) {
      websiteRefs.add(entry.toolbox);
      if (!agentTools.has(entry.toolbox.slice("website_".length))) {
        refProblems.push(`toolbox entry "${entry.name}" maps to absent agentTools action "${entry.toolbox.slice("website_".length)}"`);
      }
    }
  }
  report(refProblems.length === 0, `network "${target.name}" website_* actions all appear in actions.agentTools`,
    refProblems.length === 0
      ? `${websiteRefs.size} website_* reference(s) resolved`
      : refProblems.join(" | "));
  linkSlots.forEach((slot) => networkMembers.slots.add(slot));
  if (linkSlots.size > 0) {
    const unused = [...linkSlots].filter((slot) => !usedSlots.has(slot));
    report(unused.length === 0, `network "${target.name}" every link slot is in some agent's tools`,
      unused.length === 0 ? [...linkSlots].join(", ") : `unused: ${unused.join(", ")}`);
    const slotWarning = KNOWN_BUILD_WARNINGS.find((w) => w.id === "link-slots");
    known(`network "${target.name}" link slots (${[...linkSlots].join(", ")}): the official build warns`, slotWarning.why);
  }
}

// ---------------------------------------------------------------------------
// Section 4: links.json and .well-known discovery
// ---------------------------------------------------------------------------

section("links.json / .well-known discovery");

const links = loadJson("links.json", resolve(siteDir, "links.json"));
if (links !== null && isObj(links)) {
  report(links.version === 1, "links.json version is 1", String(links.version));
  if (!isObj(links.networks)) {
    fail("links.json networks is an object", `got ${links.networks === undefined ? "missing" : typeof links.networks}`);
  } else {
    const linkKeys = new Set(Object.keys(links.networks));
    const missing = [...networkNames].filter((n) => !linkKeys.has(n));
    const extra = [...linkKeys].filter((n) => !networkNames.has(n));
    report(missing.length === 0, "links.json covers every manifest network",
      missing.length === 0 ? [...linkKeys].join(", ") || "(empty)" : `missing: ${missing.join(", ")}`);
    if (extra.length > 0) warn("links.json has networks not in the manifest", extra.join(", "));
  }
}

const nsdeploy = loadJson(".well-known/nsdeploy.json", resolve(siteDir, ".well-known", "nsdeploy.json"));
if (nsdeploy !== null && isObj(nsdeploy)) {
  report(nonEmpty(nsdeploy.protocol) && nsdeploy.protocol.startsWith("nsdeploy"),
    ".well-known/nsdeploy.json protocol is an nsdeploy protocol", String(nsdeploy.protocol ?? ""));
  // Shape A: linking document (protocol nsdeploy-link/v1 with exports[]).
  // Shape B: plain discovery metadata (protocol + network + front_man).
  if (isArr(nsdeploy.exports)) {
    let ok = true;
    nsdeploy.exports.forEach((ex, i) => {
      if (!isObj(ex) || !nonEmpty(ex.network) || !networkNames.has(ex.network)) {
        ok = false; fail(`nsdeploy.json exports[${i}].network names a manifest network`, String(ex?.network ?? ""));
      } else if (!nonEmpty(ex.front_man)) {
        ok = false; fail(`nsdeploy.json exports[${i}].front_man is a non-empty string`, "");
      }
    });
    if (ok) pass("nsdeploy.json exports name manifest networks with front men", `${nsdeploy.exports.length} export(s)`);
    // cross-check against manifest.linking when both exist
    if (manifest?.linking?.exports !== undefined) {
      report(deepEqual(manifest.linking.exports, nsdeploy.exports),
        "nsdeploy.json exports match manifest.linking.exports",
        deepEqual(manifest.linking.exports, nsdeploy.exports) ? "identical" : "differ between the two files");
    }
  } else if (nonEmpty(nsdeploy.network) && nonEmpty(nsdeploy.front_man)) {
    report(networkNames.has(nsdeploy.network), "nsdeploy.json network names a manifest network", String(nsdeploy.network));
    report(nsdeploy.front_man === declaredFrontMan.get(nsdeploy.network),
      "nsdeploy.json front_man matches the network's declared front_man", String(nsdeploy.front_man));
  } else {
    fail(".well-known/nsdeploy.json carries discovery metadata",
      "expected exports[] (linking document) or network+front_man (discovery metadata)");
  }
}

const nsdeployAgent = loadJson(".well-known/nsdeploy-agent.json", resolve(siteDir, ".well-known", "nsdeploy-agent.json"));
if (nsdeployAgent !== null && isObj(nsdeployAgent)) {
  report(nonEmpty(nsdeployAgent.protocol) && nsdeployAgent.protocol.startsWith("nsdeploy"),
    ".well-known/nsdeploy-agent.json protocol is an nsdeploy protocol", String(nsdeployAgent.protocol ?? ""));
  const okNet = nonEmpty(nsdeployAgent.network) && networkNames.has(nsdeployAgent.network);
  report(okNet, "nsdeploy-agent.json network names a manifest network", String(nsdeployAgent.network ?? ""));
  if (okNet) {
    report(nsdeployAgent.front_man === declaredFrontMan.get(nsdeployAgent.network),
      "nsdeploy-agent.json front_man matches the network's declared front_man", String(nsdeployAgent.front_man ?? ""));
  } else {
    report(nonEmpty(nsdeployAgent.front_man), "nsdeploy-agent.json front_man is a non-empty string", String(nsdeployAgent.front_man ?? ""));
  }
  if (nsdeployAgent.available !== undefined) {
    report(isBool(nsdeployAgent.available), "nsdeploy-agent.json available is a boolean", String(nsdeployAgent.available));
  }
  // cross-check against manifest.agent_mcp when both exist
  if (manifest?.agent_mcp !== undefined && isObj(manifest.agent_mcp)) {
    report(nsdeployAgent.network === manifest.agent_mcp.network && nsdeployAgent.front_man === manifest.agent_mcp.front_man,
      "nsdeploy-agent.json agrees with manifest.agent_mcp",
      nsdeployAgent.network === manifest.agent_mcp.network && nsdeployAgent.front_man === manifest.agent_mcp.front_man
        ? "same network and front_man" : `nsdeploy-agent(${nsdeployAgent.network}/${nsdeployAgent.front_man}) vs manifest(${manifest.agent_mcp.network}/${manifest.agent_mcp.front_man})`);
  }
}

// optional public files that mirror contract data
for (const [label, path] of [["agent-mcp.json", "agent-mcp.json"], ["bridge/agent-manifest.json", "bridge/agent-manifest.json"]]) {
  const abs = resolve(siteDir, path);
  if (existsSync(abs)) {
    securityScanFiles.push({ label, absPath: abs });
    const json = loadJson(label, abs, `${label} parses as JSON (optional public file)`);
    if (json !== null && isObj(json)) {
      if (nonEmpty(json.network) && networkNames.size > 0 && !networkNames.has(json.network)) {
        fail(`${label} network names a manifest network`, String(json.network));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Section 5: security red line on every public contract file
// ---------------------------------------------------------------------------

section("security red line (public JSON/hocon)");

securityScanFiles.push({ label: "agent-manifest.json", absPath: manifestPath });
if (existsSync(resolve(siteDir, "links.json"))) securityScanFiles.push({ label: "links.json", absPath: resolve(siteDir, "links.json") });
securityScanFiles.push({ label: ".well-known/nsdeploy.json", absPath: resolve(siteDir, ".well-known", "nsdeploy.json") });
securityScanFiles.push({ label: ".well-known/nsdeploy-agent.json", absPath: resolve(siteDir, ".well-known", "nsdeploy-agent.json") });

const seenScan = new Set();
const SECRET_KEY_RE = /(?:^|["'\s,{}[\]])(?:password|passwd|pwd|api[_-]?key|apikey|secret|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|credential)s?\s*[:=]\s*["'\S]/i;
const PROSE_PASSWORD_RE = /password/i;
const SK_KEY_RE = /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{12,}/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i;

/** Walk parsed JSON and flag secret-like object keys (structural, order-safe). */
function findSecretKeys(node, path, hits) {
  if (isArr(node)) { node.forEach((v, i) => findSecretKeys(v, `${path}[${i}]`, hits)); return; }
  if (!isObj(node)) return;
  for (const [k, v] of Object.entries(node)) {
    if (/password|passwd|pwd|api[_-]?key|apikey|secret|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|credential/i.test(k)) {
      hits.push(`${path}.${k}`);
    }
    findSecretKeys(v, `${path}.${k}`, hits);
  }
}

for (const { label, absPath } of securityScanFiles) {
  if (seenScan.has(absPath) || !existsSync(absPath)) continue;
  seenScan.add(absPath);
  let text;
  try { text = readText(absPath); } catch { continue; }
  const lines = text.split(/\r?\n/);

  const badLines = [];
  const proseLines = [];
  lines.forEach((line, i) => {
    if (SK_KEY_RE.test(line) || BEARER_RE.test(line) || SECRET_KEY_RE.test(line)) badLines.push(i + 1);
    else if (PROSE_PASSWORD_RE.test(line)) proseLines.push(i + 1);
  });

  // structural pass over parsed JSON (when it parses) for key names
  const keyHits = [];
  try { findSecretKeys(JSON.parse(text), "$", keyHits); } catch { /* hocon or broken json: raw scan above still applied */ }

  if (badLines.length === 0 && keyHits.length === 0) {
    pass(`${label}: no sk- keys, Bearer tokens or secret-like keys`);
  } else {
    fail(`${label}: no sk- keys, Bearer tokens or secret-like keys`,
      [...badLines.map((l) => `line ${l}`), ...keyHits.map((k) => `key ${k}`)].join(", "));
  }
  if (proseLines.length > 0) {
    warn(`${label}: literal "password" in prompt text (line${proseLines.length > 1 ? `s ${proseLines[0]}-${proseLines.at(-1)}` : ` ${proseLines[0]}`})`,
      "prompt prose is public by design; flagged for human eyes only, not a red-line failure");
  }
}

// ---------------------------------------------------------------------------
// Section 6: the roster on the page vs the network
// ---------------------------------------------------------------------------

section("roster and copy vs network");

/**
 * Read App.AGENTS from the page's source as text: the array literal after
 * "static AGENTS =", each top-level {...} entry in it, and each entry's id, network and
 * hired fields. Brackets inside strings are skipped. The browser module is never run.
 *
 * :param src: The text of script.js.
 * :return: [{id, network, hired}], or null when the array is not found or not closed.
 */
function readRoster(src) {
  const start = src.search(/static\s+AGENTS\s*=\s*\[/);
  if (start < 0) return null;
  const entries = [];
  let depth = 0;
  let quote = null;
  let entryStart = -1;
  for (let i = src.indexOf("[", start); i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "[" || ch === "{") {
      if (depth === 1 && ch === "{") entryStart = i;
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 1 && ch === "}") entries.push(src.slice(entryStart, i + 1));
      if (depth === 0) {
        const field = (entry, key) => entry.match(new RegExp(`(?:^|[{,\\n])\\s*${key}\\s*:\\s*(?:"([^"]*)"|'([^']*)'|(true|false))`));
        return entries.map((entry) => {
          const id = field(entry, "id");
          const net = field(entry, "network");
          const hired = field(entry, "hired");
          return {
            id: id ? id[1] ?? id[2] : null,
            network: net ? net[1] ?? net[2] : null,
            hired: hired ? hired[3] === "true" : null,
          };
        });
      }
    }
  }
  return null;
}

const rosterPath = resolve(siteDir, ROSTER_SOURCE);
if (!existsSync(rosterPath)) {
  warn(`roster source ${ROSTER_SOURCE} absent`, "no App.AGENTS to compare with the network");
} else {
  const roster = readRoster(readText(rosterPath));
  if (roster === null || roster.length === 0) {
    fail(`${ROSTER_SOURCE} declares App.AGENTS`, "no static AGENTS = [...] array found");
  } else {
    const noNetwork = roster.filter((r) => !r.id || !r.network);
    report(noNetwork.length === 0, `every App.AGENTS entry has an id and a network field`,
      noNetwork.length === 0 ? `${roster.length} entries` : `missing in: ${noNetwork.map((r) => r.id ?? "?").join(", ")}`);
    const members = new Set([...networkMembers.agents, ...networkMembers.slots]);
    const names = roster.map((r) => r.network).filter(Boolean);
    const unknown = names.filter((n) => !members.has(n));
    const offRoster = [...members].filter((m) => !names.includes(m));
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    const same = unknown.length === 0 && offRoster.length === 0 && twice.length === 0;
    report(same, "roster matches the network: one App.AGENTS entry per agent and link slot, no more, no fewer",
      same
        ? roster.map((r) => `${r.id}→${r.network}`).join(", ")
        : [unknown.length ? `on the roster, not in the network: ${unknown.join(", ")}` : "",
           offRoster.length ? `in the network, not on the roster: ${offRoster.join(", ")}` : "",
           twice.length ? `named twice: ${twice.join(", ")}` : ""].filter(Boolean).join(" | "));
    const wrongKind = roster.filter((r) => r.network && members.has(r.network)
      && r.hired !== networkMembers.slots.has(r.network));
    report(wrongKind.length === 0, "hired positions are link slots; this site's own staff are agents",
      wrongKind.length === 0
        ? `slots: ${roster.filter((r) => r.hired).map((r) => r.id).join(", ")}`
        : wrongKind.map((r) => `${r.id} (hired: ${r.hired}, ${networkMembers.slots.has(r.network) ? "slot" : "agent"})`).join(", "));
  }
}

// Copy that counts the website actions must say as many as actions.agentTools lists.
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const countClaims = [];
for (const file of ["README.md", "index.html"]) {
  const abs = resolve(siteDir, file);
  if (!existsSync(abs)) continue;
  for (const m of readText(abs).matchAll(/\b(\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:website|page|site)\s+actions\b/gi)) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS.indexOf(m[1].toLowerCase());
    countClaims.push({ file, text: m[0], n });
  }
}
if (agentTools.size > 0) {
  const wrong = countClaims.filter((c) => c.n !== agentTools.size);
  report(wrong.length === 0, "copy that counts website actions matches actions.agentTools",
    wrong.length === 0
      ? `${agentTools.size} actions; ${countClaims.length ? countClaims.map((c) => `${c.file}: "${c.text}"`).join(", ") : "no count in README.md or index.html"}`
      : wrong.map((c) => `${c.file}: "${c.text}"`).join(", "));
}

// ---------------------------------------------------------------------------
// Section 7: the official build, when --build names it
// ---------------------------------------------------------------------------

section("official build --check (optional)");

if (!buildScript) {
  note("official build not run", "pass --build <SKILL_DIR>/scripts/build_network.mjs to run it and sort its warnings");
} else if (!existsSync(resolve(buildScript))) {
  fail("official build script exists", `missing: ${buildScript}`);
} else {
  for (const { name, absPath } of hoconSources) {
    const run = spawnSync(process.execPath,
      [resolve(buildScript), absPath, "--manifest", manifestPath, "--check"],
      { cwd: siteDir, encoding: "utf8" });
    const lines = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.split(/\r?\n/);
    report(run.status === 0, `official build --check passes for "${name}"`,
      run.status === 0 ? "generated files are up to date" : lines.filter((l) => /ERROR|FAIL|stale|out of date/i.test(l)).join(" | ") || `exit ${run.status}`);
    const warnings = lines.filter((l) => l.startsWith("WARNING:"));
    const unknownWarnings = [];
    for (const line of warnings) {
      const match = KNOWN_BUILD_WARNINGS.find((w) => w.match.test(line));
      if (match) known(`official build warning "${match.id}" for "${name}"`, line.slice("WARNING: ".length));
      else unknownWarnings.push(line);
    }
    report(unknownWarnings.length === 0, `official build prints only known warnings for "${name}"`,
      unknownWarnings.length === 0 ? `${warnings.length} warning(s), all known` : unknownWarnings.join(" | "));
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

const width = Math.max(...results.filter((r) => !r.section).map((r) => r.name.length)) + 2;
console.log("─".repeat(72));
for (const r of results) {
  if (r.section) { console.log(`\n== ${r.name} ==\n`); continue; }
  const mark = r.note ? "·" : r.known ? "◇" : r.warn ? "⚠" : r.ok ? "✓" : "✗";
  const detail = r.detail ? ` — ${r.detail}` : "";
  console.log(`${mark} ${r.name.padEnd(width)}${detail}`);
}
console.log("─".repeat(72));
if (warned > 0) {
  console.log(`warnings (${warned}, informational only):`);
  for (const r of results.filter((r) => r.warn)) console.log(`  ⚠ ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
if (knownCount > 0) {
  console.log(`known warnings (${knownCount}, kept on purpose, never a failure):`);
  for (const r of results.filter((r) => r.known)) console.log(`  ◇ ${r.name}`);
}
console.log(`\nPASS ${passed} checks / FAILED ${failed} / KNOWN ${knownCount}`);
process.exit(failed > 0 ? 1 : 0);
