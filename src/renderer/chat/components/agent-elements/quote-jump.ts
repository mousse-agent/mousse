import type { UIMessage } from "ai";
import { showChatOnly } from "../../../../shared/chatOnly";
import { splitSentQuotes } from "../../../lib/composerQuotes";
import { motionOff, scaleMotionMs } from "../../../lib/motion";
import { SHOWN_MS, SHOWN_STILL_MS } from "../../../components/bots/botMessageJump";
import { isTextPart } from "./utils/assistant-blocks";
import { searchableParts, type FindTurn } from "./find/find-index";
import { collectFindRanges } from "./find/dom-highlight";
import { markdownToSearchBlocks } from "./find/search-text";

/**
 * Taking the reader from a reply's quote to the message it quotes (#2041). A quote carries only its words: a reply to a
 * whole message quotes the message's opening (`replyOpening`, "…" at the end when it goes on), a reply to selected text
 * quotes that text as the page showed it. The message is found by those words, nearest before the message that quotes
 * them. Once shown it blinks twice and fades, as a message a bot chat's quote takes the reader to (botMessageJump.ts);
 * a quote of selected words blinks those words instead, not the message around them.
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
  /**
   * Only the quote's opening lines are in it, at its end: text selected from there on into the messages after it. A
   * message holding the whole quote, in an earlier page of a long thread, comes first.
   */
  partial: boolean;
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
    // Each text part is drawn on its own (`WithSentQuotes`), so each is read on its own.
    const segments = splitSentQuotes(text).filter((segment) => segment.kind === "text");
    const own = segments.map((segment) => segment.text).join("\n\n");
    const drawn = segments.flatMap((segment) => markdownToSearchBlocks(segment.text, { person: true })).join(" ");
    return own.trim() ? { written: loose(own), shown: loose(drawn) } : null;
  }
  // A reply's quote is taken without the fence lines of a `chat-only` block, so it is looked for without them.
  const written = shown
    .map(({ partIndex }) => parts[partIndex])
    .filter(isTextPart)
    .map((part) => showChatOnly(part.text))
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
 * Whether `message` ends with the opening lines of `lines` (at least the first): text selected from there across into
 * the messages after it. A message where the first line goes on with other words is not where the quote began.
 */
function endsWithOpening(message: UIMessage, lines: readonly string[]): { whole: boolean } | null {
  const words = wordsOf(message);
  if (!words) return null;
  for (let count = lines.length - 1; count >= 1; count -= 1) {
    const opening = loose(lines.slice(0, count).join(" "));
    if (words.written.endsWith(opening) || words.shown.endsWith(opening)) {
      return { whole: words.written === opening || words.shown === opening };
    }
  }
  return null;
}

/**
 * The message a quote points to among `turns`: the one with `messageId` when given, else the nearest before `before`
 * (the message that quotes it; from the end when it is not among them) whose words hold the quote. Text selected across
 * messages is in none whole: then the nearest message that ends with the quote's opening lines, as `partial`. Null when
 * no message holds the quote.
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
    return { turnIndex: found.turnIndex, messageId: found.message.id, whole: match(found.message, words)?.whole ?? true, partial: false };
  }
  if (!words.words) return null;
  const at = quote.before ? messages.findIndex((entry) => entry.message.id === quote.before) : -1;
  const end = at < 0 ? messages.length : at;
  for (let index = end - 1; index >= 0; index -= 1) {
    const { turnIndex, message } = messages[index]!;
    const found = match(message, words);
    if (found) return { turnIndex, messageId: message.id, whole: found.whole, partial: false };
  }
  const lines = quote.text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  for (let index = end - 1; index >= 0; index -= 1) {
    const { turnIndex, message } = messages[index]!;
    const found = endsWithOpening(message, lines);
    if (found) return { turnIndex, messageId: message.id, whole: found.whole, partial: true };
  }
  return null;
}

/**
 * One range over the quoted words `ranges` (`quoteRanges`), from the first's start to the last's end, to bring into
 * view; null when there are none.
 */
export function quoteSpan(ranges: readonly Range[]): Range | null {
  const first = ranges[0];
  const last = ranges.at(-1);
  if (!first || !last) return null;
  const span = document.createRange();
  span.setStart(first.startContainer, first.startOffset);
  span.setEnd(last.endContainer, last.endOffset);
  return span;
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

/** The highlight the quoted words are painted with between their two blinks and while they fade (agent-ui.css). */
export const QUOTE_HIGHLIGHT_SOFT_NAME = "mousse-quote-soft";

/**
 * When the quoted words change shade, as parts of the time shown, so they blink twice and fade as a message's
 * `chat-quote-shown` keyframes do (agent-ui.css): a CSS highlight takes no animation, so it is stepped instead.
 */
const WORD_STEPS: ReadonlyArray<{ at: number; name: string }> = [
  { at: 0.17, name: QUOTE_HIGHLIGHT_SOFT_NAME },
  { at: 0.26, name: QUOTE_HIGHLIGHT_NAME },
  { at: 0.72, name: QUOTE_HIGHLIGHT_SOFT_NAME },
];

/** What is lit (the message, else its words), and the timers that step and put it out. */
let lit: { element: HTMLElement | null; timers: number[] } | null = null;

/** Puts out the message or the words lit. */
export function putOutQuoted(): void {
  if (!lit) return;
  for (const timer of lit.timers) window.clearTimeout(timer);
  lit.element?.classList.remove(QUOTE_SHOWN_CLASS);
  if (highlightsSupported()) {
    CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
    CSS.highlights.delete(QUOTE_HIGHLIGHT_SOFT_NAME);
  }
  lit = null;
}

/** Paints the quoted words `ranges` with the highlight `name` alone. */
function paintWords(ranges: readonly Range[], name: string): void {
  CSS.highlights.delete(name === QUOTE_HIGHLIGHT_NAME ? QUOTE_HIGHLIGHT_SOFT_NAME : QUOTE_HIGHLIGHT_NAME);
  CSS.highlights.set(name, new Highlight(...ranges));
}

/**
 * Lights what a quote points to: the quoted words `ranges` when there are any, else `element` (the message shown). It
 * blinks twice and fades; with motion off it stays lit, still, for a moment. Only one of the two is lit, never both:
 * words quoted from a message blink on their own, the message around them stays as it is. Showing a message again
 * restarts it; showing another puts out the one before.
 */
export function showQuoted(element: HTMLElement, ranges: readonly Range[] = []): void {
  putOutQuoted();
  const duration = motionOff() ? SHOWN_STILL_MS : scaleMotionMs(SHOWN_MS);
  if (ranges.length && highlightsSupported()) {
    paintWords(ranges, QUOTE_HIGHLIGHT_NAME);
    const steps = motionOff()
      ? []
      : WORD_STEPS.map(({ at, name }) =>
          // Motion turned off meanwhile (the OS setting, Animation speed): the words keep their shade, still, until they
          // go out.
          window.setTimeout(() => {
            if (!motionOff()) paintWords(ranges, name);
          }, Math.round(duration * at)),
        );
    lit = { element: null, timers: [...steps, window.setTimeout(putOutQuoted, duration)] };
    return;
  }
  // Restarts the animation when the same message is shown twice in a row.
  void element.offsetWidth;
  element.classList.add(QUOTE_SHOWN_CLASS);
  lit = { element, timers: [window.setTimeout(putOutQuoted, duration)] };
}
