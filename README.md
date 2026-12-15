# OPC Fleet Studio

**Staff a one-person company with other people's agent websites: probe their real tools
before hiring, cap each contractor's calls, and let only verifiable work unlock a release.**

Live at https://fleet.whyiyhw.com. Built for the
[Cognizant Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/) as an
agentic website under the [agentic-web MVP spec](https://github.com/cognizant-ai-labs/agentic-web)
(Profile 0.3), with that project's `agentify-website` skill.

The page is the control desk of a one-person company (OPC). This site keeps three agents of
its own. Two positions, Reviewer and Recruiter, are held by other people's agent websites,
hired by link from the open agentic web. Every agent network, ours and the hired ones, runs
in the visitor's browser. The only server piece is a small proxy that pays for model calls,
with a daily cap.

## How it works

### Positions

| Position | Held by | In the network | Sign-off |
| --- | --- | --- | --- |
| Front desk | this site | `opc_fleet_assistant`, the front agent | — |
| Builder | this site | `release_builder`: drafts each task's release card and saves it on the page | — |
| Publisher | this site | `publisher_agent`: writes a release note from a card that passed | — |
| Reviewer | a hired site (default: [Review Desk](https://review.whyiyhw.com)) | link slot `reviewer` | yes, if the site is qualified |
| Recruiter | a hired site (default: [Rayo](https://akshit9162.github.io/rayo/)) | link slot `recruiter` | no, it only suggests |

The roster on the page (`App.AGENTS` in `script.js`) and the network match one to one:
`scripts/contract-check.mjs` checks that every roster entry names an agent or a link slot,
and that every agent and slot is on the roster.

### The release card

The unit of work a Reviewer checks is a **release card**: one line of at most 110
characters, `Title | Claim: … | Source: link or none`, for example
`Dark mode ships | Claim: pages load 2x faster | Source: none`. The front desk asks the
Reviewer `Review this card: <card>`. That fits in the 140 characters the consent card
shows, so the visitor sees everything the Reviewer receives.

### Hiring and the interview

The hiring board, near the top of the page, has one box per hired position. Each box is
an origin: its border is the boundary between this site and the hired one. It shows the
contractor's domain, tier, budget and tools, plus the candidates. While a call runs, the
line to that box lights up. Every contractor and candidate is named by its host first,
which the browser vouches for; the name its network gives itself comes after, as
"calls itself …", because any site can call itself "Review Desk". A qualified Reviewer's
box says its verdict is fetched by this page straight from its bridge, so no model can
change it; a pass means the card meets the published rules, not that its claim is true.

Before a hire, the page **interviews** the candidate with `contractor-probe.js`:

1. **Static layer.** It reads the candidate's `agent-manifest.json`, network file and
   `links.json` the way the runtime does, and checks CORS, the network name and the
   runtime's own validation. It reads at most 512 KB of each file and at most 100 tools
   entries in the network, so a huge or dense network cannot stall the page. If any of
   this fails, the candidate is **Unreachable** and cannot be hired. A candidate on the
   visitor's own machine (`localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0/8`, `[::1]`,
   `[::]`, or IPv4-mapped loopback) is refused unless the page itself runs there.
2. **Live layer.** It loads the candidate's action bridge in a hidden frame, as the
   runtime does, and asks which actions the bridge really shares with this page's origin.
   Then it applies the runtime's rule for which agents get them, checks the position's
   contract, and runs the contract's fixed work samples (reads only, no model).
   - **Qualified:** the shared actions meet the contract.
   - **Advisory:** the bridge cannot be loaded, times out (8 s), answers with a catalog
     the runtime's registry refuses (the runtime then registers none of it), or shares
     the wrong tools. The diagnostics say which: `bridge unavailable`, `timed out`,
     `contract mismatch` or `mcp only`. An advisory Reviewer can talk but cannot sign off.

   Interviews run one at a time.

Hire, swap and fire are buttons on the board. A hire binds the link slot in page memory
(`engine.top.network.setLink`) and in `localStorage`, as the runtime reads it.
Firing unbinds it in both and removes the origin from the runtime's allowed peers. The
hires, the budgets used and the swap's way back are kept in `sessionStorage`: a reload in
the same tab keeps them, so a reload cannot reset a budget, and a new tab starts from the
default hires. What is read back is checked like a hire, keeps the tier of its last
interview, is bound again and is interviewed again in the background; a verify waits for
that interview. When the
page opens, Review Desk (Reviewer) and Rayo (Recruiter) are already hired and are
interviewed again in the background. The Reviewer box has a one-click "Swap to QuorumBus"
button (which shows the dispatch gate lock, since QuorumBus does not implement
`opc-release-review/1`) and "Swap back".

The Recruiter searches the open agentic web. The front desk passes the network URLs from
its answer to `add_candidates`, which keeps only valid network URLs and lists them on the
board: at most 5 a call. When the list is full (20), the oldest candidate the page did not
list itself, and that nobody holds or is interviewing, makes room. Nobody is hired until the visitor interviews a candidate and presses Hire.

### Budgets

Each site that gets a consent card takes at most **3 calls per visit**, counted per host
in `site.js`'s consent hook. That covers the hired sites and the sites their own networks
call: a hired Reviewer that calls a third site gets the visitor a card for that site too,
and that host has its own budget. The status line names it as "a partner of" the hired
site.

- Only **Allow** costs a call. Decline is free.
- **Always allow** is hidden on the consent card. An "always" answer counts as a single
  allow, so the runtime never stores it and keeps asking.
- A 4th call is refused before any card is shown. The status line above the chat and the
  position's box both say `Budget reached (3/3) — call blocked before consent`.
- A contractor fired or replaced while its card is open is not charged when the visitor
  then presses Allow: the page declines the call and says why.
- `get_hiring_state` returns each contractor's budget and `blocked_this_turn`, the calls
  the page blocked during the current visitor message. The runtime tells the model only
  that the visitor declined, so the front desk reads this to tell a used-up budget from a
  decline. Its own lines also explain the runtime's other non-answers: "The user did not
  link" (the position is vacant: hire on the board) and "Skipped" (the runtime's limit of
  one call per partner per visitor message: ask again in a new message); the template's
  partner rules cover "Error from". For that limit it sends the Reviewer one card per
  message and verifies every card from the page. The template's partner rules stay
  word for word, as the official build checks; a line in the front desk's instructions
  says the hired sites book nothing, so their booking advice does not apply.
- Demo Replay uses no budget. Checking a verdict from the page (below) is not a call to
  the site's agent and uses no budget.

### Verify at home

What a model says a Reviewer decided is only shown, never trusted. The verdict that counts
comes from **this page calling the Reviewer's bridge itself**, with no model.
`verify_release_card` (a page action, and the "Verify with Reviewer" button on each task)
first opens this page's own dialog. The dialog names the Reviewer's origin and shows the
exact card. Only after the visitor confirms does the page call `review_release_card` on
the Reviewer's bridge with `ActionBridgeClient` from `runtime/action-transport.js`. It
stores the verdict, the findings, the card's SHA-256, the rules version and the Reviewer's
origin. A decline returns `cancelled`: nothing is sent and the task's review stays as it
was.

### The dispatch gate

Submitting the demo job is irreversible, so it is gated. The gate opens only when a
**qualified** Reviewer is hired and every task's card has a pass from the page's own call
to that Reviewer. That pass must be for the card as it is now (the Reviewer's
`card_sha256` equals the page's own hash), from the **current** Reviewer's origin, under
its current rules version. Otherwise:

- the Dispatch button is disabled and shows the reason;
- a model's call to `submit_demo_job` opens no dialog and returns
  `{refused: true, reason}`, with the queue unchanged;
- editing `task.review.verdict` in devtools changes nothing, because the gate reads a
  private record of the direct verify;
- swapping the Reviewer voids the old passes until the new one verifies.

Once the gate is open, the visitor confirms the dispatch in the page's dialog. The receipt
names the Reviewer's origin, the rules version and each card's hash.

The work loop is: queue a task → Builder drafts the card → the Reviewer sends it back with
a finding (such as R3: a number needs a source) → Builder adds a source or drops the claim →
the page verifies the pass → the visitor confirms the dispatch. The send-back and the re-review are two visitor
messages, to stay inside the runtime's per-message limits.

## Linked sites

This site calls other agent sites only through its two link slots. `links.json` binds
neither; the hiring board binds them in the visitor's browser.

| Position | Partner | Network URL | What its bridge shares with this site |
| --- | --- | --- | --- |
| Reviewer (default) | Review Desk | `https://review.whyiyhw.com/review_desk` | `review_release_card` (read) |
| Reviewer (candidate) | QuorumBus | `https://marsone507-jpg.github.io/quorumbus/quorum_bus` | `get_bus_state`, `run_adversarial_audit` (no `review_release_card`, so advisory) |
| Recruiter (default) | Rayo | `https://akshit9162.github.io/rayo/rayo` | `search_agentic_web`, `get_network_report`, `get_index_info` (reads) |

- **The consent card** shows the partner's label, its host and the first 140 characters of
  the request, before any contact. The runtime offers **Always allow**, which skips the
  card for that host until the page is reloaded. This site hides that button and counts
  an "always" answer as one allow (see Budgets), so every call gets its own card.
- **A request** to the Reviewer is `Review this card: <card>`, with the card from the page
  word for word. A request to the Recruiter is one short sentence, such as
  `Find agent sites that review release cards.` The front desk is told never to put names,
  emails, phone numbers or booking codes in a request. The runtime does not filter
  requests, so the visitor checks each one on the card.
- **Where it runs.** A partner's network runs in this browser, on this site's router and
  model (the site-paid proxy, or the visitor's own key), and each partner agent stops at
  this site's step limit. It gets only the request text, no chat history, and only the
  actions its own bridge shares with this site's origin. Those actions run on the
  partner's origin. A call costs more than the card's token estimate: the skill's
  `references/linking.md` (line 83) reports about 2,500 tokens for one partner call in a
  test.
- **Writes.** None of these partners shares a write with this site. A partner that did
  would open its own window for the visitor to fill in, and the chat would get only a
  reference.
- **Calling this site.** This site's bridge shares one read, `get_fleet_state`, with
  every origin (`"*"`). Its network URL is `https://fleet.whyiyhw.com/opc_fleet_console`.
- **Two sites on one machine.** To try a partner locally, serve it under another host name,
  so the runtime's key cookie of one site does not reach the other:

  ```shell
  node SKILL_DIR/scripts/serve_site.mjs . --port 8080 --open-as 127.0.0.1
  node SKILL_DIR/scripts/serve_site.mjs ../opc-review-desk --port 8151 --open-as localhost
  ```

  Then paste `http://localhost:8151/review_desk` into the Reviewer box, interview it and
  hire it.

### Why the positions are link slots (a known build warning)

The official build warns about link slots: "link_slots makes the chat ask the visitor for a
URL and allows that origin for the whole page." `linking.md` recommends a fixed partner URL
instead. This site keeps the slots on purpose: a slot is what lets a visitor hire, swap and
fire the site in a position. The risk the warning names is closed in `site.js`:

- only the hiring board binds a slot, after an interview;
- `engine.onLinkRequired` always returns `null`. The chat never asks for a URL, including
  when a hired site's own slot (Rayo's `chosen_agent`) calls back;
- the runtime describes each slot to the model as "If it is not linked yet, ask the
  developer for its nsDeploy site URL". The front desk's instructions override that: never
  ask for a site URL, and send the visitor to the hiring board for a vacant position;
- firing a site removes its origin from the runtime's allowed peers;
- every call still needs the visitor's consent on a card.

`scripts/contract-check.mjs` lists this warning as **known**, with the reason, and does not
fail on it. With `--build`, it fails on any other build warning.

### Known trade-offs

- **Budgets and verdicts go by host.** The runtime names a partner by its host on consent
  cards and in its trace, and the browser's checks (CORS, the bridge's origin) go by origin
  too. So two agent networks on one host share one budget, and a verdict is tied to the
  Reviewer's origin and rules version, not to which network on that origin gave it. Hiring
  two networks from one host into the two positions makes them draw on the same 3 calls.
  We left it this way because the page cannot tell such networks apart any more reliably
  than the runtime does.
- **Firing mid-turn does not cancel an in-flight partner run.** The browser runtime has no
  way to cancel a remote turn once started; firing stops any new consent card from
  charging or firing calls, while an already-running remote network's downstream calls still
  go through their own consent card and budget.
- **Interviews run serially with an 8 s per-layer cap.** One interview has up to four
  timed stages (about 32 s worst-case if a Reviewer's bridge hangs), so an unusually slow
  candidate can delay subsequent background interviews on load.

## The position contracts

A site is hireable into a position when its action bridge shares the position's action
with the hiring page's origin, as a read that runs in a frame (`availability: "bridge"`),
and its network gives that action to an agent.

| Position | Contract | Bridge action | What the interview checks |
| --- | --- | --- | --- |
| Reviewer | `opc-release-review/1` | `review_release_card` | Two fixed work samples, the same two the Review Desk's README lists: `Dark mode ships \| Claim: one switch in settings \| Source: none` must pass, and `Dark mode ships \| Claim: pages load 2x faster \| Source: none` must be sent back with an R3 finding. Each answer must carry the contract name, a `card_sha256` equal to the page's own hash, and a `policy_version`. |
| Recruiter | `agentic-web-search/0` | `search_agentic_web` | The action is shared and wired to an agent. A sample search must return results that each have a `networkUrl`. |

**Reviewer, `opc-release-review/1`.** Input `{card}`, 1 to 140 characters (the Review
Desk sends a card over 110 back under R2). Output
`{contract, verdict: "pass" | "send_back", findings: [{id, field, message}], card_sha256, policy_version}`.
`card_sha256` is the lowercase hex SHA-256 of the card after normalizing: Unicode NFC,
trimmed, runs of whitespace made one space. Review Desk is the reference implementation:
https://review.whyiyhw.com. Its README has the full contract, the rules R1–R6 and the steps
to build your own hireable Reviewer. In short: share a deterministic `review_release_card`
read through your bridge, give it a `policy_version`, list it in `actions.agentTools`, and
give your front agent `website_review_release_card`. Forking the Review Desk does all of
that. No third-party site in the official directory shares `review_release_card` yet, so
Review Desk is the only qualified Reviewer today. QuorumBus is listed as an advisory
candidate: it shares real tools, but not this one.

**Recruiter.** Share a `search_agentic_web` read that takes `{query}` and returns
`{results: [{networkUrl, …}]}`, as [Rayo](https://akshit9162.github.io/rayo/) does. A
Recruiter has no sign-off: its finds only become candidates.

## contractor-probe

`contractor-probe.js` is a browser ES module. It needs nothing beyond `runtime/`.

```js
import { ContractorProbe, POSITIONS } from "./contractor-probe.js";

const report = await ContractorProbe.probe("https://review.whyiyhw.com/review_desk", {
  position: "reviewer",          // a key of POSITIONS: "reviewer" or "recruiter"
});
// report.tier: "qualified" | "advisory" | "unreachable"
// report.diagnostics: why a candidate is advisory, plus "legacy network (checker differs)" (a note only)
// report.checks: [{id, ok, ms, detail}], one per check, with its time
// report.sharedActions, report.wiring: what the bridge shares, and which agent gets it
// report.officialCheckerWouldSay: what check_partner.mjs prints for this network
// report.summary, report.totalMs
```

Options: `timeoutMs` (8000 per layer), `workSamples` (default `true`), and `fetchImpl`,
`enforceCors` and `bridgeClient` for Node and tests. A page can add its own position to
`POSITIONS`, with a contract, an action and work samples.

The Node CLI runs the static layer only. Node cannot load a bridge in a frame, so it cannot
see what a bridge shares. Use it to check whether your own site can be hired:

```shell
node scripts/contractor-probe.mjs <network URL> --origin <caller origin> [--position reviewer|recruiter] [--json]
node scripts/contractor-probe.mjs https://review.whyiyhw.com/review_desk --origin https://fleet.whyiyhw.com --position reviewer
```

It sends the caller's `Origin` and checks `Access-Control-Allow-Origin` itself, because
Node's fetch does not enforce CORS. It prints each check with its time and what the
network's agents could reach. With `--json` it prints the report instead. Its `tier` is
`"unreachable"` when the static layer fails and `null` when it passes, since only the live
layer in a browser grades qualified or advisory; `staticGrade` says `"reachable"` or
`"unreachable"`. Exit code: 0 when the static layer passes, 1 when the candidate is
unreachable, 2 on a bad argument.

**Legacy networks and the official checker.** The static checks follow the official
`check_partner.mjs` (agentify-website skill, Apache-2.0). The two describe one kind of
network differently. In a network built before toolbox agents (a legacy network, with no
toolbox entries), the runtime gives each agent every action the bridge shares
(`runtime/runner.js`, `buildToolTable`). `check_partner.mjs` reads the network file only,
so it lists such an agent with "nothing beyond the partner's own agents". The probe grades
by what the runtime gives and adds the note `legacy network (checker differs)`, which never
changes the tier. In our scan of the official directory on 2026-12-14 (a live probe of all
129 listed sites, called from https://fleet.whyiyhw.com), 81 were legacy networks.

## Demo Replay and kiosk

**▶ Demo Replay** runs the work loop with no API key, in two visitor messages. In the first,
Builder drafts `Dark mode ships | Claim: pages load 2x faster | Source: none` and the
Reviewer sends it back under R3. In the second, the visitor says there is no benchmark, so
Builder drops the claim and saves `Dark mode ships | Claim: one switch in settings | Source: none`,
which passes. Only the model is scripted. Page actions run for real, the Reviewer's verdicts come from Review Desk's real bridge, and the
visitor still allows each consent card and confirms each dialog. Replay replaces `chat` on
the LLM client's prototype. That covers this site's agents and the clients the runtime
builds for hired sites, so no request reaches the model proxy. Turning Replay off restores
the real model, and stops a run that is under way. Replay does not script the Recruiter
branch, because a third-party site's live answers cannot be faked honestly. At the end of
a run, a button puts the Recruiter request in the chat box for a real run.

- `?replay=1` starts Replay on load.
- `?kiosk=1` adds an **Auto-confirm** checkbox for unattended booth demos. It is off by
  default. When ticked, it presses Allow on the hired Reviewer's consent card (matched by
  its exact host) and confirms the page's dialogs during a Replay run. Without `?kiosk=1`
  in the address, the page never shows it.
- A preset queued while Replay is on runs the same loop over every task.

## Run and test locally

With Node 22+ and the agentify-website skill at `SKILL_DIR` (`skills/agentify-website` in the
agentic-web repository):

```shell
# Serve, then open http://127.0.0.1:8080/
node SKILL_DIR/scripts/serve_site.mjs . --port 8080 --open-as 127.0.0.1

# Rebuild the network after editing the .hocon, then check the generated files are current
node SKILL_DIR/scripts/build_network.mjs opc_fleet_console.hocon --manifest agent-manifest.json
node SKILL_DIR/scripts/build_network.mjs opc_fleet_console.hocon --manifest agent-manifest.json --check

# The contract self-check (with --build it also runs the official build and sorts its warnings)
node scripts/contract-check.mjs
node scripts/contract-check.mjs . --build SKILL_DIR/scripts/build_network.mjs

# contractor-probe: unit tests (no browser), and the browser test against local fixture sites
node --test tests/contractor-probe.test.mjs
node tests/contractor-probe.e2e.cjs
```

The browser test needs Playwright and Chrome. `tests/fixtures/` holds small partner sites
for the probe tests; their agent names are test data. `scripts/deploy-pages.sh` deploys
only the browser bundle, from a temp folder, after `contract-check` passes.

Without a key, chat messages and page data go to DeepSeek (`deepseek-flash`) through the
site-paid proxy `https://fleet-llm.whyiyhw.com/v1` (`proxy/`). It allows each IP 30 calls a
minute and the whole site 500 calls a day. With the visitor's own key, they go to the
provider chosen in the settings (BYOK through Otari).

## Files

| Path | What it is |
| --- | --- |
| `index.html`, `styles.css`, `script.js` | The page: hiring board, roster, task queue, dispatch and receipt (`App`) |
| `hiring.js` | Hiring state, budgets, the board and boundary diagram, interviews, link binding |
| `contractor-probe.js`, `scripts/contractor-probe.mjs` | The interview: browser module and Node CLI |
| `site.js` | Mounts the assistant: consent and budgets, the dispatch gate hook, the dialogs |
| `chat-follow.js` | Keeps the newest chat message in view |
| `site-actions.js` | The 10 website actions the assistant can call |
| `replay.js` | Demo Replay and kiosk Auto-confirm |
| `inspector.js` | The Spec drawer, with "Positions and contracts" |
| `opc_fleet_console.hocon` | The network's source |
| `opc_fleet_console.network.json`, `agent-mcp.json`, `.well-known/`, `bridge/action-bridge.html`, `bridge/agent-manifest.json` | Written by the official build; do not edit |
| `bridge/bridge-actions.js` | The read this site shares with other sites |
| `agent-manifest.json`, `links.json` | The public bundle files |
| `runtime/` | The agentify-website browser runtime, copied unchanged |
| `proxy/` | The site-paid model proxy (a Cloudflare Worker) |
| `scripts/contract-check.mjs` | The contract self-check |
| `tests/` | The probe's tests and fixture sites |

## License

This repository's own code is under the MIT License; see `LICENSE`. `runtime/` and the files the build
writes come from
[cognizant-ai-labs/agentic-web](https://github.com/cognizant-ai-labs/agentic-web) under
the Apache License 2.0. These files are adapted from that project (Apache-2.0), as their
headers note:

- `contractor-probe.js` and `scripts/contractor-probe.mjs`, from
  `skills/agentify-website/scripts/check_partner.mjs`;
- `site.js`, from `skills/agentify-website/templates/site.js`;
- `chat-follow.js`, from `examples/guesthouse_agentified/chat-follow.js`.

The fonts are under the SIL Open Font License.
