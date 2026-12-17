import { expect, it } from 'vitest'

const names = 'folder folderid parent parentid path dir directory channel channelid repo repository owner project projectid calendar calendarid list listid board to recipient recipients email space spaceid database databaseid drive driveid cc bcc from sender replyto url uri link webhook endpoint host domain account accountid address destination target remote branch'.split(' ')

import { argumentContract } from '../../src/mms/bots/actions/BotAlone'
it.each([
  '192.168.1.20', '2001:db8::1', '2001:0:0:0:0:0:0:1', '127.0.0.1:8080',
  'owner＠example.test', 'evil．com', 'evil。com', '\\\\evil\\share', 'tel:+12025550123',
  'sms:+12025550123', 'http:/localhost', '123:8080', 'evil:8080/x', 'evil.c0m', 'ev\u200bil.com', 'evil\u200b.com', 'evil . com', 'evil .com'
])('E1 r2 address-like content stays exact: %s', body => {
  expect(argumentContract({ body }, 'test-key').tokens.body).toHaveLength(1)
})
