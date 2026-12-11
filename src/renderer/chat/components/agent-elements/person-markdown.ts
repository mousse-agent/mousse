import { createContext, useContext, type ReactNode } from "react";
import type { Element, ElementContent, Root } from "hast";
import { findSentChips, type SentChip } from "../../../../shared/inlineAttachments";

/**
 * A person's message is drawn as Markdown, like a reply, but it was typed, not generated: a line someone types
 * casually must not turn into something else. Outside code fences:
 * - a line that is only a list marker (`1.`, `2)`, `*`, `-`, `+`) stays as typed, not an empty list item;
 * - a `---` or `===` line under a line of text stays as typed, and does not make that line a heading.
 * Single line breaks already show as typed (the prose keeps them, see global.css), and raw HTML shows as text
 * (`rawAsText`).
 */
const BARE_LIST_MARKER = /^( {0,3})(\d{1,9}[.)]|[*+-])[ \t]*$/;
const SETEXT_UNDERLINE = /^( {0,3})(=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/**
 * A line that starts a raw HTML block (after a blank line, as an HTML block must): it and the lines up to the next blank
 * one show as typed, where an escape would show its backslash, so none is escaped.
 */
const HTML_START = /^ {0,3}<[A-Za-z!?/]/;
/** Raw HTML that starts a block even right under a line of text: CommonMark's block tags, comments and the like. */
const HTML_INTERRUPTS = /^ {0,3}(?:<!--|<\?|<![A-Za-z]|<!\[CDATA\[|<\/?(?:script|pre|style|textarea|address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$))/i;

const BLANK_LINE = /^\s*$/;

/** What ends a raw HTML block that starts on `line` (CommonMark's HTML block kinds 1 to 7). */
function htmlBlockEnd(line: string): RegExp {
  const start = line.trimStart();
  if (/^<(?:script|pre|style|textarea)(?=[\s>]|$)/i.test(start)) return /<\/(?:script|pre|style|textarea)>/i;
  if (start.startsWith("<!--")) return /-->/;
  if (start.startsWith("<?")) return /\?>/;
  if (start.startsWith("<![CDATA[")) return /\]\]>/;
  if (/^<![A-Za-z]/.test(start)) return />/;
  return BLANK_LINE;
}

export function guardCasualMarkdown(text: string): string {
  if (!/^ {0,3}(?:\d{1,9}[.)]|[*+=-])/m.test(text)) return text;
  const lines = text.split("\n");
  let fence: string | null = null;
  // In a raw HTML block: what ends it (a blank line, or the closing marker of a script, comment and the like).
  let html: RegExp | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    if (!html && !fence && HTML_START.test(line) && (i === 0 || !lines[i - 1]!.trim() || HTML_INTERRUPTS.test(line))) html = htmlBlockEnd(line);
    if (html) {
      const blankEnds = html === BLANK_LINE;
      if (html.test(line)) html = null;
      if (!blankEnds || html) continue;
    }
    const open = FENCE.exec(line);
    if (fence) {
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && !line.slice(open[0].length).trim()) fence = null;
      continue;
    }
    if (open) {
      fence = open[1]!;
      continue;
    }
    const bare = BARE_LIST_MARKER.exec(line);
    if (bare) {
      // `1.` becomes `1\.`, `*` becomes `\*`: the same characters on the page, read as text.
      const marker = bare[2]!;
      const escaped = /\d/.test(marker) ? `${marker.slice(0, -1)}\\${marker.slice(-1)}` : `\\${marker}`;
      lines[i] = `${bare[1]}${escaped}${lines[i]!.slice(bare[1]!.length + marker.length)}`;
      continue;
    }
    const underline = SETEXT_UNDERLINE.exec(line);
    const previous = i > 0 ? lines[i - 1]!.trim() : "";
    if (underline && previous) lines[i] = `${underline[1]}\\${lines[i]!.slice(underline[1]!.length)}`;
  }
  return lines.join("\n");
}

type RawNode = { type: "raw"; value: string };

/** Every piece of raw HTML in the message becomes its text, so a typed `<b>` or `<script>` shows as written. */
function rawToText(node: { children?: unknown[] }): void {
  if (!node.children) return;
  node.children = node.children.map((child) => {
    const item = child as { type: string; value?: string; children?: unknown[] };
    if (item.type === "raw") return { type: "text", value: (item as RawNode).value };
    rawToText(item);
    return child;
  });
}
export const rawAsText = () => rawToText;

/** The element a sent chip (`[image 1: shot.png]`) becomes; the caller's component draws it (`SentChipElement`). */
export const SENT_CHIP_TAG = "mousse-sent-chip";
const NO_CHIPS_INSIDE = new Set(["pre", "code", "a"]);

function markChipsIn(node: Root | Element): void {
  node.children = (node.children as ElementContent[]).flatMap((child): ElementContent[] => {
    if (child.type === "element") {
      if (!NO_CHIPS_INSIDE.has(child.tagName)) markChipsIn(child);
      return [child];
    }
    if (child.type !== "text") return [child];
    const chips = findSentChips(child.value);
    if (!chips.length) return [child];
    const out: ElementContent[] = [];
    let from = 0;
    for (const chip of chips) {
      if (chip.index > from) out.push({ type: "text", value: child.value.slice(from, chip.index) });
      out.push({
        type: "element",
        tagName: SENT_CHIP_TAG,
        properties: { kind: chip.kind, name: chip.name, written: child.value.slice(chip.index, chip.index + chip.length), ...(chip.image ? { image: chip.image } : {}) },
        children: [],
      });
      from = chip.index + chip.length;
    }
    if (from < child.value.length) out.push({ type: "text", value: child.value.slice(from) });
    return out;
  }) as typeof node.children;
}

/**
 * Each bracket in the text that could name one of the message's attachments (`shared/inlineAttachments.ts`) becomes a
 * `mousse-sent-chip` element, after the sanitizer. Whether it names one is for its component to say; one that names
 * none shows as written. Never inside code or a link.
 */
export const markSentChips = () => markChipsIn;

/** A sent chip as `markSentChips` found it. */
export type SentChipFound = SentChip & { written: string };

/**
 * How the message being drawn shows a sent chip: its chip, or null for a bracket that names none of its attachments
 * (shown as written). Absent: every bracket shows as written.
 */
export const SentChipContext = createContext<((chip: SentChipFound) => ReactNode | null) | null>(null);

/** The `mousse-sent-chip` element: the message's chip for it, else the bracket as written. */
export function SentChipElement(props: { kind?: unknown; name?: unknown; image?: unknown; written?: unknown }): ReactNode {
  const render = useContext(SentChipContext);
  const written = typeof props.written === "string" ? props.written : "";
  if (!render || typeof props.kind !== "string" || typeof props.name !== "string") return written;
  const image = Number(props.image);
  const chip: SentChipFound = { kind: props.kind as SentChip["kind"], name: props.name, written, ...(Number.isFinite(image) && image > 0 ? { image } : {}) };
  return render(chip) ?? written;
}
