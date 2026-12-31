import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { stepSpring, type Spring } from "../../../components/bots/spring";
import { flowEnd, nextFlowStep, quietEnd } from "./reply-flow";

/**
 * A thread's reply as it is written: whole words at a speed that changes gently, whatever the size of the chunks they
 * arrive in, each fading in (`revealWords` on Markdown), on a page that rises with them. Text arrives into a buffer
 * that drains at the slowest even speed at which every character still shows within `LATEST_MS` of arriving. The
 * reply's height follows how far across its last line the writing is, on a spring, so the transcript above it moves up
 * a little all the time instead of by a line, or a paragraph, at once.
 *
 * A burst (`BURST`) is too much to read as it comes and would only race past: from there on the reply shows by whole
 * blocks (reply-pacing.ts).
 */

/** Every character shows within this long of arriving. */
const LATEST_MS = 700;
/** This many characters waiting at once are a burst: about ten lines. */
export const BURST = 800;
/** The slowest the words go while some wait, in characters a second. */
const SLOWEST = 45;
/** How gently the speed changes: the time constant, in seconds. */
const SPEED_EASE_S = 0.12;
/** With no new text for this long, a last word that ends a sentence shows (`quietEnd`). */
const QUIET_MS = 400;
/** For this long, what is there shows as it is: the model paused, or its next words belong to another block. */
const PAUSED_MS = 800;
/** The time between two steps of the words; the height moves every frame. */
const STEP_MS = 30;
/** The height's time constant, and how many px of the text it may trail before it hurries. */
const RISE_MS = 70;
const TRAIL_PX = 50;
/** A word's fade (global.css): shorter the faster the words go, so that only the last line or so is still fading. */
const FADE_MS = { min: 110, max: 380, chars: 114 };
/** No frame for this long: no one sees the window. What comes meanwhile stands, and is not played back later. */
const AWAY_MS = 1000;

