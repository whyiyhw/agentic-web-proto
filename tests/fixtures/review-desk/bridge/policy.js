// Test fixture: a copy of opc-review-desk/policy.js (ReleasePolicy, version 2026-12-15.2),
// so the fixture reviewer answers exactly as the Review Desk does. Do not edit it here.

// The Review Desk's rules for release cards. Code decides the verdict; the desk's agent
// only explains the findings and suggests a fix. The same module runs in the desk's page,
// in its action bridge (for other sites) and in its tests, so every caller gets the same
// answer for the same card.

/**
 * Review short release cards against fixed, published rules.
 *
 * A card is one line of three parts separated by " | ":
 *   <headline> | Claim: <one claim> | Source: <link or none>
 * for example "Dark mode ships | Claim: pages load 2x faster | Source: none".
 */
export class ReleasePolicy {
  /** The contract callers check before they trust a verdict. */
  static CONTRACT = "opc-release-review/1";

  /** Changes whenever a rule changes, so a verdict names the rules it used. */
  static VERSION = "2026-12-15.2";

  /** A card the desk passes is at most this long. */
  static MAX_CARD = 110;

  /**
   * The longest card the desk reads at all. A card between MAX_CARD and this gets an R2
   * finding to fix; a longer one is refused, since it no longer fits on a consent card.
   */
  static MAX_INPUT = 140;

  /**
   * Numbers and comparisons that need a source. "#1" sits outside the \b group: a word
   * boundary before "#" needs a letter or digit there, so "the #1 editor" never matched.
   */
  static MEASURED_CLAIM = /(\d+(\.\d+)?\s*(%|x\b|×))|#1\b|\b(faster|slower|cheaper|better|best|fastest|cheapest|number one|leading|top)\b/i;

  /** Promises a release note should not make. */
  static PROMISE = /(\bguaranteed?\b|100\s*%|\bnever fails?\b|\balways works?\b|\brisk[- ]free\b|\bzero bugs?\b)/i;

  /** A link: a host with a dot, with or without the scheme and a path. */
  static LINK = /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i;

  static EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

  /** Seven or more digits in a row, allowing spaces, dots and dashes between them. */
  static PHONE = /\+?\d[\d\s.-]{6,}\d/;

  /** A date such as 2026-12-20, which has eight digits but is not a phone number. */
  static ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;

