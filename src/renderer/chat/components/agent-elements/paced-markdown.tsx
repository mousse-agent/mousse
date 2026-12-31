import { createContext, useContext, useLayoutEffect, useMemo, type RefObject } from "react";
import { showChatOnly } from "../../../../shared/chatOnly";
import { Markdown, type MarkdownProps } from "./markdown";
import { usePacedText } from "./reply-pacing";
import { useWrittenText } from "./reply-writing";
import { useMotionScale } from "../../../lib/motion";
import { useReplyPacing } from "../../../lib/replyPacingSetting";

/** The turn the text being written is in. */
export const ReplyTurnContext = createContext<{
  /** The turn is on screen for the first time: what it says already was there before the reader came. */
  opening: RefObject<boolean>;
  /** Told when the text first has words on screen, before they are painted. The turn's live row stands for them until then. */
  onFirstWords(): void;
} | undefined>(undefined);

type PacedProps = Omit<MarkdownProps, "content"> & {
  /** More of the text may come: it shows as it is written (reply-writing.ts), a burst by finished blocks (reply-pacing.ts). */
  paced: boolean;
};

/**
 * Pacing between a reply's text and its Markdown, for any source of the text: the text as it is
 * now goes in, the part to show goes to Markdown. A step re-renders this and its Markdown only.
 * LiveMarkdown feeds it a reply's live streamed text.
 */
export function PacedText({ text, paced, streaming, ...props }: PacedProps & { text: string }) {
  const enabled = useReplyPacing();
  // Every word would move the page at once with motion off: it goes by blocks.
  const still = useMotionScale() === 0;
  const turn = useContext(ReplyTurnContext);
  // Paced as the paragraphs it is drawn as, not as lines of code.
  const drawn = useMemo(() => showChatOnly(text, { live: streaming }), [text, streaming]);
  const { shown: written, writing, burst, box } = useWrittenText(drawn, { arriving: paced, on: enabled && !still, opened: turn?.opening.current ?? false });
  const shown = usePacedText(drawn, paced && enabled && (burst || still), written);
  const shows = Boolean(shown);
  useLayoutEffect(() => {
    if (shows) turn?.onFirstWords();
  }, [shows, turn]);
  // Nothing to show yet: no empty block that would take a gap in the reply.
  if (!shown) return null;
  return (
    <div ref={box} className="reply-writing">
      <Markdown {...props} streaming={streaming || writing} revealWords={writing} content={shown} />
    </div>
  );
}
