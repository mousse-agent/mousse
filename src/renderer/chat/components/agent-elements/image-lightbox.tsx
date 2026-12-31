"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { modalBackdrop } from "../../../lib/modalBackdrop";
import { ImageZoomControls, ImageZoomView, useImageZoom } from "../../../components/fileViewer/imageZoom";
import { coverMotion } from "../../../lib/offscreenMotion";
import { createPortal } from "react-dom";
import {
  IconChevronLeft,
  IconChevronRight,
  IconX,
} from "../../../lib/icons";

export type LightboxImage = {
  /** Stable identifier — used for keys and to know which image is active. */
  id: string;
  /** Resolvable image URL (https / data: / blob:). */
  url: string;
  /** Optional filename used for the alt text. */
  filename?: string;
  /** The image's file on this computer, when it has one (a bot's picture): what `actions` act on. */
  path?: string;
  /**
   * The picture as its file is, when `url` is a smaller drawing of it (a picture of another computer's bot): read when
   * the preview shows it, which shows `url` until then.
   */
  original?: () => Promise<string | undefined>;
  /** The picture's own size, so its box in the preview stays the same when the original replaces the drawing. */
  size?: { width: number; height: number };
};

export type ImageLightboxProps = {
  /** Whether the overlay is open. */
  open: boolean;
  /** Close handler — wired to the X button and the Esc key; a click beside the image does nothing. */
  onClose: () => void;
  /** Full set of images for gallery navigation. */
  images: LightboxImage[];
  /** Index in `images` to start on. */
  initialIndex?: number;
  /** Buttons of the caller's own beside Close, for the image shown (a bot's picture: Save, Show in folder). */
  actions?: (image: LightboxImage) => ReactNode;
  /** Shows every image small along the bottom instead of the counter, to pick one from (a handful at most). */
  thumbnails?: boolean;
};

/** Room (px) around the fitted image for the arrows, Close and the bar; with thumbnails, for their row too. */
const ROOM = { x: 88, top: 64, bottom: 64 };
const ROOM_THUMBNAILS = { x: 88, top: 64, bottom: 152 };

/** How far (px) a two-finger sideways swipe travels before it turns the image. */
const SWIPE_DISTANCE = 60;
/** A swipe ends when no wheel event has come for this long (ms); one swipe turns one image. */
const SWIPE_END_MS = 220;

/** Loads an image in the background, so showing it next is instant. */
function preload(url: string | undefined) {
  if (!url || typeof Image === "undefined") return;
  const image = new Image();
  image.decoding = "async";
  image.src = url;
}

/**
 * Portal-based fullscreen image preview. Renders to `document.body` so it
 * escapes any clipping/transform/stacking context. With more than one image,
 * Previous and Next sit at the edges (also the arrow keys and a sideways
 * two-finger swipe), with "3 / 12" under the image; the first and last image
 * have no arrow past them. The bar under the image zooms it, as do the zoom
 * keys, Control with the wheel, a pinch and a click on it; a zoomed image is
 * dragged or scrolled to move it.
 */
