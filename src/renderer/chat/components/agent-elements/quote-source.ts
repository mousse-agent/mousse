import { contextAfter, contextBefore, type QuoteSource } from "../../../../shared/quoteSources";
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

/** Whether `shown`, with `rest` after it in its part, are the quote's words; a quote selected on into the next message opens with a part's last ones. */
function isQuoted(shown: string, quote: string, rest: string): boolean {
  const words = solid(shown);
  return words !== "" && (words === solid(quote) || (!rest.trim() && solid(quote).startsWith(words)));
}

/** The words of `nodes` as one text: a space where one block ends and the next begins, which the nodes have none for. */
function wordsOf(nodes: ReadonlyArray<{ node: Text; text: string }>): string {
  const blockOf = (node: Text) => node.parentElement?.closest("p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th, div");
  return nodes.map(({ node, text }, index) => (index > 0 && blockOf(nodes[index - 1]!.node) !== blockOf(node) ? ` ${text}` : text)).join("");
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
  const before: Array<{ node: Text; text: string }> = [];
  let after: Array<{ node: Text; text: string }> = [];
  for (const node of textNodes(scope)) {
    const selected = range.intersectsNode(node);
    const first = selected && node === range.startContainer ? range.startOffset : 0;
    const last = selected ? (node === range.endContainer ? range.endOffset : node.length) : 0;
    const words = node.data.slice(first, last);
    // White space at the selection's ends is not in the quote, so not in its place either.
    if (words.trim()) {
      if (start < 0) {
        const opens = first + words.length - words.trimStart().length;
        start = length + opens;
        before.push({ node, text: node.data.slice(0, opens) });
      }
      const closes = first + words.trimEnd().length;
      end = length + closes;
      shown += words;
      after = [{ node, text: node.data.slice(closes) }];
    } else (start < 0 ? before : after).push({ node, text: node.data });
    length += node.length;
  }
  const rest = wordsOf(after);
  if (start < 0 || !isQuoted(shown, text, rest)) return undefined;
  const goesOn = solid(shown) !== solid(text);
  return { messageId, part: Number(scope.dataset.partIndex ?? "0"), start, end, before: contextBefore(wordsOf(before)), after: contextAfter(rest), ...(goesOn ? { goesOn } : {}) };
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
  let rest = "";
  for (const node of textNodes(scope)) {
    const first = Math.max(0, source.start - length);
    const last = Math.min(node.length, source.end - length);
    if (last > first) {
      if (shown === "") range.setStart(node, first);
      range.setEnd(node, last);
      shown += node.data.slice(first, last);
    }
    rest += node.data.slice(Math.max(0, source.end - length));
    length += node.length;
  }
  return isQuoted(shown, text, rest) ? range : null;
}
