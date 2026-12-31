import { createContext, useContext, useLayoutEffect, useMemo } from "react";
import { showChatOnly } from "../../../../shared/chatOnly";
import { Markdown, type MarkdownProps } from "./markdown";
import { usePacedText } from "./reply-pacing";
import { useReplyPacing } from "../../../lib/replyPacingSetting";

/** Told when a reply's text first has words on screen, before they are painted. The turn's live row stands for them until then. */
export const FirstWordsContext = createContext<(() => void) | undefined>(undefined);

type PacedProps = Omit<MarkdownProps, "content"> & {
  /** Show only finished blocks, paced (reply-pacing.ts). */
  paced: boolean;
};

/**
 * Pacing between a reply's text and its Markdown, for any source of the text: the text as it is
 * now goes in, the part to show goes to Markdown. A reveal re-renders this and its Markdown only.
 * LiveMarkdown feeds it a reply's live streamed text.
 */
export function PacedText({ text, paced, ...props }: PacedProps & { text: string }) {
  const enabled = useReplyPacing();
  // Paced as the paragraphs it is drawn as, not as lines of code.
  const drawn = useMemo(() => showChatOnly(text, { live: props.streaming }), [text, props.streaming]);
  const shown = usePacedText(drawn, paced && enabled);
  const onFirstWords = useContext(FirstWordsContext);
  const shows = Boolean(shown);
  useLayoutEffect(() => {
    if (shows) onFirstWords?.();
  }, [shows, onFirstWords]);
  // Nothing finished to show yet: no empty block that would take a gap in the reply.
  if (!shown) return null;
  return <Markdown {...props} content={shown} />;
}
