// Opens the Spec Inspector drawer, the drawer that shows this site's agentic-web
// contract. Load it with:
//   <script type="module" src="inspector.js"></script>
// The page needs the drawer skeleton in index.html: #spec-drawer, #spec-overlay and
// the buttons marked data-spec-open and data-spec-close.
//
// Everything shown in the drawer is fetched live from the files next to this page, so
// the drawer always displays the contract the site actually runs on, never a copy that
// can go stale. All fetched text goes into the page with textContent, so a file that
// somehow carries markup can never run as HTML. The "Positions and contracts" section
// also shows who holds each hired position now, from hiring.js, kept current while the
// drawer is open.
import { Hiring } from "./hiring.js";

/**
 * Opens and fills the Spec Inspector drawer.
 *
 * The drawer is an aside with role="dialog". Opening it moves focus to its title and
 * keeps Tab cycling inside it; closing it puts focus back on the trigger that opened
 * it, in the same spirit as AssistantMount.keepFocusInChat(): focus never falls
 * stranded outside the page's focus ring.
 */
export class SpecInspector {
  /**
   * How long the slide-out transition runs, in milliseconds. The drawer waits this long
   * before it hides itself, so the visitor sees it leave.
   */
  static CLOSE_MS = 300;

  /**
   * The plain words a section shows when its file cannot be fetched. Naming the file
   * and the fix, so the visitor knows the rest of the drawer still works.
   */
  static LOAD_FAILED = "Could not load this file. The drawer reads these files live from the site — serve this folder over HTTP (not file://) and reopen the drawer.";

  /**
   * The drawer, its backdrop and the trigger that opened it, set by start().
   */
  static drawer = null;
  static overlay = null;
  static trigger = null;
  /**
   * The body's overflow before the drawer locked scrolling, restored on close.
   */
  static savedOverflow = "";
  /**
   * File path -> fetched text, so reopening the drawer costs no requests. A failed
   * fetch is not remembered, so the next open tries again.
   */
  static loaded = new Map();
  /**
   * The drawer's hidden status line, which tells screen readers a file was copied or
   * downloaded. Set by addFileTools().
   */
  static toolStatus = null;

  /**
   * Find the drawer and wire its triggers, close button, backdrop and keys.
   *
   * :return: True when the page has the drawer skeleton, false when it does not.
   */
  static start() {
    SpecInspector.drawer = document.querySelector("#spec-drawer");
    SpecInspector.overlay = document.querySelector("#spec-overlay");
    if (!SpecInspector.drawer || !SpecInspector.overlay) {
      return false;
    }
    for (const trigger of document.querySelectorAll("[data-spec-open]")) {
      trigger.addEventListener("click", SpecInspector.open.bind(null, trigger));
    }
    for (const button of document.querySelectorAll("[data-spec-close]")) {
      button.addEventListener("click", SpecInspector.close.bind(null));
    }
    SpecInspector.overlay.addEventListener("click", SpecInspector.close.bind(null));
    document.addEventListener("keydown", SpecInspector.onKeydown);
    SpecInspector.wireTabs();
    SpecInspector.addFileTools();
    document.addEventListener("opc:hiring", SpecInspector.renderPositions);
    return true;
  }

