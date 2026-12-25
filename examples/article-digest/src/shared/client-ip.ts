// One IPv6 customer usually holds a whole /64, so the last four groups are not counted.
const ipv6Network = (ip: string) => {
  const [head = '', tail] = ip.split('::')
  const groups = head.split(':').filter(Boolean)
  if (tail !== undefined) {
    const rest = tail.split(':').filter(Boolean)
    while (groups.length + rest.length < 8) groups.push('0')
    groups.push(...rest)
  }
  return groups.slice(0, 4).join(':')
}

// Cloudflare sets the header itself, so a client cannot choose its value.
export function clientNetwork(headers: Headers): string {
  const ip = headers.get('cf-connecting-ip')?.toLowerCase()
  if (!ip) return 'unknown'
  return ip.includes(':') ? ipv6Network(ip) : ip
}
