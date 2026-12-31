import { useEffect, useRef, useState } from "react";

/**
 * What a line that says one thing at a time shows, when what it says changes faster than it can be read. A step stays
 * long enough to read; then the line goes to the newest one, however many came meanwhile. Two kinds must last a moment
 * before they show: one that is often a blink (`BLINKS`), and the one the line has just left, so that two steps taking
 * turns do not flicker. A step that only says more about the one shown ("Preparing Bash…", then "Running Bash npm test",
 * then "Ran npm test") takes its place sooner. A headline still being written shows each word as it comes.
 */
export type HeldStep = { kind: string; label: string; detail?: string; tool?: string };

/** How long the live row's step stays at least. */
export const STEP_MS = 620;
/** How long the thought's headline above it does: a whole sentence. */
export const HEADLINE_MS = 900;
/** The shortest time between two versions of the same step. */
const SAME_STEP_MS = 350;
/** How long a blink, or the step just left, must last before it shows. */
const LASTS_MS = 400;
/** How long the step the line has left counts as just left. */
const JUST_LEFT_MS = 3000;

/** Steps that often last a blink between two others. */
const BLINKS = new Set(["thinking", "finishing", "preparing-tool"]);

export type HeldLine<T extends HeldStep> = {
  shown: T | null;
  /** When the line last went to another step (ms, the caller's clock). */
  since: number;
  /** The step it left then. */
  left: string;
  /** What came after the step shown, oldest first, each from when until when it was the turn's step. */
  waiting: ReadonlyArray<{ step: T; from: number; to?: number }>;
};

export const EMPTY_LINE: HeldLine<never> = { shown: null, since: -Infinity, left: "", waiting: [] };

const idOf = (step: HeldStep) => `${step.tool ?? step.kind}|${step.detail ?? ""}`;
const isSame = (a: HeldStep, b: HeldStep) => idOf(a) === idOf(b) && a.label === b.label;
/** A headline's words alone: its marks come and go while it is written ("run `npm", then "run npm test"). */
const wordsOf = (step: HeldStep) => (step.detail ?? "").replace(/[*_`…]/g, "");
/** `next` is the headline `step`, with more of its words written. */
const isMoreOf = (step: HeldStep, next: HeldStep) => step.kind === "headline" && next.kind === "headline" && wordsOf(next).startsWith(wordsOf(step));

/**
 * The line at `now`, with `step` the turn's true step, and in how many ms to look again when something still waits.
 * Nothing to say, the first step after nothing, and a Stop show at once.
 */
export function holdStep<T extends HeldStep>(line: HeldLine<T>, step: T | null, now: number, hold = STEP_MS): { line: HeldLine<T>; again?: number } {
  if (!step) return { line: EMPTY_LINE };
  const { shown, since, left } = line;
  if (!shown || step.kind === "stopping") return { line: { shown: step, since: now, left: "", waiting: [] } };

  const inPlace = (next: T) => idOf(next) === idOf(shown) || (shown.kind === "preparing-tool" && Boolean(next.tool) && next.tool === shown.tool);
  /** When a step that came may show, going by how long it lasted; never, for one that was over too soon. */
  const ready = (entry: { step: T; from: number; to?: number }) => {
    const brief = !inPlace(entry.step) && (BLINKS.has(entry.step.kind) || (idOf(entry.step) === left && entry.from - since < JUST_LEFT_MS));
    if (!brief) return entry.from;
    return entry.to !== undefined && entry.to - entry.from < LASTS_MS ? Infinity : entry.from + LASTS_MS;
  };

  const waiting = [...line.waiting];
  const tail = waiting.at(-1);
  if (!tail && isMoreOf(shown, step)) return { line: { ...line, shown: step } };
  if (!isSame(tail?.step ?? shown, step)) {
    if (tail && (idOf(tail.step) === idOf(step) || isMoreOf(tail.step, step))) waiting[waiting.length - 1] = { step, from: tail.from };
    else {
      if (tail) waiting[waiting.length - 1] = { ...tail, to: now };
      waiting.push({ step, from: now });
    }
  } else if (tail) waiting[waiting.length - 1] = { ...tail, step };
  // The same step: its token count, its tooltip and what runs beside it stay true.
  else return { line: { ...line, shown: step } };

  let again = Infinity;
  for (let index = waiting.length - 1; index >= 0; index -= 1) {
    const entry = waiting[index]!;
    const at = Math.max(ready(entry), since + (inPlace(entry.step) ? SAME_STEP_MS : hold));
    if (at > now) {
      again = Math.min(again, at - now);
      // An older one never shows while a newer one only waits for the line to be free.
      if (ready(entry) <= now) break;
      continue;
    }
    const next = { shown: entry.step, waiting: waiting.slice(index + 1) };
    const moved = inPlace(entry.step) ? { since, left } : { since: now, left: idOf(shown) };
    return holdStep({ ...next, ...moved }, step, now, hold);
  }
  return { line: { ...line, waiting }, again: Number.isFinite(again) ? again : undefined };
}

/** `step` as a line shows it (`holdStep`), and since when. It renders again when a step that waits may show. */
export function useHeldStep<T extends HeldStep>(step: T | null, hold = STEP_MS): Pick<HeldLine<T>, "shown" | "since"> {
  const [, look] = useState(0);
  const line = useRef<HeldLine<T>>(EMPTY_LINE);
  const held = holdStep(line.current, step, performance.now(), hold);
  useEffect(() => {
    line.current = held.line;
    if (held.again === undefined) return;
    const timer = window.setTimeout(() => look((n) => n + 1), Math.ceil(held.again));
    return () => window.clearTimeout(timer);
  });
  return held.line;
}
