// Opens the Spec Inspector drawer, the drawer that shows this site's agentic-web
// contract. Load it with:
//   <script type="module" src="inspector.js"></script>
// The page needs the drawer skeleton in index.html: #spec-drawer, #spec-overlay and
// the buttons marked data-spec-open and data-spec-close.
//
// Everything shown in the drawer is fetched live from the files next to this page, so
// the drawer always displays the contract the site actually runs on, never a copy that
// can go stale. All fetched text goes into the page with textContent, so a file that
// somehow carries markup can never run as HTML.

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
    return true;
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
    SpecInspector.loadFiles();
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
    const focusables = [...SpecInspector.drawer.querySelectorAll(
      "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])"
    )];
    if (!focusables.length) {
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !SpecInspector.drawer.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !SpecInspector.drawer.contains(active))) {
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
