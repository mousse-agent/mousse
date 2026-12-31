import { motionScale } from "../../../../lib/motion";
import {
  COLLAPSE_MS,
  GLIDE_MS,
  QUEUED_TURN_HOLD_MS,
  collapsedReserve,
  glideLeft,
  heldReserve,
  heldTotalReserve,
} from "./end-follow";
import type { FollowMode } from "./follow-mode";

/**
 * The transcript's one writer of the scroll position while it follows the end, and the empty
 * space under the content that holds the end in place while something near it is replaced (see
 * `end-follow.ts`).
 *
 * - **Follow:** whenever the transcript changes size, the view lands on the new end in the same
 *   frame, before paint. It never eases toward it: an eased scroll shows the reply and the queued
 *   messages under it drifting off the bottom and back on every update.
 * - **Hold:** while a turn runs, something near the end that goes away (a queued message sent into
 *   the reply, a line replaced) leaves its space under the content until the reply grows into it,
 *   so the view does not drop and come back a frame later. When a turn ends with messages still
 *   queued, the queue is held where it was painted until the next turn starts; its prompt then
 *   takes that place at the end and its reply grows from there. The turn's work folding away
 *   above it moves only what is above it, and leaves no space.
 * - **Sent:** the one exception to landing at once. A message sent here pops in at the end (`use-sent-pop.ts`) and the
 *   chat above it glides up by what the message added; whatever else changes meanwhile still lands in its own frame.
 * - **Pill:** the pill that floats above the composer covers the end of the transcript, so the end stands that much
 *   higher while it shows (`setPillRoom`). The room eases in and out with the view riding it, and is never held.
 * - **Read:** while the reader takes words from the transcript (`held`), nothing moves. What it missed is made up for
 *   once they are done (`resume`).
 * - **Close:** a space nothing grew into never stays. While the reader follows the end (the turn
 *   ended, they came back down, they asked for the latest), the part they do not see is dropped and
 *   the rest closes over a quarter of a second. A reader up in the thread keeps their view: the space only shrinks as they scroll away
 *   from it, and closes once they are back at the end.
 */
export type EndFollower = ReturnType<typeof createEndFollower>;

