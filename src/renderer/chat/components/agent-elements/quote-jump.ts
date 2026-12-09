import type { UIMessage } from "ai";
import { splitSentMessage } from "../../../lib/composerQuotes";
import { motionOff, scaleMotionMs } from "../../../lib/motion";
import { SHOWN_MS, SHOWN_STILL_MS } from "../../../components/bots/botMessageJump";
import { isTextPart } from "./utils/assistant-blocks";
import { searchableParts, type FindTurn } from "./find/find-index";
import { collectFindRanges } from "./find/dom-highlight";
import { promptDisplayText } from "./prompt-links";

/**
 * Taking the reader from a reply's quote to the message it quotes (#2041). A quote carries only its words: a reply to a
 * whole message quotes the message's opening (`replyOpening`, "…" at the end when it goes on), a reply to selected text
 * quotes that text as the page showed it. The message is found by those words, nearest before the message that quotes
 * them. Once shown it blinks twice and fades, as a message a bot chat's quote takes the reader to (botMessageJump.ts),
 * and the quoted words in it light up for the same time.
 */

/** The class on the message shown: it blinks twice, stays lit and fades (agent-ui.css). */
export const QUOTE_SHOWN_CLASS = "is-quote-shown";
/** The highlight the quoted words are painted with while their message is shown (agent-ui.css). */
export const QUOTE_HIGHLIGHT_NAME = "mousse-quote";

export type QuotedMessage = {
  /** The index of its turn among the turns given. */
  turnIndex: number;
  messageId: string;
  /** The quote is the message's opening (a reply to the whole message): the message is shown, no words in it. */
  whole: boolean;
};

/** Words compared loosely: every run of white space as one space, letter case ignored. */
function loose(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** The quoted words, without the "…" a reply's opening ends with when the message goes on. */
function quotedWords(text: string): { words: string; cut: boolean } {
  const trimmed = text.trim();
  const cut = trimmed.endsWith("…");
  return { words: loose(cut ? trimmed.slice(0, -1) : trimmed), cut };
}

/**
 * A message's words to look in: as written (a reply's opening quotes that) and as shown (selected text quotes that).
 * A sent message's own quotes are left out, so a reply that quoted the same words is not taken for their source.
 */
function wordsOf(message: UIMessage): { written: string; shown: string } | null {
  const shown = searchableParts(message);
  if (!shown.length) return null;
  const parts = message.parts ?? [];
  if (message.role === "user") {
    const text = parts.filter(isTextPart).map((part) => part.text).join("");
    const own = splitSentMessage(text)
      .filter((segment) => segment.kind === "text")
      .map((segment) => segment.text)
      .join("\n\n");
    return own.trim() ? { written: loose(own), shown: loose(promptDisplayText(own)) } : null;
  }
  const written = shown
    .map(({ partIndex }) => parts[partIndex])
    .filter(isTextPart)
    .map((part) => part.text)
    .join("\n\n");
  return { written: loose(written), shown: loose(shown.flatMap((part) => part.blocks).join(" ")) };
}

/** Whether `message` holds `quote`'s words; `whole` when they are its opening. Null when it does not. */
function match(message: UIMessage, quote: { words: string; cut: boolean }): { whole: boolean } | null {
  const words = wordsOf(message);
  if (!words) return null;
  const opening = quote.cut ? words.written.startsWith(quote.words) : words.written === quote.words || words.shown === quote.words;
  if (opening) return { whole: true };
  return words.written.includes(quote.words) || words.shown.includes(quote.words) ? { whole: false } : null;
}

/**
 * The message a quote points to among `turns`: the one with `messageId` when given, else the nearest before `before`
 * (the message that quotes it; from the end when it is not among them) whose words hold the quote. Text selected across
 * messages is in none whole: then the message its first line is in. Null when no message holds the quote.
 */
export function findQuotedMessage(
  turns: readonly FindTurn[],
  quote: { text: string; messageId?: string; before?: string },
): QuotedMessage | null {
  const messages: Array<{ turnIndex: number; message: UIMessage }> = [];
  turns.forEach((turn, turnIndex) => {
    if (turn.userMsg) messages.push({ turnIndex, message: turn.userMsg });
    for (const message of turn.assistantMsgs) messages.push({ turnIndex, message });
  });
  const words = quotedWords(quote.text);
  if (quote.messageId) {
    const found = messages.find((entry) => entry.message.id === quote.messageId);
    if (!found) return null;
    return { turnIndex: found.turnIndex, messageId: found.message.id, whole: match(found.message, words)?.whole ?? true };
  }
  if (!words.words) return null;
  const at = quote.before ? messages.findIndex((entry) => entry.message.id === quote.before) : -1;
  const end = at < 0 ? messages.length : at;
  const firstLine = quote.text.trim().split("\n")[0]!;
  const tries = firstLine.trim() === quote.text.trim() ? [words] : [words, { words: loose(firstLine), cut: false }];
  for (const attempt of tries) {
    if (!attempt.words) continue;
    for (let index = end - 1; index >= 0; index -= 1) {
      const { turnIndex, message } = messages[index]!;
      const found = match(message, attempt);
      if (found) return { turnIndex, messageId: message.id, whole: found.whole };
    }
  }
  return null;
}

/**
 * The quoted words in the shown text of message `messageId` under `root`: each line of the quote where it is next found
 * after the line before it. A line not there is skipped; a quote pill of the message itself is not read.
 */
export function quoteRanges(root: Element, messageId: string, text: string): Range[] {
  const ranges: Range[] = [];
  for (const line of text.split("\n")) {
    const words = line.replace(/\s+/g, " ").trim();
    if (!words) continue;
    const previous = ranges.at(-1);
    const found = collectFindRanges(root, words).find(
      (occurrence) =>
        occurrence.messageId === messageId &&
        !elementOf(occurrence.range.startContainer)?.closest(".sent-quote-pill") &&
        (!previous || occurrence.range.compareBoundaryPoints(Range.END_TO_START, previous) >= 0),
    );
    if (found) ranges.push(found.range);
  }
  return ranges;
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/** The message lit, and the timer that puts it out. */
let lit: { element: HTMLElement; timer: number } | null = null;

/** Puts out the message lit and its words. */
function putOut(): void {
  if (!lit) return;
  window.clearTimeout(lit.timer);
  lit.element.classList.remove(QUOTE_SHOWN_CLASS);
  if (highlightsSupported()) CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
  lit = null;
}

/**
 * Lights `element` (the message shown) and the quoted words `ranges` in it: it blinks twice and fades; with motion off
 * it stays lit, still, for a moment. Showing a message again restarts it; showing another puts out the one before.
 */
export function showQuoted(element: HTMLElement, ranges: readonly Range[] = []): void {
  putOut();
  // Restarts the animation when the same message is shown twice in a row.
  void element.offsetWidth;
  element.classList.add(QUOTE_SHOWN_CLASS);
  if (ranges.length && highlightsSupported()) CSS.highlights.set(QUOTE_HIGHLIGHT_NAME, new Highlight(...ranges));
  lit = { element, timer: window.setTimeout(putOut, motionOff() ? SHOWN_STILL_MS : scaleMotionMs(SHOWN_MS)) };
}
