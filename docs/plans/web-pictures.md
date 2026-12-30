# Pictures from the web in replies, cards and applets

## Problem

A bot's chat showed `![…](https://…)` as a link that never loaded, which hurt most after web searches, whose results come with picture addresses. A thread's reply loaded the same picture straight from the window, with no size or type limit and no guard against private network addresses. The renderer has no Content-Security-Policy, so nothing else stopped it.

Rules the design keeps:

1. The window never requests a picture from the web. It shows only bytes the service hands it (`blob:` or `data:`).
2. The service fetches only `https:` addresses on port 443, with no cookies, credentials or referrer, under a timeout and a size cap, and keeps the bytes only when they are PNG, JPEG, GIF or WebP by their first bytes.
3. No fetch reaches a private, loopback, link-local or carrier-NAT address, through DNS or through a redirect.
4. Neither the window, an applet's page nor another computer can make a service fetch an address of its own choosing: only an address a stored reply of that chat or thread shows as a picture, in its words, in a card or in an applet.
5. Another computer gets a picture only with its access to the bot or thread checked, on every request.
6. Each picture is loading, shown, or failed with a reason.

## Decision

The service of the computer that has the reply owns every picture from the web its replies show:

- **`publicImageFetch`** (`src/mms/net-public/publicImageFetch.ts`) is the only fetcher. Each hop is `https:` on port 443. Every DNS answer must be public (`isPublicAddress`), and the connection is pinned to the checked address. A redirect is a new hop with the same checks, at most 3, all under one 15 s deadline. The body stops at 8 MB, or as soon as its first bytes are not a picture.
- **`WebPictures`** (`src/mms/webPictures/WebPictures.ts`) is the only keep: `<profileHome>/web-pictures/<bot|thread>/<hash of the chat>/<hash of the address>`. It keeps one copy per chat and address, never shared between chats. It holds 256 MB and 2,000 pictures in all, the least recently shown go first, and a failure is remembered for 10 minutes. It drops a chat's copies when the chat is cleared, reset or deleted, and a read under way for that chat keeps nothing.
- **Reads name a reply, never an address.** `bots.chat.webPicture {botId, messageId, src, offset}` serves a bot's message, written by the bot. `thread.replyImage` (its wire unchanged) serves an assistant reply. Each checks that the reply shows that address as a picture (`replyWebImage`), fetches it, and checks the reply again before answering.
- **Other computers use the existing routes.** A bot of another computer is read through `BotRouter` to the bot's computer, where the remote row's access gate runs on every page and again after the fetch. A thread of another computer is read through the routed `thread.replyImage`. The viewing computer keeps what a bot's message was handed, by its hash, and shows it again without asking (`docs/bots.md`, "Copies by their bytes"); a thread's pictures stay in the window's memory.
- **Window.** `botImageSource` tells `web` (`https:`) from `link` (`http:`). Bot chats (`BotMarkdownImage`) and threads (`ThreadMarkdownImage`) read through `useWebPicture`, which uses the shared `pictureLoad.ts` states in a line of their own (4 at once), apart from other computers' pictures. `MessageImage` itself refuses to load any address outside the window's own pages and bytes, so Markdown without an image rule shows a web picture as its link. A failure shows "Couldn't load", or why, beside the link.

## Cards and applets

- **A gallery card** names a picture by its `https:` address in place of a file's path. It is no file of the message. The chat reads it as it reads one in the words, `bots.chat.webPicture` with the message that shows the card, so a bot of another computer needs nothing new.
- **An HTML card's page has no network either.** The window reads the pictures its source writes out (`cardWebPictures`, the applet's rule below) as it reads a gallery's, by the message, and hands the page their bytes. The page's own policy refuses every address, so a picture that can't be read shows its `alt`.
- **An applet's page still has no network.** Mousse reads its source for addresses written out whole where a picture goes (`appletWebPictures`, `src/shared/appletPictures.ts`), leaving out comments: an `<img>` and the like, a CSS `url(…)`, or a string in its JavaScript or data whose name or address says it is a picture. The service fetches those, and the page's own session answers its `https:` requests from their bytes and refuses the rest (`src/main/applets/README.md`). A window reads them with `applets.picture`, by the applet, which checks the address against that applet's stored source. An applet of another computer's bot reads them with `bots.chat.webPicture`, by the message that shows it.
- **A plain link is never fetched.** Reading an address can do what it is for (unsubscribe, confirm), so a string counts only when it is a picture's. The one exception is a public YouTube, Instagram or Facebook post in a message the person sent: its preview asks that site about an address rebuilt from the post's id (`src/shared/linkPreview.ts`), never the link as typed.
- **An exported HTML file** holds its pictures as `data:` and asks the web for nothing. It runs in a browser, without the locks an applet's page has in Mousse, as before.

What an address can give away:

- **The request itself** tells the site this computer's internet address and about when the picture was first shown. It carries no cookies, no referrer and nothing of the owner's, and it is sent once per chat while the copy is kept.
- **An address an agent builds from private words** can carry them out, as `web_fetch` and a picture in a reply can. Nothing in Mousse can tell such an address from any other, so cards and applets open no new way out, and close none. A bot's instructions tell it never to put anything private into an address it fetches or shows.
- **What a person types into an applet can't leave.** Every listed picture is read once as the page starts, whatever the page then does, and an address the page puts together is refused. So neither which addresses are asked for nor when depends on anything typed, clicked or saved. The page is also served with an empty `Connection-Allowlist`: it names no host the page may connect to.

## How it was chosen

Design level 3. Two proposals were written independently; Gemini was unavailable. A council of three judged them against the rubric. Two members chose B, the design above. One chose A, which kept a copy on the viewing computer on disk through the existing remote-file copies. B won because that copy could still show a picture to a device whose access was taken away while the bot's computer was offline.

Taken from A:

- the separate `https`-only fetcher, which leaves `publicFetch` and its callers unchanged
- one copy per chat and address, rather than per message
- early stops on size and type
- the 8 MB cap, rather than B's 2 MB, which fails many ordinary photos
- the docs update

The bot's guidance line combines the council's wording.

Declined:

- **Keep pictures in replies written before this change as links.** Bots could already fetch any public address with `web_fetch`, without asking, so an old reply's address opens no new way out. The owner asked for web pictures to show.
- **Use a Markdown parser in the service to match reference-style images.** The window draws only what `markdownImages` matches, and a reference-style image falls back to its link.

## Known limits

- A remote reply trimmed to fit a page can drop a picture near its end.
- A thread viewer from before this change still loads the address itself, until it updates.

- An applet or a card shows PNG, JPEG, GIF and WebP only, as a reply does.
- At most 64 pictures and 64 MB of them load in one applet.
- An applet of another computer's bot, opened from the copy here while that computer is away, has only the pictures it showed here before.

Worth revisiting when the phone app shows bot chat pictures. It would name a reply and read through the same calls.
