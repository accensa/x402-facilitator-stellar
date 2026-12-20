/**
 * An allowlist entry that matches every origin is refused at boot (#896).
 *
 * A matched Origin is reflected together with `Access-Control-Allow-Credentials:
 * true`, so the compiled pattern is the whole guard. `.*` or `https://.*` would
 * let any site read authenticated responses from a browser that holds a
 * merchant's credential, and nothing about the running service would look wrong.
 *
 * The check is a canary: every compiled pattern is tried against origins on the
 * reserved `.invalid` TLD that no deployment can own, so an entry is refused
 * for what it matches, not for how it is spelled. The cases below therefore mix
 * obvious wildcards with spellings a text check would miss.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorsHook, createPreflightHandler } from '../src/cors.js';
import { serve } from './helpers/app.js';

const quiet = () => {};

/** Runs the hook for one Origin and returns the headers it set. */
async function grantFor(allowedOrigins, origin, policy = 'authenticated') {
  const hook = createCorsHook({ allowedOrigins, log: quiet })(policy);
  const headers = {};
  const reply = {
    header: (k, v) => {
      headers[k.toLowerCase()] = v;
    },
    getHeader: k => headers[String(k).toLowerCase()],
  };
  await hook({ headers: { origin } }, reply);
  return headers;
}

describe('entries that match every origin are refused', () => {
  for (const entry of [
    '.*',
    'https://.*',
    'http://.*',
    'https?://.*',
    '.+',
    '^.*$',
    '(?:.*)',
    '[^ ]*',
    'https://.*:8443',
    '.*invalid',
    'invalid',
  ]) {
    test(`${JSON.stringify(entry)} is refused, naming the entry`, () => {
      assert.throws(
        () => createCorsHook({ allowedOrigins: [entry], log: quiet }),
        err => {
          assert.match(err.message, /CORS_ALLOWED_ORIGINS entry/);
          assert.ok(err.message.includes(`"${entry}"`), `message names ${entry}: ${err.message}`);
          assert.match(err.message, /matches every origin/);
          return true;
        },
      );
    });
  }

  test('one loose entry among good ones refuses the whole list and names the loose one', () => {
    assert.throws(
      () =>
        createCorsHook({
          allowedOrigins: ['https://shop.example.com', 'https://.*', 'https://pay.example.com'],
          log: quiet,
        }),
      /entry "https:\/\/\.\*" matches every origin/,
    );
  });

  test('the same refusal happens when the app boots', async () => {
    await assert.rejects(
      () => serve({ corsAllowedOrigins: ['.*'] }),
      /CORS_ALLOWED_ORIGINS entry "\.\*" matches every origin/,
    );
  });

  test('createPreflightHandler refuses it too', () => {
    assert.throws(
      () => createPreflightHandler({ allowedOrigins: ['https://.*'] }),
      /matches every origin/,
    );
  });
});

describe('real allowlists still compile and still grant', () => {
  for (const entry of [
    'https://shop.example.com',
    'shop\\.example\\.com',
    'example.com',
    'https://.*\\.merchant\\.example\\.com',
    '.*\\.merchant\\.example\\.com',
    'https://(shop|pay)\\.example\\.com',
    'http://localhost:3000',
  ]) {
    test(`${JSON.stringify(entry)} is accepted`, () => {
      assert.doesNotThrow(() => createCorsHook({ allowedOrigins: [entry], log: quiet }));
    });
  }

  test('an exact origin is reflected with credentials; another origin gets nothing', async () => {
    const list = ['https://shop.example.com'];
    const granted = await grantFor(list, 'https://shop.example.com');
    assert.equal(granted['access-control-allow-origin'], 'https://shop.example.com');
    assert.equal(granted['access-control-allow-credentials'], 'true');

    const denied = await grantFor(list, 'https://evil.example.net');
    assert.equal(denied['access-control-allow-origin'], undefined);
    assert.equal(denied['access-control-allow-credentials'], undefined);
  });

  test('a merchant subdomain pattern is reflected with credentials, a lookalike is not', async () => {
    const list = ['https://.*\\.merchant\\.example\\.com'];
    const granted = await grantFor(list, 'https://pay.merchant.example.com');
    assert.equal(granted['access-control-allow-origin'], 'https://pay.merchant.example.com');
    assert.equal(granted['access-control-allow-credentials'], 'true');

    const denied = await grantFor(list, 'https://pay.merchant.example.com.evil.net');
    assert.equal(denied['access-control-allow-origin'], undefined);
  });

  test('an empty allowlist is not a wildcard entry: public reads still default to *', async () => {
    const granted = await grantFor([], 'https://explorer.example.com', 'public');
    assert.equal(granted['access-control-allow-origin'], '*');
    assert.equal(granted['access-control-allow-credentials'], undefined);
  });
});

describe('the compiled patterns are logged once at boot', () => {
  test('one line lists every compiled pattern', () => {
    const lines = [];
    createCorsHook({
      allowedOrigins: ['https://shop.example.com', 'https://.*\\.merchant\\.example'],
      log: line => lines.push(line),
    });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[CORS\] allowlist compiled: /);
    for (const entry of ['https://shop.example.com', 'https://.*\\.merchant\\.example']) {
      assert.ok(lines[0].includes(String(new RegExp(`^(?:${entry})$`))), `names ${entry}`);
    }
  });

  test('nothing is logged for an empty allowlist', () => {
    const lines = [];
    createCorsHook({ allowedOrigins: [], log: line => lines.push(line) });
    assert.deepEqual(lines, []);
  });

  test('createPreflightHandler does not log the same allowlist a second time', () => {
    const lines = [];
    createPreflightHandler({
      allowedOrigins: ['https://shop.example.com'],
      log: l => lines.push(l),
    });
    assert.deepEqual(lines, []);
  });
});
