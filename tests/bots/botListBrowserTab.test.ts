/**
 * A bot's entry in the bots list names its open browser tab (`BotSummary.browser`), for the phone: the page's title and
 * its host alone, while a tab is open, and nothing once it closes. The in-app tab's page comes from the window's report
 * (`browser.attachments.botTab` `page`, kept on the daemon's tab registration); the browser without a window's from the
 * calls of the run that has it open. A change sends the list again once the tab settles, only when the entry changed.
 *
 * `asks` is not sent yet: no test here sets it.
 */
import { describe, expect, it } from 'vitest'
import { botTabPage } from '../../src/shared/browser/host'

describe('the page a bot tab report names', () => {
  // Host alone, never the address; a title that is only the address names nothing.
  it.each([
    ['https://mail.example.com:8443/inbox?u=me#top', 'Inbox (3)', { title: 'Inbox (3)', site: 'mail.example.com' }],
    ['about:blank', '', { title: '', site: '' }],
    ['about:blank', 'about:blank', { title: '', site: '' }],
    ['https://example.com/private/path?token=x', 'https://example.com/private/path?token=x', { title: '', site: 'example.com' }],
    ['https://example.com/private/path', 'example.com/private/path', { title: '', site: 'example.com' }],
    ['https://example.com/', 'Note: example', { title: 'Note: example', site: 'example.com' }],
    ['not an address', 'Page', { title: 'Page', site: '' }],
    ['https://example.com/', 'x'.repeat(500), { title: 'x'.repeat(200), site: 'example.com' }]
  ])('%s titled %j', (url, title, page) => {
    expect(botTabPage(url, title)).toEqual(page)
  })
})
