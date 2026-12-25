import { expect, it } from 'vitest'
import { clientNetwork } from './client-ip'

const networkOf = (ip: string) => clientNetwork(new Headers({ 'cf-connecting-ip': ip }))

it('keeps an IPv4 address', () => {
  expect(networkOf('203.0.113.7')).toBe('203.0.113.7')
})

it.each([
  ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2'],
  ['2001:DB8:1:2::9', '2001:db8:1:2'],
  ['2001:db8::1', '2001:db8:0:0'],
  ['::1', '0:0:0:0'],
])('groups IPv6 %s by its /64', (ip, network) => {
  expect(networkOf(ip)).toBe(network)
})

it('ignores headers a client can set', () => {
  expect(clientNetwork(new Headers({ 'x-forwarded-for': '203.0.113.7' }))).toBe('unknown')
})
