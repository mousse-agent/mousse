import { useLayoutEffect, useRef, type RefObject } from "react";
import type { UIMessage } from "ai";
import { scaleMotionMs } from "../../../../lib/motion";
import type { EndFollower } from "./end-follower";

const POP: { frames: Keyframe[]; ms: number; easing: string }[] = [
  { frames: [{ scale: ".86", transformOrigin: "100% 100%" }, { scale: "1", transformOrigin: "100% 100%" }], ms: 240, easing: "cubic-bezier(.34, 1.5, .64, 1)" },
  { frames: [{ opacity: 0 }, { opacity: 1 }], ms: 110, easing: "ease-out" },
];
const LABEL_MS = 180;

const last = <T,>(items: T[], matches: (item: T) => boolean): T | undefined => {
  for (let index = items.length - 1; index >= 0; index -= 1) if (matches(items[index]!)) return items[index];
  return undefined;
};

const STEERS = ".steer-group-item";

/** Pops one sent message in, from its bubble's corner, and fades in the "Steer" label that came with it. */
function pop(item: Element, at: CSSNumberish | null): Animation[] {
  const message = item.querySelector(".chat-user-bubble")?.parentElement ?? item.firstElementChild;
  if (!(message instanceof HTMLElement) || typeof message.animate !== "function") return [];
  const animations = POP.map(({ frames, ms, easing }) => message.animate(frames, { duration: scaleMotionMs(ms), easing }));
  const group = item.closest(".steer-group");
  const label = group?.querySelectorAll(STEERS).length === 1 ? group.querySelector(".steer-group-title") : null;
  if (label) animations.push(label.animate([{ opacity: 0 }, { opacity: 1 }], { duration: scaleMotionMs(LABEL_MS), easing: "ease-out" }));
  if (at !== null) for (const animation of animations) animation.currentTime = at;
  return animations;
}

/**
 * A message sent from this window pops in at the end while the chat above it glides up (`EndFollower.sent`). Only
 * the sending plays it: not a thread that opens with a message on its way, nor a turn the queue starts. Runs before
 * the effect that takes a new prompt to the end. Animation speed scales it; Off and reduced motion skip it.
 */
export function useSentPop(options: {
  rowsRef: RefObject<HTMLElement | null>;
  afterTurnsRef: RefObject<HTMLElement | null>;
  messages: UIMessage[];
  follower: EndFollower;
}) {
  const { rowsRef, afterTurnsRef, messages, follower } = options;
  const newest = last(messages, (message) => message.role === "user")?.id;
  const seenRef = useRef(newest);
  const popRef = useRef<{ item: Element; others: Set<string | null>; animations: Animation[] } | null>(null);
  useLayoutEffect(() => {
    const rows = rowsRef.current;
    const isNew = newest !== seenRef.current;
    seenRef.current = newest;
    if (!rows || scaleMotionMs(1000) === 0) return;
    const steers = () => [...rows.querySelectorAll(STEERS)];
    const idOf = (item: Element) => item.getAttribute("data-prompt-id");

    if (isNew && newest?.startsWith("optimistic:")) {
      const item = rows.querySelector(`[data-prompt-id="${CSS.escape(newest)}"]`);
      if (!item) return;
      popRef.current = {
        item,
        others: new Set(steers().filter((steer) => steer !== item).map(idOf)),
        animations: pop(item, null),
      };
      // What stood at the end and now stands under the message (the live line, the queue) does not ride along.
      const steer = item.matches(STEERS);
      follower.sent(() => {
        const shown = popRef.current?.item;
        return steer && shown ? [rows.querySelector("[data-turn-live]"), afterTurnsRef.current].filter((el): el is HTMLElement =>
          el instanceof HTMLElement && Boolean(shown.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) : [];
      });
      if (steer) follower.follow();
      return;
    }

    // A steer's saved copy takes the place of the one shown at the click, as another element: it carries on from there.
    const current = popRef.current;
    if (!current || current.item.isConnected) return;
    const at = current.animations[0]?.playState === "running" ? current.animations[0].currentTime : null;
    const next = at === null ? undefined : last(steers(), (steer) => !current.others.has(idOf(steer)));
    popRef.current = next ? { ...current, item: next, animations: pop(next, at) } : null;
  });
}
