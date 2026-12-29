import { useState, type ComponentProps } from "react";
import { ImageLightbox } from "./image-lightbox";
import { useImageGallery } from "./image-gallery";
import { cn } from "./utils/cn";
import { WebPictureNotShown } from "./picture-not-shown";

/** `framed`: it fills the box it is drawn in (a reply's picture box, `thread-images.tsx`), fitted whole and never past its own size. */
type MessageImageProps = ComponentProps<"img"> & { node?: unknown; framed?: boolean };

/**
 * Whether the window may load `src` itself: bytes it already holds (`blob:`, `data:`) or its own pages. A picture on
 * the web never is: the computer that has the reply fetches it (`webPictures.ts`), and Markdown without that rule shows
 * a web picture as its link.
 */
export function isWindowImageSource(src: string): boolean {
  try {
    const url = new URL(src, window.location.href);
    return url.protocol === "blob:" || url.protocol === "data:" || url.origin === window.location.origin;
  } catch {
    return false;
  }
}

/**
 * An image in a reply. Clicking it, or Enter while focused, opens it large; Esc closes it. Inside a
 * conversation the preview steps through the conversation's other images; elsewhere it shows this one.
 */
export function MessageImage({ src, alt, className, node: _node, framed, ...props }: MessageImageProps) {
  const [open, setOpen] = useState(false);
  const gallery = useImageGallery();
  if (typeof src !== "string" || !src) return null;
  const label = alt?.trim() || undefined;
  if (!isWindowImageSource(src)) return /^https?:\/\//i.test(src) ? <WebPictureNotShown label={label} href={src} /> : null;
  const image = { id: src, url: src, filename: label };
  return (
    <>
      <button
        type="button"
        className={framed ? "an-md-image block h-full w-full cursor-zoom-in" : "an-md-image my-2 inline-block max-w-full cursor-zoom-in rounded-lg align-top"}
        aria-label={label ? `Open image: ${label}` : "Open image"}
        title={label}
        onClick={() => (gallery ? gallery.open(image) : setOpen(true))}
      >
        <img
          {...props}
          src={src}
          alt={alt ?? ""}
          loading="lazy"
          decoding="async"
          className={cn(framed ? "block h-full w-full object-scale-down" : "block max-w-full rounded-lg", className)}
        />
      </button>
      {!gallery && <ImageLightbox open={open} onClose={() => setOpen(false)} images={[image]} />}
    </>
  );
}
