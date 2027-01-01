/**
 * Every internet address Mousse's own code names. Each host found in
 * a string in `src/**` is listed here once, as one of:
 * - `contacted`: Mousse itself connects to it, in the situations `when` names, sending what `sends` says;
 * - `link`: Mousse never connects to it itself: it opens in your browser when you click it, is shown
 *   as text, or is only a name (an XML namespace, a key in a file);
 * - `local`: this computer only (loopback sign-in callbacks, Mousse's own servers).
 *
 * `tests/privacy/noProductTelemetry.test.ts` fails on a host in the code that is not listed, and on a
 * contacted entry whose source files no longer name any of its hosts.
 */

export type OutboundKind = 'contacted' | 'link' | 'local'

export interface OutboundEntry {
  /** What it is. */
  label: string
  kind: OutboundKind
  hosts: readonly string[]
  /** `contacted`: when Mousse connects. */
  when?: string
  /** `contacted`: what the request carries, starting in lower case (it follows "Sends:"). */
  sends?: string
  /** `contacted`: the files (from the repository root) that make the request. */
  sources?: readonly string[]
  /**
   * `contacted` through a dependency rather than an address in Mousse's own code (a platform's SDK):
   * the package, which one of `sources` imports.
   */
  via?: string
}

export const OUTBOUND: readonly OutboundEntry[] = [
  {
    label: 'Mousse updates (GitHub)',
    kind: 'contacted',
    hosts: ['github.com'],
    when: 'In installed builds, when Mousse checks for an update and downloads one.',
    sends: 'a request for the newest release of your update channel.',
    sources: ['src/main/updates/index.ts']
  },
  {
    label: 'Git for Windows prerequisite (GitHub)',
    kind: 'contacted',
    hosts: ['github.com'],
    when: 'When the Windows desktop app starts its workspace service and neither Git on PATH nor the Mousse copy is available.',
    sends: 'a download request for the pinned MinGit release.',
    sources: ['src/main/mms/windowsGit.ts']
  },
  {
    label: 'Codex download (GitHub)',
    kind: 'contacted',
    hosts: ['github.com'],
    when: 'When you add Codex set up by Mousse, or Mousse updates that copy.',
    sends: 'a download request for the pinned Codex release.',
    sources: ['src/mms/harness/vendors/codex/release.ts']
  },
  {
    label: 'Mousse on another computer over SSH (GitHub)',
    kind: 'contacted',
    hosts: ['github.com'],
    when: 'When you set up Mousse on another computer over SSH: that computer downloads the release.',
    sends: 'a download request for that Mousse release.',
    sources: ['src/mms/net/ssh/scripts.ts']
  },
  {
    label: 'Mousse Extensions registry (GitHub)',
    kind: 'contacted',
    hosts: ['raw.githubusercontent.com'],
    when: 'About every six hours while Mousse runs, and when you open Extensions or check for updates there.',
    sends: 'a request for the signed official extensions catalog.',
    sources: ['src/mms/extensions/trust.ts']
  },
  {
    label: 'Google sign-in for extensions',
    kind: 'contacted',
    hosts: ['oauth2.googleapis.com'],
    when: 'Only when you connect a Google account to an extension with your own Google key: to finish the sign-in, to check on the Extensions page that it still works, and to end it when you disconnect, replace or delete the account.',
    sends: 'the sign-in code or token of that account. To finish or check it, also your Google key.',
    sources: ['src/mms/extensions/extensionAccounts.ts']
  },
  {
    label: 'ACP agent registry',
    kind: 'contacted',
    hosts: ['cdn.agentclientprotocol.com'],
    when: "When you browse or install agents in Add provider → More ACP agents, or open an added registry agent's settings: the registry list (downloaded again after five minutes) and the icons of listed agents that Mousse has not cached for their current version and icon. An icon that failed is tried once more after each new download of the list; one Mousse refused, only when the agent's version or icon changes. When you install OpenCode, and at most every six hours while Mousse’s own OpenCode is installed, to learn its newest release: the registry list only. At any other time: only the icon of an added agent that has none cached, once for each version or icon of it in the last downloaded list, and never the list itself.",
    sends: 'requests for the registry list and agent icons.',
    sources: ['src/mms/harness/agents/registry.ts', 'src/mms/harness/drivers/opencode.ts']
  },
  {
    label: 'npm registry',
    kind: 'contacted',
    hosts: ['registry.npmjs.org'],
    when: 'At most once a day, to learn the newest version of the agents you added; and when you install an agent published on npm.',
    sends: 'the names of the agent packages.',
    sources: ['src/mms/harness/latest.ts', 'src/mms/harness/agents/install.ts']
  },
  {
    label: 'Model lists of model APIs (npm registry, jsDelivr)',
    kind: 'contacted',
    hosts: ['registry.npmjs.org', 'cdn.jsdelivr.net'],
    when: 'When Mousse refreshes the models of the model APIs you added.',
    sends: 'the names of those providers.',
    sources: ['src/mms/providers/piCatalogOverlay.ts']
  },
  {
    label: 'Antigravity CLI download and update feed (Google)',
    kind: 'contacted',
    hosts: ['antigravity-cli-auto-updater-974169037036.us-central1.run.app', 'storage.googleapis.com'],
    when: 'Only on computers where Mousse runs Google\'s Antigravity CLI: when you install or update it, and at most every six hours to learn whether its release was withdrawn.',
    sends: 'a request for the release entry of this computer\'s system, and the download.',
    sources: ['src/mms/harness/acp/presets/antigravity/nativeRelease.ts', 'src/mms/harness/acp/presets/antigravity/AntigravityProviderService.ts']
  },
  {
    label: 'Voice models (Hugging Face)',
    kind: 'contacted',
    hosts: ['huggingface.co'],
    when: 'When you download a read-aloud or dictation model.',
    sends: 'a download request for the model files.',
    sources: ['src/shared/localModels.ts']
  },
  {
    label: 'Built-in web search and fetch tools (Exa, Parallel)',
    kind: 'contacted',
    hosts: ['mcp.exa.ai', 'search.parallel.ai'],
    when: 'When an agent uses Mousse\'s built-in keyless web search (or free fallback when enabled), or fetches a public web page. Installed search extensions disclose their own destinations separately on their extension page.',
    sends: 'the search words or the address to fetch (and any legacy saved key on an unmigrated profile).',
    sources: ['src/mms/orchestrator/WebTools.ts']
  },
  {
    label: 'Search for selected text (Google)',
    kind: 'contacted',
    hosts: ['www.google.com'],
    when: 'When you right-click selected text on a page in Mousse\'s browser and choose Search Google: the results open in a new tab there.',
    sends: 'the first 1,000 characters of the selected text, as a search in that tab.',
    sources: ['src/main/browser/pageMenu.ts']
  },
  {
    label: 'Interface font (Google Fonts)',
    kind: 'contacted',
    hosts: ['fonts.googleapis.com', 'fonts.gstatic.com'],
    when: 'When a Mousse window opens.',
    sends: 'a request for the font, as any web page makes.',
    sources: ['src/renderer/index.html']
  },
  {
    label: 'Link previews (YouTube, Instagram, Facebook)',
    kind: 'contacted',
    hosts: ['www.youtube.com', 'i.ytimg.com', 'www.instagram.com', 'www.facebook.com', 'fb.watch'],
    when: 'When a message you write or sent, in a bot\'s chat or a thread that is not private, has a link to a video, reel or post on one of these sites: once for each link, by the computer you use, or the one your phone is connected to. A preview it has not shown for 90 days is read again.',
    sends: 'a request for that public post, by an address made of its own id, and for its picture from the site\'s picture servers (ytimg.com, cdninstagram.com, fbcdn.net): no sign-in, no cookies, and nothing else of the message.',
    sources: ['src/shared/linkPreview.ts', 'src/mms/linkPreviews/readLinkPreview.ts']
  },
  {
    label: 'Images in pull requests (GitHub)',
    kind: 'contacted',
    hosts: ['camo.githubusercontent.com', 'private-user-images.githubusercontent.com'],
    when: 'When the pull request panel shows a description or comment with an image or video: one attached on GitHub, or GitHub\'s proxy copy of one from outside GitHub instead of the outside server.',
    sends: 'a request for it, as GitHub\'s own page makes.',
    sources: ['src/shared/pullRequestText.ts', 'src/renderer/components/PullRequestMarkdown.tsx']
  },
  {
    label: 'Photos of people on pull requests and issues (GitHub)',
    kind: 'contacted',
    hosts: ['avatars.githubusercontent.com'],
    when: 'When the GitHub tab shows someone: in a list, on a pull request or issue, or in its list of people to ask.',
    sends: 'a request for the small copy of that person\'s photo, as GitHub\'s own page makes.',
    sources: ['src/shared/pullRequestText.ts', 'src/renderer/components/PullRequestPickers.tsx']
  },
  {
    label: 'Pictures a pull request changes (GitHub)',
    kind: 'contacted',
    hosts: ['raw.githubusercontent.com'],
    when: 'When you open a changed picture under Files in the pull request panel.',
    sends: 'a request for the picture before and after, as GitHub\'s own page makes.',
    sources: ['src/mms/git/githubPullRequestFiles.ts', 'src/renderer/components/pullRequestFiles/PictureSides.tsx']
  },
  {
    label: 'Attachments in pull requests and issues (GitHub)',
    kind: 'contacted',
    hosts: ['private-user-images.githubusercontent.com'],
    when: 'When the pull request panel shows a description or comment with an image or video attached on GitHub, in a private repository too.',
    sends: 'a request for the file at the address GitHub gave your sign-in for it, which stops working after a few minutes.',
    sources: ['src/shared/pullRequestText.ts']
  },
  {
    label: 'Providers you set up',
    kind: 'contacted',
    hosts: ['api.anthropic.com', 'api.openai.com', 'auth.openai.com', 'opencode.ai', 'grok.com', 'cli-chat-proxy.grok.com', 'api.x.ai', 'ai-gateway.vercel.sh', 'openrouter.ai'],
    when: 'Only for a provider you added: Claude API key, ChatGPT sign-in in Mousse, OpenCode, Grok, Vercel AI Gateway, OpenRouter. Mousse reads what a Vercel AI Gateway or OpenRouter key has left and used about once an hour. Also when one of them writes thread titles or a suggested commit message.',
    sends: 'your chats, the provider sign-in (its key or token), and requests for its models and usage. A thread title sends an excerpt of the chat; a suggested commit message sends the changes in your repository.',
    sources: [
      'src/mms/harness/claude/apiKey.ts',
      'src/mms/harness/chatgpt/discovery.ts',
      'src/mms/providers/ProviderAuthService.ts',
      'src/mms/providers/openRouterCredits.ts',
      'src/mms/providers/vercelGatewayCredits.ts',
      'src/mms/providers/xaiBilling.ts'
    ]
  },
  {
    label: 'Online speech providers',
    kind: 'contacted',
    hosts: [
      'api.cartesia.ai', 'api.deepgram.com', 'api.elevenlabs.io', 'api.groq.com', 'api.inworld.ai',
      'api.mistral.ai', 'api.openai.com', 'openrouter.ai', 'api.sarvam.ai', 'api.soniox.com', 'stt-rt.soniox.com',
      'api.together.ai', 'ai-gateway.vercel.sh', 'api.grok.com'
    ],
    when: 'When you use an online listening or speaking model. While connected, Mousse checks OpenRouter’s public model lists and prices, your ElevenLabs voice list and, once a day or when you press Refresh, the model lists of Cartesia, Deepgram, ElevenLabs, Mistral, Soniox, Together AI and Vercel. About once an hour, Mousse also checks usage and remaining credit for connected ElevenLabs, OpenRouter and Vercel speech keys.',
    sends: 'your recording for transcription or the text to read aloud, along with the model, voice if selected and API key. OpenRouter and Vercel also pass the recording or text to the model provider. List and usage requests contain no recording or text, only your API key for that provider, and none for public OpenRouter lists.',
    sources: ['src/mms/providers/elevenLabsUsage.ts', 'src/mms/providers/voice/speechProviders.ts', 'src/mms/providers/voice/speechModelLists.ts', 'src/mms/providers/voice/openRouterVoices.ts', 'src/mms/providers/voice/elevenVoices.ts']
  },
  {
    label: 'Bug reports (Mousse and GitHub)',
    kind: 'contacted',
    hosts: ['api.mousse.work', 'api.github.com'],
    when: 'When you file a bug report from an error\'s Report button or approve an agent\'s draft, when Settings checks or withdraws a report you filed, and when an update says which of your reports it fixes. Anonymous reports (the default) go to Mousse, which files them on GitHub; with File with gh they go to GitHub with your sign-in.',
    sends: 'the report exactly as you saw it in the draft. To Mousse, also the app version, the system (Linux, macOS or Windows) and, to revoke one, the key Mousse gave for it; to GitHub, your GitHub sign-in when you file with your own account.',
    sources: ['src/mms/bugReports/BugReportService.ts']
  },
  {
    label: 'Services an agent reads with a saved key (GitHub, Stripe, Notion and others)',
    kind: 'contacted',
    hosts: ['api.github.com', 'api.stripe.com', 'api.notion.com', 'api.openai.com', 'api.anthropic.com', 'huggingface.co'],
    when: 'Only when an agent reads one of these services with a key you saved and bound to it in Settings → Secrets.',
    sends: 'a read request (GET or HEAD) to the paths that service allows, with your saved key.',
    sources: ['src/shared/secretServices.ts', 'src/mms/secrets/secretFetch.ts']
  },
  {
    label: 'Claude Code installer (Anthropic)',
    kind: 'contacted',
    hosts: ['downloads.claude.ai'],
    when: 'When you press Install on Claude Code.',
    sends: 'a download request for the newest version for your system.',
    sources: ['src/mms/harness/claude/nativeInstall.ts']
  },
  {
    label: 'Computer use driver (Cua)',
    kind: 'contacted',
    hosts: ['cua.ai'],
    when: 'When you install the computer use driver from Mousse, and when Mousse updates the driver it found to the version this Mousse uses.',
    sends: 'a download request for the driver\'s official installer, which then downloads that version of the driver.',
    sources: ['src/shared/computerUse.ts', 'src/mms/computerUse/ComputerUseDriver.ts']
  },
  {
    label: 'Mousse ID',
    kind: 'contacted',
    hosts: ['api.mousse.work'],
    when: 'When you sign in to Mousse ID under Settings, Devices, and while you stay signed in: the networking helper asks Mousse ID for your plan and hosted relay access. If you chose a picture there and are in a Group, Mousse also loads that picture and puts it into your Groups. MOUSSE_NET_PLUS_URL=off turns it off.',
    sends: 'your Mousse ID sign-in and requests for your plan and hosted relay access; never your threads, messages or files.',
    sources: ['src/mms/netEngine/plusAddress.ts', 'src/mms/groups/pictures/mainPicture.ts']
  },
  {
    label: 'Links and names Mousse never connects to',
    kind: 'link',
    hosts: [
      'accounts.google.com', 'agentclientprotocol.com', 'antigravity.google', 'api.example.com', 'auth.x.ai', 'chatgpt.com', 'code.claude.com',
      'dash.cloudflare.com', 'dash.mousse.work', 'example.com', 'example.invalid', 'host', 'login.cloudflareaccess.org', 'mail.google.com', 'name.example.com', 'plus.example.com',
      'unavailable.invalid', 'www.apple.com', 'www.googleapis.com', 'www.w3.org'
    ]
  },
  {
    label: 'This computer',
    kind: 'local',
    hosts: ['127.0.0.1', 'localhost']
  }
]
