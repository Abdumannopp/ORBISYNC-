// Server-side request forgery guard: decides whether an address a company gave us (a mail server, for now)
// points into a private, loopback, link-local or otherwise special network. Uses net.BlockList so every
// textual form of an address (::ffff:127.0.0.1, ::ffff:7f00:1, 0x7f.1, ...) is compared as a number.
const net = require('node:net');

const blocked = new net.BlockList();
const v4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
];
for (const [address, prefix] of v4) blocked.addSubnet(address, prefix, 'ipv4');
const v6 = [
  ['::', 128], ['::1', 128], ['::', 96], // unspecified, loopback, IPv4-compatible (deprecated)
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], // NAT64: can reach private IPv4 behind a translator
  ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], // discard, Teredo, documentation, 6to4
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
];
for (const [address, prefix] of v6) blocked.addSubnet(address, prefix, 'ipv6');

// IPv4-mapped IPv6 (::ffff:a.b.c.d in any spelling) is judged by its IPv4 part.
function mappedIpv4(ip) {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const high = parseInt(hex[1], 16); const low = parseInt(hex[2], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return null;
}

function isPrivateAddress(address) {
  const ip = String(address || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = mappedIpv4(ip);
  if (mapped) return blocked.check(mapped, 'ipv4');
  if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return blocked.check(ip, 'ipv6');
  return true; // not an IP address at all: refuse rather than guess
}

module.exports = { isPrivateAddress };