export function ImageLightbox({
  open,
  onClose,
  images,
  initialIndex = 0,
  actions,
  thumbnails = false,
}: ImageLightboxProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const count = images.length;
  const hasMultipleImages = count > 1;
  const index = Math.min(Math.max(currentIndex, 0), Math.max(count - 1, 0));
  const hasPrevious = index > 0;
  const hasNext = index < count - 1;

  // Sync the active index whenever the consumer re-opens with a new initial.
  useEffect(() => {
    if (open) setCurrentIndex(initialIndex);
  }, [open, initialIndex]);

  const goToPrevious = useCallback(
    () => setCurrentIndex((prev) => Math.max(0, Math.min(prev, count - 1) - 1)),
    [count],
  );

  const goToNext = useCallback(
    () => setCurrentIndex((prev) => Math.min(count - 1, Math.max(prev, 0) + 1)),
    [count],
  );

  // Esc / arrow-key navigation. Capture phase so we beat any local handlers
  // (e.g. an Editor that swallows Esc, or the transcript scrolling on arrows).
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      switch (event.key) {
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          onClose();
          break;
        case "ArrowLeft":
        case "ArrowRight":
          if (!hasMultipleImages) break;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "ArrowLeft") goToPrevious();
          else goToNext();
          break;
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, hasMultipleImages, onClose, goToPrevious, goToNext]);

  // Keyboard focus moves to Close while open and returns to the image that opened it.
  const closeButton = useRef<HTMLButtonElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const uncover = coverMotion(overlay.current);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButton.current?.focus();
    return () => {
      uncover?.();
      opener?.focus();
    };
  }, [open]);

  // An arrow that goes away at the first or last image takes the focus with it: keep it in the preview.
  useEffect(() => {
    if (!open) return;
    if (!overlay.current?.contains(document.activeElement)) closeButton.current?.focus();
  }, [open, index]);

  // The images either side load in the background, so switching is instant.
  useEffect(() => {
    if (!open) return;
    preload(images[index - 1]?.url);
    preload(images[index + 1]?.url);
  }, [open, images, index]);

  // A smaller drawing shows at once; the picture as its file is replaces it once read.
  const [originals, setOriginals] = useState<Record<string, string>>({});
  const shownImage = open ? images[index] : undefined;
  useEffect(() => {
    if (!shownImage?.original || originals[shownImage.id]) return;
    let live = true;
    void shownImage.original().then((url) => {
      if (live && url) setOriginals((was) => ({ ...was, [shownImage.id]: url }));
    });
    return () => {
      live = false;
    };
    // The image's id names it: a new set with the same picture reads nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownImage?.id]);

  const withThumbnails = hasMultipleImages && thumbnails;
  const zoom = useImageZoom(overlay, {
    id: shownImage?.id ?? "",
    room: withThumbnails ? ROOM_THUMBNAILS : ROOM,
    size: shownImage?.size,
    ownKeys: true,
  });

  // Lock body scroll while open so the page underneath doesn't move.
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  // A two-finger sideways swipe on a trackpad turns one image per swipe; on a zoomed image it moves the image.
  const swipe = useRef({ distance: 0, turned: false, timer: 0 });
  useEffect(() => () => window.clearTimeout(swipe.current.timer), []);
  const handleWheel = (event: React.WheelEvent) => {
    if (!hasMultipleImages || event.ctrlKey || zoom.larger) return;
    const state = swipe.current;
    window.clearTimeout(state.timer);
    state.timer = window.setTimeout(() => {
      state.distance = 0;
      state.turned = false;
    }, SWIPE_END_MS);
    if (state.turned || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    state.distance += event.deltaX;
    if (Math.abs(state.distance) < SWIPE_DISTANCE) return;
    state.turned = true;
    if (state.distance > 0) goToNext();
    else goToPrevious();
  };

  if (typeof document === "undefined") return null;
  if (!open) return null;
  const currentImage = images[index];
  if (!currentImage?.url) return null;
  const shownUrl = originals[currentImage.id] ?? currentImage.url;

  // A tall strip at each edge: the whole strip is the button. Its chevron always shows, faint, with no
  // background, and brightens on hover or focus. The looks sit on an inner span, as the app's base button
  // style would win over them on the button itself.
  const edge =
    "image-preview-edge group/edge absolute top-16 bottom-16 z-10 flex w-20 items-center justify-center outline-none";
  const arrow =
    "inline-flex size-10 items-center justify-center rounded-lg text-white/45 transition-colors group-hover/edge:text-white group-focus-visible/edge:text-white" +
    // Over a zoomed image, which may be as light as the chevron.
    (zoom.larger ? " bg-neutral-800/80 text-white/80" : "");

  return createPortal(
    <div
      ref={overlay}
      role="dialog"
      aria-modal="true"
      aria-label={currentImage.filename ?? "Image"}
      tabIndex={-1}
      className={`image-preview-overlay fixed inset-0 z-50 flex outline-none ${thumbnails ? "bg-black" : "bg-black/90 backdrop-blur-sm"}`}
      {...modalBackdrop}
      onWheel={handleWheel}
    >
      <button
        ref={closeButton}
        type="button"
        onClick={onClose}
        aria-label="Close fullscreen (Esc)"
        className="group/close absolute top-4 right-4 z-10 outline-none"
      >
        <span className="inline-flex size-9 items-center justify-center rounded-full bg-neutral-800/80 text-white/80 transition-colors group-hover/close:bg-neutral-700 group-hover/close:text-white group-focus-visible/close:bg-neutral-700 group-focus-visible/close:text-white">
          <IconX className="size-4" />
        </span>
      </button>

      {actions && (
        <div className="image-preview-actions absolute top-4 right-16 z-10 flex gap-2">
          {actions(currentImage)}
        </div>
      )}

      {hasPrevious && (
        <button
          type="button"
          onClick={goToPrevious}
          aria-label="Previous image (←)"
          className={`${edge} left-0`}
        >
          <span className={arrow}>
            <IconChevronLeft className="size-6" />
          </span>
        </button>
      )}

      <ImageZoomView
        key={currentImage.id}
        zoom={zoom}
        src={shownUrl}
        alt={currentImage.filename ?? "Image preview"}
        size={currentImage.size}
      />

      {hasNext && (
        <button
          type="button"
          onClick={goToNext}
          aria-label="Next image (→)"
          className={`${edge} right-0`}
        >
          <span className={arrow}>
            <IconChevronRight className="size-6" />
          </span>
        </button>
      )}

      {withThumbnails && (
        <div className="image-preview-thumbs absolute bottom-6 left-1/2 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 gap-2.5">
          {images.map((image, at) => (
            <button
              key={image.id}
              type="button"
              aria-label={image.filename ?? `Image ${at + 1}`}
              aria-current={at === index}
              onClick={() => setCurrentIndex(at)}
            >
              <img src={image.url} alt="" draggable={false} />
            </button>
          ))}
        </div>
      )}

      <div
        role="toolbar"
        aria-label="Picture controls"
        className={`image-preview-bar absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-neutral-800/95 px-2 py-1 ${withThumbnails ? "bottom-[107px]" : "bottom-4"}`}
      >
        {hasMultipleImages && !thumbnails && (
          <span
            className="image-preview-counter px-1.5 text-xs tabular-nums text-white/75"
            aria-live="polite"
          >
            {index + 1} / {count}
          </span>
        )}
        <ImageZoomControls zoom={zoom} />
      </div>
    </div>,
    document.body,
  );
}
