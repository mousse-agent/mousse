import { markdownWords } from "../../../../../shared/markdownWords";
import { HTML_TAG, isDrawnTag } from "./html-tags";

export { cappedWords } from "../../../../../shared/markdownWords";

const BLOCK_TAG = /^(?:br|hr|p|div|section|details|summary|li|ul|ol|dl|dt|dd|tr|td|th|h[1-6]|blockquote|pre|table)$/i;

/**
 * HTML the chat draws goes, and a block tag leaves a space between the words around it. Other text in angle brackets
 * (`<work of first task>`) stays, as the message shows it.
 */
const withoutTags = (text: string) =>
  text.replace(HTML_TAG, (tag: string, name: string, attributes: string) => (!isDrawnTag(name, attributes) ? tag : BLOCK_TAG.test(name) ? " " : ""));

/** The readable text of a thread's message on one line (`markdownWords`). */
export const markdownPreviewText = (markdown: string, maxChars?: number): string => markdownWords(markdown, { maxChars, withoutTags });
