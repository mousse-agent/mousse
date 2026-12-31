import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motionScale, scaleMotionMs } from "../../../lib/motion";
import { TextShimmer } from "./text-shimmer";

/** How long what a line drops takes to fade (turn-progress.css), with a little to spare. */
const LEAVE_MS = 200;

/** What just left the screen, for as long as it fades. Undefined until something first leaves. */
function useLeaving<T>(): [T | null | undefined, (gone: T) => void] {
  const [gone, setGone] = useState<T | null>();
  useEffect(() => {
    if (!gone) return;
    const timer = window.setTimeout(() => setGone(null), scaleMotionMs(LEAVE_MS));
    return () => window.clearTimeout(timer);
  }, [gone]);
  return [gone, setGone];
}

/**
 * One thing on one spot, named by `id`: a new one comes in as the old one leaves, `in` the way turn-progress.css draws
 * it. The first shows at once, and with motion off every one does.
 */
export function Swap({ id, className, children }: { id: string; className: string; children: ReactNode }) {
  const drawn = useRef({ id, children });
  const [gone, leave] = useLeaving<{ id: string; children: ReactNode }>();
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = { id, children };
    if (before.id !== id && motionScale() > 0) leave(before);
  });
  return (
    <span className={`turn-swap ${className}`} data-swaps={gone !== undefined || undefined}>
      {gone && <span key={`gone-${gone.id}`} data-leaves aria-hidden="true">{gone.children}</span>}
      <span key={id} data-comes>{children}</span>
    </span>
  );
}

type Word = { key: number; text: string; look: "label" | "failed" | "detail" | "thinking" };
/** Where a word stood, and how much of it showed. */
type Spot = { word: Word; x: number; width: number };

export type StepWords = { label: string; detail?: string; failed?: boolean; thinking?: boolean };

/** The step's words. A thinking step's label is one word: its shimmer runs over the whole of it. */
function wordsOf({ label, detail, failed, thinking }: StepWords): Array<Omit<Word, "key">> {
  const look = failed ? "failed" : "label";
  return [
    ...(thinking ? [{ text: label, look: "thinking" as const }] : label.split(" ").map((text) => ({ text, look }) as const)),
    ...(detail ? detail.split(" ").map((text) => ({ text, look: "detail" as const })) : []),
  ];
}

const drawWord = ({ text, look }: Word) => (look === "thinking" ? <TextShimmer as="span">{text}</TextShimmer> : text);

/**
 * What a step says, word by word: the words it shares with the step before it stay and slide to their new place, and
 * the others fade out and in where they are. Cut at the line's end like any text.
 */
export function StepText(step: StepWords) {
  const line = useRef<HTMLSpanElement>(null);
  const drawn = useRef<{ words: Word[]; spots: Spot[]; next: number }>({ words: [], spots: [], next: 0 });
  const [gone, leave] = useLeaving<Spot[]>();
  const before = drawn.current;
  let from = 0;
  let next = before.next;
  const words = wordsOf(step).map((word): Word => {
    const at = before.words.findIndex((old, index) => index >= from && old.text === word.text && old.look === word.look);
    if (at < 0) return { ...word, key: next++ };
    from = at + 1;
    return before.words[at]!;
  });
  useLayoutEffect(() => {
    const box = line.current;
    if (!box || (words.length === before.words.length && words.every((word, index) => word === before.words[index]))) return;
    const { left, right } = box.getBoundingClientRect();
    const elements = [...box.querySelectorAll<HTMLElement>("[data-word]")];
    const spots = words.map((word, index): Spot => {
      const place = elements[index]!.getBoundingClientRect();
      return { word, x: place.left - left, width: Math.min(place.right, right) - place.left };
    });
    drawn.current = { words, spots, next };
    const scale = motionScale();
    if (before.words.length === 0 || scale === 0) return;
    let fresh = 0;
    spots.forEach(({ word, x }, index) => {
      const old = before.spots.find((spot) => spot.word === word);
      const move = (frames: Keyframe[], duration: number, delay: number, easing: string) =>
        elements[index]!.animate?.(frames, { duration: duration * scale, delay: delay * scale, easing, fill: "backwards" });
      // A transform needs a box: the word is one only while it slides, so a line cut at its end is cut in a word.
      if (!old) move([{ opacity: 0, filter: "blur(2px)" }, { opacity: 1, filter: "blur(0)" }], 300, 110 + 30 * Math.min(fresh++, 5), "ease-out");
      else if (Math.abs(old.x - x) > 0.5)
        move([{ display: "inline-block", transform: `translateX(${old.x - x}px)` }, { display: "inline-block", transform: "none" }], 280, 80, "cubic-bezier(.22,.8,.3,1)");
    });
    leave(before.spots.filter((spot) => spot.width > 0 && !words.includes(spot.word)));
  });
  return (
    <span className="turn-step">
      {gone?.map(({ word, x, width }) => (
        <span key={`gone-${word.key}`} data-leaves aria-hidden="true" className={`turn-step-${word.look}`} style={{ left: x, maxWidth: width }}>{drawWord(word)}</span>
      ))}
      <span ref={line} className="turn-step-line">
        {words.map((word, index) => (
          <span key={word.key}>
            {index > 0 && " "}
            <span data-word className={`turn-step-${word.look}`} data-first={word.look === "detail" && words[index - 1]?.look !== "detail" ? "" : undefined}>{drawWord(word)}</span>
          </span>
        ))}
      </span>
    </span>
  );
}