export function createEndFollower(options: {
  container: () => HTMLElement | null;
  /** What is drawn after the turns (the queued messages); null or empty when nothing is queued. */
  after?: () => HTMLElement | null;
  /**
   * The end of the last prompt (or the start of its turn without one). Changes above it are not held. `turn` is the
   * row of the transcript's last turn: `row` itself, or the row above the Starting row when one is last; null when
   * there is none.
   */
  tailAnchor?: () => { row: Element; prompt: Element | null; turn?: Element | null } | null;
  mode: () => FollowMode;
  onProgrammaticScroll: () => void;
}) {
  let reserveEl: HTMLElement | null = null;
  let reserve = 0;
  /** What the floating pill covers, as laid out now, under the held space in the same element. */
  let pillRoom = 0;
  /** The size `pillRoom` is easing to. */
  let pillRoomTarget = 0;
  let pillRoomFrame = 0;
  /** A turn is running: content that leaves near the end has its space held. */
  let live = false;
  /** The height (content and space) the transcript is held at; null when nothing is held. */
  let holdTotal: number | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  /** The content's height the last time the space was sized: a smaller one means something left. */
  let lastContent = 0;
  /** From the top of the queue to the end of the transcript (content and space), as last sized. */
  let lastQueueTail: number | null = null;
  /** While a turn that ended with messages queued waits for the next: the queue's tail held. */
  let queueTail: number | null = null;
  let collapseFrame = 0;
  /** The person folded something near the end away (`closeNext`): the next shrink is not held. */
  let closing = false;
  /**
   * A message sent here is popping in: the view starts where it was (`top`) and closes the `shift` to the end. What
   * stands under the message moves from where it was before the content grew by `grown`.
   */
  let glide: {
    top: number;
    content: number;
    shift: number;
    grown: number;
    /** 1 at the start, 0 at the end. */
    left: number;
    /** False through its first frame: what else that frame lays out (the composer emptied) is part of the start. */
    moving: boolean;
    under: () => HTMLElement[];
  } | null = null;
  let glideFrame = 0;
  /** The transcript changed size while the reader held it. */
  let missed = false;
  /** Where our last scroll put the view. */
  let landedAt = -1;
  let glided: HTMLElement[] = [];
  let lastAnchor: {
    row: Element;
    prompt: Element | null;
    turn?: Element | null;
    rowTop: number;
    promptBottom: number;
    /** The row's width: the transcript column's, which every row fills. */
    width: number;
  } | null = null;
  /**
   * The column changed width this frame or the one before: the transcript is still wrapping again. Parts that fold by
   * their measured height (a long queued message, the queue's fold) settle a frame after the width changes.
   */
  let rewrapping = false;
  let rewrapFrame = 0;

  const sizeEnd = () => {
    const height = reserve + pillRoom;
    if (reserveEl) reserveEl.style.height = height ? `${height}px` : "";
  };

  const setReserve = (px: number) => {
    const next = Math.max(0, Math.round(px));
    if (next === reserve) return;
    reserve = next;
    sizeEnd();
  };

  /** A viewport position in scroll space. */
  const scrollOffset = (container: HTMLElement, y: number) =>
    y - container.getBoundingClientRect().top - container.clientTop + container.scrollTop;
  const offsetIn = (container: HTMLElement, el: Element, edge: "top" | "bottom" = "top") =>
    scrollOffset(container, el.getBoundingClientRect()[edge]);

  /** Marks the transcript as wrapping again until the frame after this one has been laid out. */
  const startRewrap = () => {
    rewrapping = true;
    if (rewrapFrame) cancelAnimationFrame(rewrapFrame);
    // The first callback runs as the next frame starts, before its layout; the second, as the frame after it starts.
    rewrapFrame = requestAnimationFrame(() => {
      rewrapFrame = requestAnimationFrame(() => {
        rewrapFrame = 0;
        rewrapping = false;
      });
    });
  };

  /** Where the content ends: the top of the space under it. */
  const contentHeight = (container: HTMLElement) =>
    reserveEl ? offsetIn(container, reserveEl) : container.scrollHeight - reserve - pillRoom;

  const write = (container: HTMLElement, top: number) => {
    options.onProgrammaticScroll();
    container.scrollTop = top;
    landedAt = container.scrollTop;
  };

  const stopCollapse = () => {
    if (collapseFrame) cancelAnimationFrame(collapseFrame);
    collapseFrame = 0;
  };

  const releaseHold = () => {
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = null;
    holdTotal = null;
    queueTail = null;
  };

  const glideOffset = () => (glide ? Math.round(glide.grown * glide.left) : 0);

  /** Draws what stands under the sent message where the glide has it; back in place without one. */
  const drawUnder = () => {
    const under = glide?.under() ?? [];
    for (const el of glided) if (!under.includes(el)) el.style.translate = "";
    for (const el of under) el.style.translate = `0 ${-glideOffset()}px`;
    glided = under;
  };

  const stopGlide = () => {
    if (glideFrame) cancelAnimationFrame(glideFrame);
    glideFrame = 0;
    glide = null;
    drawUnder();
  };

  /** The top of the queue in scroll space; null when nothing is queued. */
  const queueTop = (container: HTMLElement): number | null => {
    const after = options.after?.();
    if (!after || after.childElementCount === 0) return null;
    return offsetIn(container, after) + (glided.includes(after) ? glideOffset() : 0);
  };

  const held = (container: HTMLElement) =>
    heldReserve({
      reserve,
      scrollTop: container.scrollTop,
      // The pill's room lies under the held space, so the view stands on it first.
      clientHeight: container.clientHeight - pillRoom,
      contentHeight: contentHeight(container),
    });

  /** Closes the space: what is out of sight at once, the rest eased, the view riding the end down. */
  const startCollapse = (container: HTMLElement) => {
    if (collapseFrame) return;
    setReserve(held(container));
    if (reserve === 0) return;
    const duration = COLLAPSE_MS * motionScale();
    if (duration <= 0) {
      options.onProgrammaticScroll();
      setReserve(0);
      return;
    }
    const from = reserve;
    const startedAt = performance.now();
    const step = (now: number) => {
      // The browser clamps the view to the shrinking end; marked as ours.
      options.onProgrammaticScroll();
      setReserve(collapsedReserve(from, now - startedAt, duration));
      collapseFrame = reserve > 0 ? requestAnimationFrame(step) : 0;
    };
    collapseFrame = requestAnimationFrame(step);
  };

  /**
   * Sizes the space for what is held; otherwise closes it while the end is followed, or trims what
   * no longer holds the view of a reader up in the thread.
   */
  const sizeReserve = (container: HTMLElement, content: number) => {
    const following = options.mode() === "following-end";
    if (holdTotal !== null && (!following || (closing && holdTimer === null))) releaseHold();
    // Something near the end left while a turn runs at the end: hold its space for what replaces it.
    // Only for a transcript taller than the viewport; a short one does not scroll either way.
    const total = lastContent + reserve;
    if (holdTotal === null && live && following && !closing && !collapseFrame && content < lastContent - 0.5 && total + pillRoom > container.clientHeight) {
      holdTotal = total;
    }
    if (holdTotal !== null) {
      // Waiting for the queue's next turn: the queue keeps its place, whatever changes above it.
      const top = queueTail !== null ? queueTop(container) : null;
      if (top !== null) holdTotal = Math.max(content, top + queueTail!);
      const next = heldTotalReserve({ total: holdTotal, contentHeight: content });
      setReserve(next);
      // The content grew back into it; a hold waiting for the next turn keeps its timer.
      if (next === 0 && holdTimer === null) releaseHold();
      return;
    }
    if (reserve === 0 || collapseFrame) return;
    if (following) startCollapse(container);
    else setReserve(held(container));
  };

  /**
   * How far the anchor moved since the space was last sized. Replacing estimated rows with real ones or folding
   * the last prompt moves the reply and everything below it together, so neither should leave space under the reply.
   * `replaced` when the last turn mounted again: its row left the document and another turn's row took its place, as
   * when the transcript is replaced by a newest part that starts inside the running turn (the turn shows without its
   * prompt, under another key, maybe with a Starting row under it). How far the content above it moved cannot be
   * measured then. A turn added after the last one, or a turn taking the Starting row's place, is not a replacement.
   * `rewrapped` when the column changed width (the side panel opening or closing beside it, the window resized) in
   * this frame or the one before: every line of the transcript wraps again, the reply's too, so nothing left near the
   * end.
   */
  const shiftAbove = (container: HTMLElement): { moved: number; replaced: boolean; rewrapped: boolean } => {
    const anchor = options.tailAnchor?.();
    const previous = lastAnchor;
    const rowBox = anchor?.row.getBoundingClientRect();
    lastAnchor = anchor && rowBox ? {
      ...anchor,
      rowTop: scrollOffset(container, rowBox.top),
      promptBottom: anchor.prompt ? offsetIn(container, anchor.prompt, "bottom") : 0,
      width: rowBox.width,
    } : null;
    const replaced = Boolean(
      previous?.turn && lastAnchor?.turn && previous.turn !== lastAnchor.turn && !previous.turn.isConnected,
    );
    if (previous && lastAnchor && Math.abs(lastAnchor.width - previous.width) >= 0.5) startRewrap();
    const rewrapped = rewrapping;
    if (!lastAnchor || !previous || previous.row !== lastAnchor.row) return { moved: 0, replaced, rewrapped };
    return {
      moved: lastAnchor.prompt && lastAnchor.prompt === previous.prompt
        ? lastAnchor.promptBottom - previous.promptBottom
        : lastAnchor.rowTop - previous.rowTop,
      replaced,
      rewrapped,
    };
  };

  const updateReserve = (container: HTMLElement) => {
    const content = contentHeight(container);
    // Content that left above the reply is not held: a held space would push the end, and the view standing on
    // it, below everything there is to see.
    const shift = shiftAbove(container);
    // A replaced last turn: the whole change is taken for the transcript above it changing, not for something near
    // the end leaving. Holding it would leave the view on empty space until the person scrolls up; a space already
    // held keeps its size under the reply. A column that changed width: the content that got shorter wrapped onto
    // fewer lines (the reply as a side panel closes) and is not held either; content that got taller grows into a
    // space already held, as the reply does.
    const moved = shift.replaced
      ? content - lastContent
      : shift.rewrapped
        ? Math.min(0, content - lastContent)
        : shift.moved;
    lastContent += moved;
    if (holdTotal !== null) holdTotal += moved;
    sizeReserve(container, content);
    // The fold is committed in the same task as `closeNext`, so the first size after it is the one.
    closing = false;
    lastContent = content;
    const top = queueTop(container);
    lastQueueTail = top === null ? null : content + reserve - top;
  };

  const landOnEnd = (container: HTMLElement) => {
    missed = options.mode() === "held";
    if (options.mode() !== "following-end") return;
    let end = container.scrollHeight - container.clientHeight;
    if (glide) {
      if (!glide.moving) {
        glide.shift = Math.min(Math.max(0, end - glide.top), container.clientHeight);
        glide.grown = Math.max(0, contentHeight(container) - glide.content);
      }
      end -= Math.round(glide.shift * glide.left);
      drawUnder();
    }
    if (Math.abs(container.scrollTop - end) >= 1) write(container, end);
  };

  const stopPillRoom = () => {
    if (pillRoomFrame) cancelAnimationFrame(pillRoomFrame);
    pillRoomFrame = 0;
  };

  const writePillRoom = (px: number) => {
    if (px === pillRoom) return;
    // Smaller, the browser clamps the view to the shorter end. Following, that is ours. A reader up in the thread whom
    // it puts on the end is there as if they had scrolled to it, and follows it from then on.
    if (options.mode() === "following-end") options.onProgrammaticScroll();
    pillRoom = px;
    sizeEnd();
    const container = options.container();
    if (container) landOnEnd(container);
  };

  return {
    /** The element under the content that holds the space. */
    reserveRef(el: HTMLElement | null) {
      reserveEl = el;
      sizeEnd();
    },

    /**
     * How much of the transcript's end the pill above the composer covers now; 0 without one. Eased, from where it is
     * when it changes again on the way; `instant` for a thread that opens with its pill. A reader up in the thread
     * keeps their view: the room is below it.
     */
    setPillRoom(px: number, instant = false) {
      const next = Math.max(0, Math.round(px));
      if (next === pillRoomTarget && !(instant && pillRoomFrame)) return;
      pillRoomTarget = next;
      stopPillRoom();
      const duration = COLLAPSE_MS * motionScale();
      if (instant || duration <= 0) {
        writePillRoom(next);
        return;
      }
      const from = pillRoom;
      const startedAt = performance.now();
      const step = (now: number) => {
        const left = collapsedReserve(Math.abs(next - from), now - startedAt, duration);
        writePillRoom(next > from ? next - left : next + left);
        pillRoomFrame = pillRoom === next ? 0 : requestAnimationFrame(step);
      };
      pillRoomFrame = requestAnimationFrame(step);
    },

    /** Whether a turn is running, read on every render. */
    setLive(next: boolean) {
      live = next;
    },

    /**
     * A turn the person follows has started: land on the end, where its prompt is, at once. A queue
     * held for it (`turnEnded(true)`) stops waiting; what it holds stays until the reply grows
     * into it, as with anything replaced near the end mid-turn. Any other space left under the
     * last reply goes at once, so the prompt sits on the bottom.
     */
    turnStarted() {
      stopCollapse();
      if (holdTimer !== null) clearTimeout(holdTimer);
      holdTimer = null;
      queueTail = null;
      const container = options.container();
      if (!container) return;
      if (holdTotal === null && reserve > 0) {
        // The browser clamps the view to the shorter end; marked as ours.
        options.onProgrammaticScroll();
        setReserve(0);
      }
      updateReserve(container);
      landOnEnd(container);
    },

    /**
     * A message was just sent from here and is laid out at the end: the next landings glide to it. `under` gives what
     * stands under it. Nothing to glide for a reader up in the thread. Sent during another glide, it starts from
     * where that one is.
     */
    sent(under: () => HTMLElement[]) {
      const container = options.container();
      if (!container || options.mode() !== "following-end") return;
      const duration = GLIDE_MS * motionScale();
      if (duration <= 0) return;
      const content = lastContent - glideOffset();
      if (glideFrame) cancelAnimationFrame(glideFrame);
      const own = { top: container.scrollTop, content, shift: 0, grown: 0, left: 1, moving: false, under };
      glide = own;
      glideFrame = requestAnimationFrame((startedAt) => {
        const step = (now: number) => {
          if (options.mode() !== "following-end") {
            stopGlide();
            return;
          }
          own.moving = true;
          own.left = glideLeft(now - startedAt, duration);
          if (own.left > 0) glideFrame = requestAnimationFrame(step);
          else stopGlide();
          landOnEnd(container);
        };
        glideFrame = requestAnimationFrame(step);
      });
    },
    /** The reader is done with the words they held the view for. */
    resume() {
      if (missed) this.follow();
    },
    /**
     * The view of a reader who has not left the end is still where our last scroll put it: a scroll event is that one's,
     * however late a slow frame brings it. The reply has often grown past the view by then.
     */
    unmoved: () => options.mode() !== "free" && Math.abs((options.container()?.scrollTop ?? NaN) - landedAt) < 1,
    /** Whether a sent message is still gliding in. */
    gliding: () => glide !== null,

    /**
     * The transcript changed size (a streamed update, an image, a card opening, the viewport). Runs
     * after layout and before paint. Resizes the space, then lands on the end if following, so the
     * frame that shows the change shows it at the end.
     */
    follow() {
      const container = options.container();
      if (!container) return;
      updateReserve(container);
      landOnEnd(container);
    },

    /**
     * The turn ended: close any space left under the reply (see the summary above). With messages
     * still queued (`nextQueued`) the next turn is about to start: a reader at the end is held where
     * they are until it does.
     */
    turnEnded(nextQueued = false) {
      live = false;
      releaseHold();
      const container = options.container();
      if (!container) return;
      if (nextQueued && options.mode() === "following-end") {
        stopCollapse();
        const content = contentHeight(container);
        const top = queueTop(container);
        if (top !== null && lastQueueTail !== null) {
          // The queue stays where it was painted. The turn's work folding away and its live line
          // leaving, above it, in this commit, move only what is above it: no space opens under it.
          queueTail = lastQueueTail;
          holdTotal = Math.max(content, top + queueTail);
        } else {
          // At the end as last painted: what leaves with the turn in this commit is held too.
          holdTotal = Math.max(content, lastContent) + reserve;
        }
        lastContent = content;
        shiftAbove(container);
        holdTimer = setTimeout(() => {
          releaseHold();
          const current = options.container();
          if (current) updateReserve(current);
        }, QUEUED_TURN_HOLD_MS);
        return;
      }
      if (reserve > 0) updateReserve(container);
    },

    /**
     * After a scroll or any input from the person, once the follow mode has taken it in: leaving the
     * end ends a hold; back at the end, a space left over closes.
     */
    settle() {
      const container = options.container();
      if (!container) return;
      if (holdTotal !== null && options.mode() !== "following-end") releaseHold();
      if (holdTotal === null && reserve > 0) updateReserve(container);
    },

    /**
     * The person is folding something near the end away (Show less under the queue). It is not being
     * replaced, so its space is not held for the reply: the next time the content shrinks, the view
     * lands on the new end, as when a turn ends.
     */
    closeNext() {
      closing = true;
    },

    /** Any input from the person: stop every motion of ours where it is. `settle` follows it. */
    cancel() {
      stopCollapse();
      stopGlide();
    },

    /** The size of the space under the content, for tests. */
    reserve: () => reserve,
    holding: () => holdTotal !== null,

    dispose() {
      stopCollapse();
      stopGlide();
      stopPillRoom();
      releaseHold();
      if (rewrapFrame) cancelAnimationFrame(rewrapFrame);
      rewrapFrame = 0;
    },
  };
}