export function useWrittenText(
  text: string,
  { arriving, on, opened }: {
    /** More of this text may come. */
    arriving: boolean;
    /** Off, the whole text shows. */
    on: boolean;
    /** The text was there when the reader came: it stands, and only what comes next is written. */
    opened: boolean;
  },
): { shown: number; writing: boolean; burst: boolean; box: RefObject<HTMLDivElement | null> } {
  const box = useRef<HTMLDivElement>(null);
  const [, draw] = useState(0);
  const [settled, setSettled] = useState(!arriving);
  // Taken up again (a reply that went on after all): it goes on from all that shows.
  if (settled && arriving) setSettled(false);
  const state = useRef<ReturnType<typeof start> | null>(null);
  const s = (state.current ??= start(text, arriving && on && !opened ? 0 : arriving ? flowEnd(text) : text.length));
  if (s.text !== text) {
    s.text = text;
    s.end = flowEnd(text);
    s.changedAt = performance.now();
  }
  s.arriving = arriving;
  if (document.hidden || (s.frame && performance.now() - s.last > AWAY_MS)) s.shown = s.at = Math.max(s.shown, s.end);
  if (arriving && s.end - s.shown > BURST) s.burst = true;
  const writing = on && !s.burst && !settled;
  // Text can shrink (a silent marker dropped): what shows never runs past it.
  if (!writing || s.shown > text.length) s.shown = s.at = text.length;

  const write = useCallback((now: number) => {
    const dt = Math.min(50, Math.max(0, now - s.last)) / 1000;
    const quiet = now - s.changedAt;
    const end = !s.arriving || quiet > PAUSED_MS ? s.text.length : quiet > QUIET_MS ? quietEnd(s.text) : s.end;
    s.last = now;
    if (end > (s.came.at(-1)?.to ?? s.at)) s.came.push({ to: end, at: now });
    while (s.came[0] && s.came[0].to <= s.at) s.came.shift();
    let speed = end > s.at ? SLOWEST : 0;
    for (const { to, at } of s.came) speed = Math.max(speed, ((to - s.at) * 1000) / Math.max(50, at + LATEST_MS - now));
    s.speed += (speed - s.speed) * (1 - Math.exp(-dt / SPEED_EASE_S));
    s.at = Math.min(end, s.at + s.speed * dt);
    if (s.at > s.shown && now - s.drawnAt >= STEP_MS - 2) {
      const next = nextFlowStep(s.text, s.shown, end, Math.floor(s.at - s.shown));
      // A long word waits until the writing is nearly through it.
      if (next <= s.at + 8 || next >= end) {
        s.shown = next;
        s.drawnAt = now;
        draw((n) => n + 1);
      }
    }
    s.whole = s.shown >= end && (!s.arriving || quiet > PAUSED_MS);
    const element = box.current;
    if (element) {
      if (s.whole) measure(element, s);
      const behind = s.tall - s.height.x;
      const rested = stepSpring(s.height, s.goal, now, Math.max(16, RISE_MS * Math.min(1, TRAIL_PX / Math.max(1, behind))));
      const fade = Math.round(Math.max(FADE_MS.min, Math.min(FADE_MS.max, (FADE_MS.chars * 1000) / Math.max(1, s.speed))) / 30) * 30;
      if (fade !== s.fade) element.style.setProperty("--word-fade", `${(s.fade = fade)}ms`);
      if (s.whole && rested && now - s.drawnAt > FADE_MS.max) {
        // All of it stands: its height is its own again, and nothing runs until more comes.
        stand(element);
        s.frame = 0;
        if (!s.arriving) setSettled(true);
        return;
      }
      element.style.height = `${s.height.x}px`;
      element.dataset.rising = "";
    }
    s.frame = requestAnimationFrame(write);
  }, [s]);

  // Each step's words are laid out: how high the page goes for them, before they are painted.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || !writing) return;
    const first = s.tall === 0;
    if (first && opened) element.style.setProperty("--word-fade", "0ms");
    measure(element, s);
    // The first line stands at once, where the turn's live row was.
    if (first) s.goal = s.height.x = s.tall;
  });

  useEffect(() => {
    if (!writing || s.frame) return;
    s.last = performance.now();
    s.goal = box.current?.getBoundingClientRect().height ?? 0;
    s.height = { x: s.goal, v: 0, last: s.last };
    s.frame = requestAnimationFrame(write);
  }, [text, arriving, writing, s, write]);

  useEffect(() => {
    if (!writing) return;
    const reply = box;
    return () => {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      if (reply.current) stand(reply.current);
    };
  }, [writing, s]);

  return { shown: s.shown, writing, burst: s.burst, box };
}

/** The writing's state: where it is (`at`, in characters), what of it shows (`shown`), and the height it is drawn at. */
const start = (text: string, shown: number) => ({
  text,
  arriving: true,
  end: flowEnd(text),
  changedAt: performance.now(),
  shown,
  at: shown,
  speed: 0,
  /** What arrived, up to where and when, until the writing is past it. */
  came: [] as Array<{ to: number; at: number }>,
  burst: false,
  drawnAt: -Infinity,
  /** All that is there shows, and no more is on its way for now. */
  whole: false,
  last: 0,
  frame: 0,
  fade: 0,
  height: { x: 0, v: 0, last: 0 } as Spring,
  /** The height of the text laid out, and the one the page is on its way to. */
  tall: 0,
  goal: 0,
  width: 0,
});

/** Sets how high the page goes: to the last line's top and, across that line, to its bottom. Once `whole`, all the way. */
function measure(element: HTMLElement, s: ReturnType<typeof start>): void {
  const box = element.firstElementChild!.getBoundingClientRect();
  const words = element.getElementsByClassName("an-word");
  const last = words[words.length - 1];
  let left = 0;
  if (!s.whole && last) {
    const end = last.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(last.parentElement!).lineHeight) || end.height;
    // Not while something other than words comes after them (code, a picture).
    if (box.bottom - end.bottom < line) left = line * (1 - Math.min(1, Math.max(0, (end.right - box.left) / box.width)));
  }
  // It never sinks while it is written, only when its lines wrap again.
  s.goal = box.width === s.width ? Math.max(s.goal, box.height - left) : box.height - left;
  s.tall = box.height;
  s.width = box.width;
}

function stand(element: HTMLElement): void {
  element.style.removeProperty("height");
  delete element.dataset.rising;
}
