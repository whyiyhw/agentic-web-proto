// Adapted from examples/guesthouse_agentified/chat-follow.js in cognizant-ai-labs/agentic-web
// (Apache-2.0).

/**
 * Keeps the newest chat message in view while the visitor reads the chat.
 *
 * The chat grows with the page instead of scrolling inside a box, and its message box
 * sits right under the last message. The runtime still scrolls its own message list,
 * which now has nothing to scroll, so this class scrolls the page instead: as a reply
 * grows, the page follows, so the reply and the message box under it stay on screen.
 *
 * It only scrolls when the visitor was already at the end of the chat, or is typing in
 * it. A reply never pulls a visitor away from the page's own forms.
 */
export class ChatFollow {
  /**
   * How far, in pixels, the message box may sit below the bottom of the window and
   * still count as "at the end of the chat".
   */
  static NEAR = 120;

  /**
   * The room, in pixels, left between the message box and the bottom of the window
   * after following a reply.
   */
  static ROOM = 16;

  /**
   * Start following the chat that the runtime mounted in root.
   *
   * :param root: The element the runtime mounted in, such as #agent-app.
   */
  static start(root) {
    const messages = root ? root.querySelector("#ns-msgs") : null;
    const inputBar = root ? root.querySelector(".ns-inputbar") : null;
    if (!messages || !inputBar) {
      return;
    }
    ChatFollow.messages = messages;
    ChatFollow.inputBar = inputBar;
    ChatFollow.atEnd = ChatFollow.isAtEnd();
    window.addEventListener("scroll", ChatFollow.remember, { passive: true });
    window.addEventListener("resize", ChatFollow.remember);
    // Replies stream in as changing text, so watch text as well as new messages.
    const observer = new MutationObserver(ChatFollow.follow);
    observer.observe(messages, { childList: true, subtree: true, characterData: true });
  }

  /**
   * Note whether the visitor is at the end of the chat. Only the visitor scrolls away
   * from the end, so this runs on every scroll.
   */
  static remember() {
    ChatFollow.atEnd = ChatFollow.isAtEnd();
  }

  /**
   * Tell whether the chat is on screen: some of it between its first message and the
   * message box under the last one.
   *
   * :return: True when part of the chat is in the window.
   */
  static chatOnScreen() {
    const top = ChatFollow.messages.getBoundingClientRect().top;
    const bottom = ChatFollow.inputBar.getBoundingClientRect().bottom;
    return top < window.innerHeight && bottom > 0;
  }

  /**
   * Tell how far the message box ends below the bottom of the window, leaving ROOM.
   *
   * :return: The distance in pixels, or a negative number when it is fully on screen.
   */
  static gap() {
    const end = ChatFollow.inputBar.getBoundingClientRect().bottom + ChatFollow.ROOM;
    return end - window.innerHeight;
  }

  /**
   * Tell whether the visitor is reading the end of the chat.
   *
   * :return: True when the chat is on screen and the message box is at most NEAR below
   *   the window.
   */
  static isAtEnd() {
    return ChatFollow.chatOnScreen() && ChatFollow.gap() < ChatFollow.NEAR;
  }

  /**
   * Scroll the page so the message box, under the newest message, is back on screen.
   * This runs when the chat changes, and only when the visitor was at the end or is
   * typing.
   */
  static follow() {
    const typing = ChatFollow.inputBar.contains(document.activeElement);
    if (!ChatFollow.chatOnScreen() || !(ChatFollow.atEnd || typing)) {
      return;
    }
    const gap = ChatFollow.gap();
    if (gap > 0) {
      window.scrollBy(0, gap);
    }
    ChatFollow.atEnd = true;
  }
}
