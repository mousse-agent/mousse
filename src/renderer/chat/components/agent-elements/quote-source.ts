import type { QuoteSource } from "../../../lib/composerQuotes";
import { FIND_SCOPE_SELECTOR, isFindSkipped } from "./find/dom-highlight";

/**
 * Where selected words sit in the message they are in, kept with the quote made of them so that the quote leads back to
 * those very words, however often a chat says them. A place is only taken, and only used again, when the words there are
 * the quote's.
 */

/** The text nodes of one message part, in reading order: what find reads of it. */
function textNodes(scope: Element): Text[] {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
    node instanceof Element && (isFindSkipped(node) || node.matches(FIND_SCOPE_SELECTOR)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  while (walker.nextNode()) if (walker.currentNode instanceof Text) nodes.push(walker.currentNode);
  return nodes;
}

/** Words without white space: a selection has line breaks between blocks that the text nodes do not. */
const solid = (text: string) => text.replace(/\s+/g, "");

/** Whether `shown` (a part's words up to its end, when `toEnd`) are the quote's; one selected on into the next message opens with them. */
function isQuoted(shown: string, quote: string, toEnd: boolean): boolean {
  const words = solid(shown);
  return words !== "" && (words === solid(quote) || (toEnd && solid(quote).startsWith(words)));
}

/** Where `range`, the selection of `text`, is in the message it starts in; undefined outside a message's words. */
export function quoteSourceOf(range: Range, text: string): QuoteSource | undefined {
  const from = range.startContainer;
  const scope = (from instanceof Element ? from : from.parentElement)?.closest<HTMLElement>(FIND_SCOPE_SELECTOR);
  const messageId = scope?.dataset.messageId;
  // A message on its way gets another id once it is sent.
  if (!scope || !messageId || messageId.startsWith("pending:")) return undefined;
  let length = 0;
  let start = -1;
  let end = -1;
  let shown = "";
  for (const node of textNodes(scope)) {
    if (range.intersectsNode(node)) {
      const first = node === range.startContainer ? range.startOffset : 0;
      const last = node === range.endContainer ? range.endOffset : node.length;
      if (last > first) {
        if (start < 0) start = length + first;
        end = length + last;
        shown += node.data.slice(first, last);
      }
    }
    length += node.length;
  }
  if (start < 0 || !isQuoted(shown, text, end === length)) return undefined;
  return { messageId, part: Number(scope.dataset.partIndex ?? "0"), start, end };
}

/** The words of the quote `text` where `source` says they are, in its message drawn under `root`; null when they are not there. */
export function quoteSourceRange(root: Element, source: QuoteSource, text: string): Range | null {
  const scope = Array.from(root.querySelectorAll<HTMLElement>(FIND_SCOPE_SELECTOR)).find(
    (element) => element.dataset.messageId === source.messageId && Number(element.dataset.partIndex ?? "0") === source.part,
  );
  if (!scope) return null;
  const range = document.createRange();
  let length = 0;
  let shown = "";
  for (const node of textNodes(scope)) {
    const first = Math.max(0, source.start - length);
    const last = Math.min(node.length, source.end - length);
    if (last > first) {
      if (shown === "") range.setStart(node, first);
      range.setEnd(node, last);
      shown += node.data.slice(first, last);
    }
    length += node.length;
  }
  return isQuoted(shown, text, source.end === length) ? range : null;
}
