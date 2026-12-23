import type { ReactNode } from "react";
import { SiteMarkIcon } from "./site-icons";
import { linkLabel, siteMarkForUrl, type SiteMark } from "./link-label";
import { parseThreadLink } from "../../../../shared/threadLink";
import { useAppStore } from "../../../stores/appStore";
import { markSiteFaviconBroken, useSiteFavicon } from "../../../lib/siteFavicons";

/** A short label stays on one line with its mark, so the mark never ends a line alone. */
const UNBROKEN_MAX = 24;

/** Brands whose official favicons are black glyphs on transparent backgrounds (invisible on dark themes). */
const MONOCHROME_BRAND_MARKS: ReadonlySet<SiteMark> = new Set([
  "github",
  "x",
  "openai",
  "anthropic",
  "notion",
  "vercel",
  "linear",
  "apple",
  "rust",
  "mdn",
  "wikipedia",
]);

/** The text of a link whose content is one piece of text, else null. */
function plainText(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.length === 1 && typeof children[0] === "string") return children[0];
  return null;
}

/** A bare thread address reads as the thread's title; one this window does not list keeps its address. */
function ThreadTitle({ threadId, text }: { threadId: string; text: string }) {
  const title = useAppStore((state) => state.threads.find((thread) => thread.id === threadId)?.name);
  return <>{title?.trim() || text}</>;
}

/**
 * The text a thread chip shows for a link: the link's own text, or nothing (the thread's title) when its text is the
 * address itself.
 */
export function threadLinkLabel(href: string, children: ReactNode): ReactNode | undefined {
  const text = plainText(children);
  if (text === href || (text !== null && !text.trim())) return undefined;
  return children ?? undefined;
}

/**
 * What goes inside a chat link (see link-label): the site's favicon (falling back to the monochrome
 * site mark) before a web link, and the short label of a bare GitHub address. Each surface keeps its
 * own anchor and routing.
 */
export function LinkLabel({ href, children }: { href: string; children?: ReactNode }) {
  const text = plainText(children);
  const threadId = text === href ? parseThreadLink(href) : null;
  const mark = threadId && text !== null ? null : siteMarkForUrl(href);
  const fetchIcon = mark !== null && !MONOCHROME_BRAND_MARKS.has(mark);
  const favicon = useSiteFavicon(fetchIcon ? href : null);
  if (threadId && text !== null) return <ThreadTitle threadId={threadId} text={text} />;
  const label = text === null ? children : linkLabel(href, text);
  if (!mark) return <>{label}</>;
  const unbroken = typeof label === "string" && label.length <= UNBROKEN_MAX;
  const icon = favicon.url && favicon.host ? (
    <img
      src={favicon.url}
      width={14}
      height={14}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="chat-link-mark chat-link-favicon"
      onError={() => markSiteFaviconBroken(favicon.host!)}
    />
  ) : (
    <SiteMarkIcon mark={mark} className="chat-link-mark" />
  );
  return (
    <span className={unbroken ? "chat-link-unbroken" : undefined}>
      {icon}
      {label}
    </span>
  );
}