  /**
   * Links, whose digits are not a phone number: any http(s) link, and a link without the
   * scheme when it has a path, as LINK accepts for a source. Its last host label starts
   * with a letter, so "555.010.9999/x" stays a phone number.
   */
  static LINKS = /https?:\/\/\S+|\b[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*\/\S*/gi;

  /**
   * Bring a card to the exact text that is reviewed and hashed. Callers hash the same
   * text, so a page can tell whether a verdict belongs to the card it holds.
   *
   * :param card: The card as written.
   * :return: The card in Unicode NFC, trimmed, with runs of whitespace made one space.
   */
  static normalize(card) {
    return String(card ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
  }

  /**
   * Split a card into its three parts.
   *
   * :param card: The normalized card.
   * :return: The headline, claim and source, each "" when missing, and whether the
   *     "Claim:" and "Source:" labels were there.
   */
  static parse(card) {
    const parts = card.split(" | ");
    const headline = (parts[0] || "").trim();
    const claimPart = parts.find((part) => /^claim:/i.test(part.trim())) || "";
    const sourcePart = parts.find((part) => /^source:/i.test(part.trim())) || "";
    return {
      headline,
      claim: claimPart.replace(/^\s*claim:\s*/i, "").trim(),
      source: sourcePart.replace(/^\s*source:\s*/i, "").trim(),
      hasClaim: Boolean(claimPart),
      hasSource: Boolean(sourcePart),
      partCount: parts.length,
    };
  }

  /**
   * Hash the normalized card.
   *
   * :param text: The normalized card.
   * :return: A promise of the SHA-256 digest as lowercase hex.
   */
  static async sha256(text) {
    const bytes = new TextEncoder().encode(text);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Review one card.
   *
   * :param card: The card text.
   * :return: A promise of {contract, policy_version, verdict, findings, card, card_sha256}.
   *     verdict is "pass" when there are no findings and "send_back" otherwise. Each
   *     finding has a rule id, the part of the card it is about and a message.
   * :raises RangeError: When the card is empty or longer than MAX_INPUT.
   */
  static async review(card) {
    const text = ReleasePolicy.normalize(card);
    if (!text) {
      throw new RangeError("The card is empty.");
    }
    if (text.length > ReleasePolicy.MAX_INPUT) {
      throw new RangeError(`The card is ${text.length} characters; the desk reads at most ${ReleasePolicy.MAX_INPUT}.`);
    }
    const parsed = ReleasePolicy.parse(text);
    const findings = [
      ...ReleasePolicy.checkParts(parsed),
      ...ReleasePolicy.checkLength(text),
      ...ReleasePolicy.checkMeasuredClaim(parsed),
      ...ReleasePolicy.checkPromises(parsed),
      ...ReleasePolicy.checkPersonalData(text),
      ...ReleasePolicy.checkHeadline(parsed),
    ];
    return {
      contract: ReleasePolicy.CONTRACT,
      policy_version: ReleasePolicy.VERSION,
      verdict: findings.length ? "send_back" : "pass",
      findings,
      card: text,
      card_sha256: await ReleasePolicy.sha256(text),
    };
  }

  /** R1: the card has a headline, a claim and a source part. */
  static checkParts(parsed) {
    const findings = [];
    if (!parsed.headline || /^(claim|source):/i.test(parsed.headline)) {
      findings.push(ReleasePolicy.finding("R1", "headline", "Start the card with a headline, before the first \" | \"."));
    }
    if (!parsed.hasClaim || !parsed.claim) {
      findings.push(ReleasePolicy.finding("R1", "claim", "Add one claim as \"Claim: ...\"."));
    }
    if (!parsed.hasSource || !parsed.source) {
      findings.push(ReleasePolicy.finding("R1", "source", "Add \"Source: <link>\", or \"Source: none\" when the claim needs no proof."));
    }
    return findings;
  }

  /** R2: the card fits on a consent card with room for the request around it. */
  static checkLength(text) {
    if (text.length <= ReleasePolicy.MAX_CARD) {
      return [];
    }
    return [ReleasePolicy.finding("R2", "card", `Shorten the card to ${ReleasePolicy.MAX_CARD} characters or fewer; it is ${text.length}.`)];
  }

  /** R3: a number or a comparison comes with a link to its proof. */
  static checkMeasuredClaim(parsed) {
    if (!ReleasePolicy.MEASURED_CLAIM.test(parsed.claim)) {
      return [];
    }
    if (ReleasePolicy.LINK.test(parsed.source)) {
      return [];
    }
    return [ReleasePolicy.finding("R3", "source", "The claim gives a number or a comparison: link to where it was measured, or drop it.")];
  }

  /** R4: no promises the product cannot keep. */
  static checkPromises(parsed) {
    const findings = [];
    for (const [field, value] of [["headline", parsed.headline], ["claim", parsed.claim]]) {
      if (ReleasePolicy.PROMISE.test(value)) {
        findings.push(ReleasePolicy.finding("R4", field, "Remove the promise (such as \"guaranteed\" or \"100%\"); say what was tested instead."));
      }
    }
    return findings;
  }

  /** R5: no email addresses or phone numbers on a public card. */
  static checkPersonalData(text) {
    const withoutLinks = text.replace(/https?:\/\/\S+/gi, "");
    const digitsLeft = text.replace(ReleasePolicy.LINKS, "").replace(ReleasePolicy.ISO_DATE, "");
    if (ReleasePolicy.EMAIL.test(withoutLinks) || ReleasePolicy.PHONE.test(digitsLeft)) {
      return [ReleasePolicy.finding("R5", "card", "Remove the email address or phone number: release cards are public.")];
    }
    return [];
  }

  /** R6: a headline that informs rather than shouts. */
  static checkHeadline(parsed) {
    const letters = parsed.headline.replace(/[^A-Za-z]/g, "");
    const shouting = letters.length >= 4 && letters === letters.toUpperCase();
    if (shouting || /!{2,}/.test(parsed.headline)) {
      return [ReleasePolicy.finding("R6", "headline", "Write the headline in sentence case, without \"!!\".")];
    }
    return [];
  }

  static finding(id, field, message) {
    return { id, field, message };
  }
}