  /**
   * Wire the drawer's section tabs: clicking or pressing Left/Right switches which panel
   * is shown.
   */
  static wireTabs() {
    const tabs = [...SpecInspector.drawer.querySelectorAll("[data-spec-tab]")];
    for (const tab of tabs) {
      tab.addEventListener("click", () => SpecInspector.selectTab(tab.dataset.specTab));
      tab.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
          return;
        }
        event.preventDefault();
        const index = tabs.indexOf(tab);
        const next = tabs[(index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
        SpecInspector.selectTab(next.dataset.specTab);
        next.focus();
      });
    }
  }

  /**
   * Show one tab panel in the drawer and hide the others.
   *
   * :param name: The data-spec-tab value to show.
   */
  static selectTab(name) {
    for (const tab of SpecInspector.drawer.querySelectorAll("[data-spec-tab]")) {
      const active = tab.dataset.specTab === name;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    for (const panel of SpecInspector.drawer.querySelectorAll("[data-spec-panel]")) {
      panel.hidden = panel.dataset.specPanel !== name;
    }
  }

  /**
   * Give every file in the drawer a Copy and a Download button. A section named after its
   * one file gets them beside its title; any other section gets a small row per file,
   * with the file's name. The buttons stay disabled until their file has loaded, and the
   * drawer's Tab trap picks them up like any other button.
   */
  static addFileTools() {
    const status = document.createElement("p");
    status.className = "visually-hidden";
    status.setAttribute("role", "status");
    SpecInspector.drawer.querySelector(".spec-body")?.append(status);
    SpecInspector.toolStatus = status;
    for (const section of SpecInspector.drawer.querySelectorAll(".spec-file")) {
      const pres = [...section.querySelectorAll("pre[data-spec-file]")];
      const title = section.querySelector("h3");
      if (pres.length === 1 && title && title.textContent.trim() === pres[0].dataset.specFile) {
        const head = document.createElement("div");
        head.className = "spec-file-head";
        title.before(head);
        head.append(title, SpecInspector.fileTools(pres[0].dataset.specFile));
        continue;
      }
      for (const pre of pres) {
        const row = document.createElement("div");
        row.className = "spec-file-sub";
        const name = document.createElement("span");
        name.className = "spec-file-name";
        name.textContent = pre.dataset.specFile;
        row.append(name, SpecInspector.fileTools(pre.dataset.specFile));
        pre.before(row);
      }
    }
  }

  /**
   * Build the Copy and Download buttons for one file. Each button's visible word is
   * followed by the file name for screen readers, so the two pairs of buttons in a
   * section are told apart.
   *
   * :param path: The file's path relative to this page.
   * :return: The element holding both buttons.
   */
  static fileTools(path) {
    const tools = document.createElement("div");
    tools.className = "spec-file-tools";
    for (const [word, run] of [["Copy", SpecInspector.copy], ["Download", SpecInspector.download]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "spec-tool";
      button.dataset.specTool = path;
      button.disabled = true;
      const label = document.createElement("span");
      label.className = "spec-tool-label";
      label.textContent = word;
      const name = document.createElement("span");
      name.className = "visually-hidden";
      name.textContent = ` ${path}`;
      button.append(label, name);
      button.addEventListener("click", run.bind(null, path, button));
      tools.append(button);
    }
    return tools;
  }

  /**
   * Turn one file's Copy and Download buttons on once its text has loaded.
   *
   * :param path: The file's path relative to this page.
   */
  static enableTools(path) {
    for (const button of SpecInspector.drawer.querySelectorAll("button[data-spec-tool]")) {
      if (button.dataset.specTool === path) {
        button.disabled = false;
      }
    }
  }

  /**
   * Copy one file's fetched text to the clipboard, and say so on the button for a moment.
   *
   * :param path: The file's path relative to this page.
   * :param button: The Copy button that was pressed.
   */
  static async copy(path, button) {
    const text = SpecInspector.loaded.get(path);
    if (text === undefined) {
      return;
    }
    let copied = true;
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      copied = false;
      console.error(`Could not copy ${path}`, error);
    }
    SpecInspector.flash(button, copied ? "Copied" : "Copy failed", "Copy",
      copied ? `Copied ${path} to the clipboard.` : `Could not copy ${path}. Select the text and copy it instead.`);
  }

  /**
   * Save one file's fetched text under its own file name. No new request is made: the
   * download is built from the text the drawer already shows.
   *
   * :param path: The file's path relative to this page.
   * :param button: The Download button that was pressed.
   */
  static download(path, button) {
    const text = SpecInspector.loaded.get(path);
    if (text === undefined) {
      return;
    }
    const name = path.split("/").pop();
    const type = name.endsWith(".json") ? "application/json" : "text/plain";
    const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    SpecInspector.flash(button, "Saved", "Download", `Downloaded ${name}.`);
  }

  /**
   * Show a short result word on a tool button, then put its own word back, and tell
   * screen readers through the drawer's status line.
   *
   * :param button: The tool button.
   * :param word: The result word, such as "Copied".
   * :param restore: The button's own word.
   * :param message: The sentence for the status line.
   */
  static flash(button, word, restore, message) {
    const label = button.querySelector(".spec-tool-label");
    label.textContent = word;
    button.classList.add("done");
    clearTimeout(button.flashTimer);
    button.flashTimer = setTimeout(() => {
      label.textContent = restore;
      button.classList.remove("done");
    }, 1600);
    if (SpecInspector.toolStatus) {
      SpecInspector.toolStatus.textContent = message;
    }
  }

  /**
   * Slide the drawer in from the right. Unhiding and then adding the open class in the
   * next frame lets the transition run. Focus goes to the drawer's title, which Enter
   * cannot activate, so a stray Enter toggles nothing — the same start as
   * AssistantMount.openDialog().
   *
   * :param trigger: The button that opened the drawer, to receive focus back on close.
   */
  static open(trigger) {
    const drawer = SpecInspector.drawer;
    if (!drawer.hidden) {
      return;
    }
    SpecInspector.trigger = trigger || null;
    SpecInspector.savedOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    drawer.hidden = false;
    SpecInspector.overlay.hidden = false;
    requestAnimationFrame(() => {
      drawer.classList.add("open");
      SpecInspector.overlay.classList.add("open");
    });
    drawer.querySelector(".spec-head h2")?.focus();
    SpecInspector.selectTab("positions");
    SpecInspector.renderPositions();
    SpecInspector.loadFiles();
  }

  /**
   * Fill the "Positions and contracts" section from the hiring state: each position's
   * link slot and the network URL it is bound to now, and the rules version the current
   * Reviewer answered with in its interview. Runs on open and on every hiring change.
   */
  static renderPositions() {
    const bindings = document.querySelector("#spec-bindings");
    if (!bindings) {
      return;
    }
    const rows = [];
    for (const position of Hiring.snapshot().positions) {
      const term = document.createElement("dt");
      term.textContent = `${position.title} · slot "${position.slot}"`;
      const value = document.createElement("dd");
      const contractor = position.contractor;
      if (contractor === null) {
        value.textContent = `Vacant: no URL bound, so no call can go out. Contract ${position.contract}.`;
      } else {
        const url = document.createElement("code");
        url.textContent = contractor.networkUrl;
        value.append(url, ` → ${Hiring.label(contractor)}, ${contractor.tier}. Contract ${position.contract}.`);
      }
      rows.push(term, value);
    }
    bindings.replaceChildren(...rows);
    const version = document.querySelector("#spec-rules-version");
    if (version) {
      const reviewer = Hiring.contractor("reviewer");
      version.textContent = reviewer === null
        ? "None: no Reviewer is hired."
        : reviewer.policyVersion
          ? `${reviewer.policyVersion}, as ${new URL(reviewer.origin).host} answered in its interview. A verdict under other rules does not count.`
          : `None: ${new URL(reviewer.origin).host} is ${reviewer.tier} and gives no verdict this page can check.`;
    }
  }

  /**
   * Slide the drawer out, then hide it when the transition ends. A timeout covers the
   * no-transition case, such as a visitor with reduced motion.
   */
  static close() {
    const drawer = SpecInspector.drawer;
    if (drawer.hidden) {
      return;
    }
    drawer.classList.remove("open");
    SpecInspector.overlay.classList.remove("open");
    const hide = () => {
      drawer.hidden = true;
      SpecInspector.overlay.hidden = true;
    };
    const fallback = setTimeout(hide, SpecInspector.CLOSE_MS);
    drawer.addEventListener("transitionend", () => {
      clearTimeout(fallback);
      hide();
    }, { once: true });
    document.body.style.overflow = SpecInspector.savedOverflow;
    SpecInspector.restoreFocus();
  }

  /**
   * Put focus back on the trigger that opened the drawer. When the trigger has left the
   * page, fall back to the chat input the way site.js's keepFocusInChat() does, so
   * focus never lands on the page body and the next Tab starts from the top.
   */
  static restoreFocus() {
    const trigger = SpecInspector.trigger;
    SpecInspector.trigger = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
      return;
    }
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }

  /**
   * Answer Escape and Tab while the drawer is open. Escape closes it, unless a
   * confirmation dialog from site.js or the runtime is open, because that dialog's own
   * Escape handling must win. Tab cycles inside the drawer, so focus cannot leak to the
   * page behind it.
   *
   * :param event: The keydown event from the document.
   */
  static onKeydown(event) {
    const drawer = SpecInspector.drawer;
    if (drawer.hidden || document.querySelector("body > dialog[open]")) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      SpecInspector.close();
      return;
    }
    if (event.key === "Tab") {
      SpecInspector.trapTab(event);
    }
  }

  /**
   * Keep Tab cycling among the drawer's focusable elements: from the last one, Tab
   * wraps to the first, and Shift+Tab from the first wraps to the last.
   *
   * :param event: The Tab keydown event from the document.
   */
  static trapTab(event) {
    const drawer = SpecInspector.drawer;
    const focusables = [...drawer.querySelectorAll(
      "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])"
    )].filter((element) => !element.closest("[hidden]") && element.getClientRects().length > 0);
    if (!focusables.length) {
      event.preventDefault();
      drawer.querySelector(".spec-head h2")?.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !focusables.includes(active) || !drawer.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !drawer.contains(active)
      || (!focusables.includes(active) && Boolean(last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)))) {
      event.preventDefault();
      first.focus();
    }
  }

  /**
   * Fetch every file a section shows, once. Results are cached for the next open, and
   * each file fills its own pre, so one failure never blanks the others.
   */
  static loadFiles() {
    for (const pre of SpecInspector.drawer.querySelectorAll("pre[data-spec-file]")) {
      const path = pre.dataset.specFile;
      const cached = SpecInspector.loaded.get(path);
      if (cached !== undefined) {
        pre.textContent = cached;
        SpecInspector.enableTools(path);
        continue;
      }
      SpecInspector.fetchFile(pre, path);
    }
  }

  /**
   * Fetch one contract file and put its exact text into its pre. Only a response that
   * says OK counts as loaded; anything else shows the fallback words, and the page
   * keeps working.
   *
   * :param pre: The pre element that shows this file.
   * :param path: The file's path relative to this page.
   */
  static async fetchFile(pre, path) {
    try {
      const response = await fetch(path);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const text = await response.text();
      SpecInspector.loaded.set(path, text);
      pre.textContent = text;
      SpecInspector.enableTools(path);
    } catch (error) {
      console.error(`Could not load ${path} for the Spec Inspector`, error);
      pre.textContent = `${path}: ${SpecInspector.LOAD_FAILED}`;
    }
  }
}

// Wire up only in a browser, mirroring site.js's guard for Node imports.
if (typeof window !== "undefined") {
  SpecInspector.start();
}
