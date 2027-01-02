import { isBlockedIp } from './is-blocked-ip.js';

describe('isBlockedIp', () => {
  it('blocks IPv4 loopback, private, CGNAT, link-local/metadata, multicast, and unspecified ranges', () => {
    for (const ip of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }
  });

  it('treats the platform address of Azure as private, and its neighbours as public', () => {
    expect(isBlockedIp('168.63.129.16')).toBe(true);
    expect(isBlockedIp('::ffff:168.63.129.16')).toBe(true);
    expect(isBlockedIp('168.63.129.15')).toBe(false);
    expect(isBlockedIp('168.63.129.17')).toBe(false);
  });

  it('blocks IPv6 loopback, ULA, link-local, IPv4-mapped, IPv4-compatible, Teredo, discard, docs, and benchmark ranges', () => {
    for (const ip of [
      '::',
      '::1',
      '::7f00:1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '64:ff9b::1',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2001:2::1',
      '2001:db8::1',
      '2002:7f00:1::',
    ]) {
      expect(isBlockedIp(ip)).toBe(true);
    }
  });

  it('fails closed on unparseable literals and allows public IPv4/IPv6 addresses', () => {
    expect(isBlockedIp('not-an-ip')).toBe(true);
    expect(isBlockedIp('')).toBe(true);
    expect(isBlockedIp('8.8.8.8')).toBe(false);
    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
  });
});
