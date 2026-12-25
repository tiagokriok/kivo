const MAX_LENGTH = 2_048
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/
const PRIVATE_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|test|invalid)$/

// Anyone can submit a link, so the server only opens public https hostnames. Used on the
// submitted url and again on every redirect.
export function parseArticleUrl(input: string, base?: URL): URL | undefined {
  if (input.length > MAX_LENGTH || !URL.canParse(input, base?.href)) return undefined
  const url = new URL(input, base?.href)
  const host = url.hostname.replace(/\.$/, '')
  // The URL parser already turned 0x7f.1, 2130706433 and friends into dotted decimals.
  const isIp = IPV4.test(host) || host.startsWith('[')
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return undefined
  if (isIp || !host.includes('.') || PRIVATE_SUFFIX.test(host)) return undefined
  url.hash = ''
  return url
}
