import { Image as ImageIcon } from "../../../lib/icons";
import { routeLink } from "../../../utils/chatLinks";

/**
 * A picture that can't be shown: its name, quiet, and why when that is known ("File not found", "Laptop is
 * offline"), in place of the picture.
 */
export function PictureNotShown({ label, title, why }: { label?: string; title?: string; why?: string }) {
  const text = label?.trim() || "Image";
  return (
    <span className="an-md-image-blocked" role="img" aria-label={why ? `${text} (can't be shown: ${why})` : `${text} (can't be shown)`} title={title ?? "This image can't be shown"}>
      <ImageIcon size={13} aria-hidden />
      <span>{text}</span>
      {why && <span className="an-md-image-why">{why}</span>}
    </span>
  );
}

/**
 * A picture from the web that can't be shown: why, and its address as a link that opens in the person's own browser
 * (the picture itself is never loaded by the window). `href` is an `https:` address (`webPictureLink`).
 */
export function WebPictureNotShown({ label, href, why }: { label?: string; href: string; why?: string }) {
  let host = href;
  try {
    host = new URL(href).hostname;
  } catch {
    // Shown as written.
  }
  const text = label?.trim() || host;
  return (
    <a
      className="an-md-image-blocked an-md-image-web"
      // A picture's alt text, as the thread's search index reads it: not part of the words.
      data-find-ignore
      href={href}
      title={href}
      aria-label={why ? `${text} (${why}, open link)` : `${text} (open link)`}
      onClick={(event) => {
        event.preventDefault();
        routeLink(href);
      }}
    >
      <ImageIcon size={13} aria-hidden />
      <span>{text}</span>
      {why && <span className="an-md-image-why">{why}</span>}
    </a>
  );
}

/**
 * A picture being read (a file, another computer's, or one from the web): a quiet box in its place, so the reply says
 * it is coming and the words around it move less when it arrives. `boxRef`: for reading it once it is near the view.
 */
export function PictureLoading({ label, boxRef }: { label?: string; boxRef?: (element: HTMLElement | null) => void }) {
  const text = label?.trim() || "Picture";
  return <span ref={boxRef} className="an-md-image-loading" role="img" aria-busy="true" aria-label={`${text} (loading)`} title={text} />;
}
