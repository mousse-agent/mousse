import { Image as ImageIcon } from "../../../lib/icons";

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
