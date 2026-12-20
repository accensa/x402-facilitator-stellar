/**
 * assertHttpUrl refuses hosts on the machine's own network (#895).
 *
 * The scheme check only keeps out `file:` and `data:`. `http://127.0.0.1:8080/`,
 * `http://169.254.169.254/latest/meta-data/` and `http://10.0.0.5/` passed it,
 * so any tool that fetched a validated URL could be pointed at the host network,
 * the cloud metadata service or another pod by whatever supplied the URL.
 *
 * Every range edge is tested from both sides: a block that is one address too
 * wide refuses a real public host, and one too narrow leaves the hole open.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCKED_ADDRESS_RANGES,
  McpInputError,
  assertHttpUrl,
  assertResolvesToPublicAddress,
  isBlockedAddress,
} from '../src/mcp/sanitize.js';

const BLOCKED_MESSAGE = /must not point at a loopback, link-local, private or metadata address/;

function refused(url) {
  assert.throws(
    () => assertHttpUrl(url),
    err => {
      assert.ok(err instanceof McpInputError, `${url}: expected McpInputError`);
      assert.match(err.message, BLOCKED_MESSAGE, url);
      assert.equal(err.isToolError, true);
      assert.equal(err.payload.field, 'url');
      return true;
    },
    `${url} must be refused`,
  );
}

function accepted(url) {
  assert.doesNotThrow(() => assertHttpUrl(url), `${url} must be accepted`);
}

describe('the three addresses the issue names', () => {
  for (const url of [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/',
  ]) {
    test(`${url} is refused`, () => refused(url));
  }
});

describe('IPv4 ranges, both sides of each edge', () => {
  const blocked = [
    '0.0.0.0',
    '0.255.255.255',
    '10.0.0.0',
    '10.255.255.255',
    '100.64.0.0',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.0.0',
    '169.254.169.254',
    '169.254.255.255',
    '172.16.0.0',
    '172.31.255.255',
    '192.0.0.8',
    '192.168.0.1',
    '192.168.255.255',
    '198.18.0.1',
    '198.19.255.255',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
  ];
  const allowed = [
    '1.0.0.1',
    '8.8.8.8',
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.1',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.0.1.1',
    '192.167.255.255',
    '192.169.0.0',
    '198.17.255.255',
    '198.20.0.0',
    '223.255.255.255',
  ];
  for (const ip of blocked) test(`${ip} is refused`, () => refused(`http://${ip}/`));
  for (const ip of allowed) test(`${ip} is accepted`, () => accepted(`https://${ip}/x`));
});

describe('IPv6 ranges', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456:789a::1']) {
    test(`[${ip}] is refused`, () => refused(`http://[${ip}]/`));
  }
  for (const ip of ['fec0::1', 'ff02::1', 'ff05::2']) {
    test(`[${ip}] (site-local, multicast) is refused`, () => refused(`http://[${ip}]:8080/`));
  }
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', 'fe7f::1', 'fb00::1']) {
    test(`[${ip}] is accepted`, () => accepted(`https://[${ip}]/`));
  }
});

describe('IPv4-mapped and IPv4-compatible IPv6 forms', () => {
  for (const host of [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.5',
    '::ffff:a00:5',
    '::ffff:192.168.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    '::127.0.0.1',
    '::10.0.0.5',
  ]) {
    test(`[${host}] is refused`, () => refused(`http://[${host}]/`));
  }
  test('a mapped public address is still accepted', () => {
    accepted('https://[::ffff:8.8.8.8]/');
    accepted('https://[::ffff:808:808]/');
  });
});

describe('alternate IPv4 spellings reach the same address', () => {
  // WHATWG URL parsing normalises these to dotted decimal before the host check.
  for (const [spelling, meaning] of [
    ['2130706433', '127.0.0.1'],
    ['0x7f000001', '127.0.0.1'],
    ['0177.0.0.1', '127.0.0.1'],
    ['127.1', '127.0.0.1'],
    ['0x7f.0.0.1', '127.0.0.1'],
    ['2852039166', '169.254.169.254'],
    ['0xa9fea9fe', '169.254.169.254'],
    ['167772165', '10.0.0.5'],
    ['0', '0.0.0.0'],
  ]) {
    test(`${spelling} (${meaning}) is refused`, () => refused(`http://${spelling}/`));
  }
});

describe('host names that mean the local network', () => {
  for (const host of [
    'localhost',
    'LOCALHOST',
    'localhost.',
    'app.localhost',
    'printer.local',
    'svc.cluster.local',
    'metadata.google.internal',
    'db.internal',
    'box.localdomain',
    'router.home.arpa',
    'metadata',
    'redis',
    'kubernetes',
  ]) {
    test(`${host} is refused`, () => refused(`http://${host}/`));
  }
  for (const host of [
    'example.com',
    'seller.example.com',
    'localhost.example.com',
    'notlocalhost.com',
    'internal.example.com',
    'local.example.org',
    '127.0.0.1.example.com',
    'xn--bcher-kva.example',
  ]) {
    test(`${host} is accepted`, () => accepted(`https://${host}/pay`));
  }
});

describe('the scheme and the host are still checked', () => {
  test('a non-http scheme is still refused first', () => {
    assert.throws(() => assertHttpUrl('file:///etc/passwd'), /must use one of/);
    assert.throws(() => assertHttpUrl('gopher://127.0.0.1/'), /must use one of/);
  });

  test('a missing host and a non-URL are still refused', () => {
    assert.throws(() => assertHttpUrl('http://'), /absolute URL/);
    assert.throws(() => assertHttpUrl('not a url'), /absolute URL/);
  });

  test('user info does not hide the real host', () => {
    refused('http://example.com@127.0.0.1/');
    refused('http://user:pw@169.254.169.254/');
    accepted('http://127.0.0.1@example.com/');
  });

  test('the rejection never echoes the host it refused', () => {
    for (const url of ['http://10.9.8.7/x-7f3a9c', 'http://metadata.google.internal/x-7f3a9c']) {
      try {
        assertHttpUrl(url);
        assert.fail('expected a refusal');
      } catch (err) {
        assert.ok(!err.message.includes('10.9.8.7'), 'no ip in message');
        assert.ok(!err.message.includes('metadata.google'), 'no host in message');
        assert.ok(!err.message.includes('7f3a9c'), 'no path in message');
      }
    }
  });
});

describe('the blocked ranges are a frozen, exported list', () => {
  test('every entry is a CIDR, and the list cannot be edited at runtime', () => {
    assert.ok(Object.isFrozen(BLOCKED_ADDRESS_RANGES));
    for (const range of BLOCKED_ADDRESS_RANGES) {
      assert.match(range, /^[0-9a-f:.]+\/\d{1,3}$/i, range);
    }
    assert.ok(BLOCKED_ADDRESS_RANGES.includes('169.254.0.0/16'));
  });

  test('isBlockedAddress is false for a host name and for a public address', () => {
    assert.equal(isBlockedAddress('localhost'), false);
    assert.equal(isBlockedAddress('8.8.8.8'), false);
    assert.equal(isBlockedAddress('127.0.0.1'), true);
  });
});

describe('assertResolvesToPublicAddress', () => {
  const answering =
    (...addresses) =>
    async () =>
      addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  const url = new URL('https://seller.example.com/pay');

  test('returns the addresses when every answer is public', async () => {
    const result = await assertResolvesToPublicAddress(url, {
      lookup: answering('93.184.216.34', '2606:2800:220:1::1'),
    });
    assert.deepEqual(result, ['93.184.216.34', '2606:2800:220:1::1']);
  });

  test('asks the resolver for every address, not just the first', async () => {
    let options;
    await assertResolvesToPublicAddress(url, {
      lookup: async (host, opts) => {
        options = { host, ...opts };
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });
    assert.deepEqual(options, { host: 'seller.example.com', all: true });
  });

  for (const bad of [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.5',
    '::1',
    '::ffff:127.0.0.1',
    'fd00::1',
  ]) {
    test(`a name that resolves to ${bad} is refused`, async () => {
      await assert.rejects(
        () => assertResolvesToPublicAddress(url, { lookup: answering(bad) }),
        err => err instanceof McpInputError && BLOCKED_MESSAGE.test(err.message),
      );
    });
  }

  test('one private answer among public ones refuses the host', async () => {
    await assert.rejects(
      () =>
        assertResolvesToPublicAddress(url, {
          lookup: answering('93.184.216.34', '10.0.0.5', '93.184.216.35'),
        }),
      BLOCKED_MESSAGE,
    );
  });

  test('a host that does not resolve, or resolves to nothing, is refused', async () => {
    await assert.rejects(
      () =>
        assertResolvesToPublicAddress(url, {
          lookup: async () => {
            throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
          },
        }),
      /host did not resolve/,
    );
    await assert.rejects(
      () => assertResolvesToPublicAddress(url, { lookup: answering() }),
      /host did not resolve/,
    );
  });

  test('an IP literal is checked without a lookup', async () => {
    const lookup = async () => assert.fail('no lookup for a literal');
    assert.deepEqual(await assertResolvesToPublicAddress(new URL('http://8.8.8.8/'), { lookup }), [
      '8.8.8.8',
    ]);
    await assert.rejects(
      () => assertResolvesToPublicAddress(new URL('http://127.0.0.1/'), { lookup }),
      BLOCKED_MESSAGE,
    );
  });

  test('the refusal does not echo the resolved address', async () => {
    await assert.rejects(
      () => assertResolvesToPublicAddress(url, { lookup: answering('10.9.8.7') }),
      err => !err.message.includes('10.9.8.7') && !err.message.includes('seller.example.com'),
    );
  });
});
