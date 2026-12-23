import { createContext, useContext, useMemo } from "react";

/**
 * The room the pill floating above the composer takes from the end of the transcript. The pill takes no height in the
 * composer's stack, so the stack's own height (`composer-stack-height.ts`) says nothing of it: the pill reports how far
 * it stands above the stack, and the transcript ends that much higher (`setPillRoom` in `virtual/end-follower.ts`).
 */
export interface PillRoom {
  get: () => number;
  set: (px: number) => void;
  /** Tells the transcript of every change; returns the unsubscribe. */
  subscribe: (listener: (px: number) => void) => () => void;
}

export function createPillRoom(): PillRoom {
  let room = 0;
  const listeners = new Set<(px: number) => void>();
  return {
    get: () => room,
    set: (px) => {
      if (px === room) return;
      room = px;
      for (const listener of listeners) listener(px);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const PillRoomContext = createContext<PillRoom | null>(null);

export const PillRoomProvider = PillRoomContext.Provider;

/** The chat's pill room; null outside a chat. */
export function usePillRoom(): PillRoom | null {
  return useContext(PillRoomContext);
}

/** One pill room for a chat, for its provider. */
export function useNewPillRoom(): PillRoom {
  return useMemo(createPillRoom, []);
}

/**
 * Reports how far `pill` stands above the composer's stack, from layout: a transform (the pill slid away while the
 * reader is scrolled up) does not count. Call it when no size animation runs on the pill. In a hidden chat the pill has
 * no layout to read: the room stays as it was, right when the chat shows again.
 */
export function reportPillRoom(room: PillRoom | null, pill: HTMLElement): void {
  const stack = pill.closest(".chat-composer-stack");
  const slot = pill.offsetParent;
  if (!stack || !slot) return;
  room?.set(Math.max(0, stack.getBoundingClientRect().top - slot.getBoundingClientRect().top - pill.offsetTop));
}
