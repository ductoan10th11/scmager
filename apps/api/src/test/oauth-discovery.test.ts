import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  DEFAULT_OAUTH_REDIRECT_ALLOWLIST,
  assertMcpConfig,
  parseAllowedCidrs,
  parsePublicBaseUrl,
  parseRedirectAllowlist,
  parseTrustProxy,
  parseTrustProxyHops,
} from '../configs/mcp';
import app from '../app';
import { buildAuthorizationServerMetadata } from '../oauth/metadata';
import { buildClientRedirect } from '../oauth/redirect';
import { hashPassword, verifyPassword, verifyPasswordAsync } from '../utils/password';
import { TEST_PUBLIC_BASE_URL, setOAuthTestEnv, useOAuthServer } from './helpers/oauth-http';

// Stories 8.3 (discovery) and the shared OAuth transport envelope (8.4).
setOAuthTestEnv();
const server = useOAuthServer();

const PRM_PATH = '/.well-known/oauth-protected-resource/api/mcp';
const ROOT_PRM_PATH = '/.well-known/oauth-protected-resource';
const AS_PATH = '/.well-known/oauth-authorization-server';

const withEnv = async (values: Record<string, string | undefined>, run: () => Promise<void> | void) => {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const EXPECTED_PRM = {
  resource: 'https://ework.example.vn/api/mcp',
  authorization_servers: ['https://ework.example.vn'],
  scopes_supported: ['mcp'],
};

test('8.3 AC1: PRM at the MCP path and at the root return the same canonical document', async () => {
  const pathDoc = await server.send({ path: PRM_PATH });
  const rootDoc = await server.send({ path: ROOT_PRM_PATH });
  assert.equal(pathDoc.status, 200);
  assert.equal(rootDoc.status, 200);
  for (const [key, value] of Object.entries(EXPECTED_PRM)) {
    assert.deepEqual(pathDoc.json[key], value, key);
  }
  assert.deepEqual(rootDoc.json, pathDoc.json);
  assert.equal(pathDoc.json.authorization_servers.length, 1);
  assert.equal(pathDoc.headers['cache-control'], 'no-store');
  assert.equal(rootDoc.headers['cache-control'], 'no-store');
});

test('8.3 AC1: a spoofed Host or X-Forwarded-Host never changes the advertised URLs', async () => {
  const spoofedHost = await server.send({ path: PRM_PATH, host: 'evil.example.com' });
  assert.equal(spoofedHost.status, 403);
  assert.doesNotMatch(spoofedHost.text, /evil/);

  const spoofedPort = await server.send({ path: AS_PATH, host: 'ework.example.vn:8443' });
  assert.equal(spoofedPort.status, 200, 'Host validation is port-agnostic');
  assert.equal(spoofedPort.json.issuer, 'https://ework.example.vn');

  for (const target of [PRM_PATH, ROOT_PRM_PATH, AS_PATH]) {
    const forwarded = await server.send({
      path: target,
      headers: { 'x-forwarded-host': 'evil.example.com', forwarded: 'host=evil.example.com;proto=https' },
    });
    assert.equal(forwarded.status, 200, target);
    assert.doesNotMatch(forwarded.text, /evil/, target);
  }
});

test('8.3 AC2: AS metadata is the single object from oauth/metadata.ts with the AD-54 fields', async () => {
  const response = await server.send({ path: AS_PATH });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json, buildAuthorizationServerMetadata());
  assert.deepEqual(response.json, {
    issuer: 'https://ework.example.vn',
    authorization_endpoint: 'https://ework.example.vn/api/oauth/authorize',
    token_endpoint: 'https://ework.example.vn/api/oauth/token',
    registration_endpoint: 'https://ework.example.vn/api/oauth/register',
    revocation_endpoint: 'https://ework.example.vn/api/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp', 'offline_access'],
    authorization_response_iss_parameter_supported: true,
  });
  assert.equal('client_id_metadata_document_supported' in response.json, false);
  assert.equal(response.headers['x-frame-options'], 'DENY');
});

test('8.3: AS metadata has exactly one source (the SDK metadata router); POST is refused', async () => {
  const srcRoot = path.resolve(__dirname, '..');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'test') walk(full);
      } else if (entry.name.endsWith('.ts') && readFileSync(full, 'utf8').includes('oauth-authorization-server')) {
        offenders.push(path.relative(srcRoot, full));
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(offenders, [path.join('oauth', 'metadata.ts')]);
  const post = await server.send({ method: 'POST', path: AS_PATH, body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(post.status, 405);
});

test('8.3: discovery is 404 when MCP_ENABLED is not true', async () => {
  await withEnv({ MCP_ENABLED: 'false' }, async () => {
    for (const target of [PRM_PATH, ROOT_PRM_PATH, AS_PATH, '/api/oauth/authorize', '/api/oauth/register']) {
      const response = await server.send({ path: target });
      assert.equal(response.status, 404, target);
      assert.equal(response.json?.error?.code, 'NOT_FOUND', target);
    }
  });
});

test('review L1: with MCP_ENABLED off, OPTIONS preflights on discovery and /api/oauth/* are 404 without CORS', async () => {
  await withEnv({ MCP_ENABLED: 'false' }, async () => {
    for (const target of [PRM_PATH, ROOT_PRM_PATH, AS_PATH, '/api/oauth/token', '/api/oauth/register', '/api/oauth/consent/abc']) {
      const response = await server.send({
        method: 'OPTIONS',
        path: target,
        headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'POST' },
      });
      assert.equal(response.status, 404, target);
      assert.equal(response.json?.error?.code, 'NOT_FOUND', target);
      assert.equal(response.headers['access-control-allow-origin'], undefined, target);
    }
  });
});

test('8.3/8.4: plain HTTP (no trusted X-Forwarded-Proto) is refused', async () => {
  const plain = await server.send({ path: AS_PATH, https: false });
  assert.equal(plain.status, 403);
  assert.equal(plain.json.error, 'invalid_request');

  await withEnv({ TRUST_PROXY_HOPS: '0' }, async () => {
    const untrusted = await server.send({ path: AS_PATH });
    assert.equal(untrusted.status, 403, 'X-Forwarded-Proto is ignored without a trusted proxy hop');
  });
});

test('8.4 AC headers: /api/oauth/* sends no-store, anti-framing headers and no CORS', async () => {
  const preflight = await server.send({
    method: 'OPTIONS',
    path: '/api/oauth/consent/abc',
    headers: {
      origin: 'https://evil.example.com',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,x-requested-with',
    },
  });
  const responses = [
    preflight,
    await server.send({ path: '/api/oauth/authorize' }),
    await server.json('POST', '/api/oauth/register', { redirect_uris: ['https://evil.example.com/cb'] }, { origin: 'https://evil.example.com' }),
    await server.send({ path: '/api/oauth/unknown' }),
  ];
  for (const response of responses) {
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['content-security-policy']?.includes("frame-ancestors 'none'"), true);
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(response.headers['access-control-allow-credentials'], undefined);
  }
  assert.equal(preflight.status, 404);
});

test('review H2: trust proxy is address-based (TRUST_PROXY), TRUST_PROXY_HOPS only caps it', async () => {
  assert.equal(parseTrustProxyHops(undefined), null);
  assert.equal(parseTrustProxyHops(''), null);
  assert.equal(parseTrustProxyHops('2'), 2);
  for (const bad of ['true', '-1', '1.5', '11', 'abc']) {
    assert.throws(() => parseTrustProxyHops(bad), /TRUST_PROXY_HOPS/, bad);
  }
  assert.deepEqual(parseTrustProxy(undefined).map((cidr) => `${cidr.address}/${cidr.prefix}`), ['127.0.0.0/8', '::1/128']);
  assert.deepEqual(parseTrustProxy('none'), []);
  assert.deepEqual(parseTrustProxy('loopback, 172.18.0.1').map((cidr) => `${cidr.address}/${cidr.prefix}`), ['127.0.0.0/8', '::1/128', '172.18.0.1/32']);
  for (const bad of ['true', '1', '*', '10.0.0.0/33', 'loopback,foo', 'none,loopback']) {
    assert.throws(() => parseTrustProxy(bad), /TRUST_PROXY/, bad);
  }
  await withEnv({ TRUST_PROXY: undefined, TRUST_PROXY_HOPS: '1' }, () => {
    assert.throws(() => assertMcpConfig(), /TRUST_PROXY_HOPS requires TRUST_PROXY/, 'a hop count alone is refused at startup');
  });
  await withEnv({ TRUST_PROXY: 'loopback', TRUST_PROXY_HOPS: '1' }, () => {
    assert.equal(assertMcpConfig().enabled, true);
  });

  const trust = app.get('trust proxy fn') as (address: string, hop: number) => boolean;
  await withEnv({ TRUST_PROXY: 'loopback', TRUST_PROXY_HOPS: '1' }, () => {
    assert.equal(trust('10.0.0.1', 0), false, 'a peer outside the list is never a proxy, whatever the hop');
    assert.equal(trust('127.0.0.1', 0), true);
    assert.equal(trust('::ffff:127.0.0.1', 0), true);
    assert.equal(trust('::1', 0), true);
    assert.equal(trust('127.0.0.1', 1), false, 'TRUST_PROXY_HOPS caps the walk');
  });
  await withEnv({ TRUST_PROXY: 'loopback,172.18.0.1', TRUST_PROXY_HOPS: undefined }, () => {
    assert.equal(trust('172.18.0.1', 0), true);
    assert.equal(trust('172.18.0.2', 0), false);
    assert.equal(trust('127.0.0.1', 3), true);
  });
  await withEnv({ TRUST_PROXY: undefined, TRUST_PROXY_HOPS: undefined }, () => {
    assert.equal(trust('127.0.0.1', 0), true, 'default: loopback');
    assert.equal(trust('203.0.113.9', 0), false);
  });
  await withEnv({ TRUST_PROXY: undefined, TRUST_PROXY_HOPS: '1' }, () => {
    assert.equal(trust('203.0.113.9', 0), false, 'an invalid combination trusts nothing at runtime');
  });
});

test('review H2: a direct client outside TRUST_PROXY forging X-Forwarded-Proto/For is seen as itself over HTTP', async () => {
  // Same trust function as the app, echoing what Express derives from it.
  const probe = express();
  probe.set('trust proxy', app.get('trust proxy fn'));
  probe.get('/', (req, res) => { res.json({ ip: req.ip, secure: req.secure, protocol: req.protocol }); });
  const probeServer = createServer(probe);
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', resolve));
  const { port } = probeServer.address() as AddressInfo;
  const forged = { 'x-forwarded-proto': 'https', 'x-forwarded-for': '160.79.104.10' };
  const ask = async () => (await fetch(`http://127.0.0.1:${port}/`, { headers: forged })).json() as Promise<any>;
  try {
    // The peer (127.0.0.1) is not in the list: production-style hop count must not make it trusted.
    for (const env of [{ TRUST_PROXY: '10.0.0.0/8', TRUST_PROXY_HOPS: '1' }, { TRUST_PROXY: 'none', TRUST_PROXY_HOPS: undefined }]) {
      await withEnv(env, async () => {
        assert.deepEqual(await ask(), { ip: '127.0.0.1', secure: false, protocol: 'http' }, JSON.stringify(env));
        const metadata = await server.send({ path: AS_PATH, headers: forged });
        assert.equal(metadata.status, 403, 'forged X-Forwarded-Proto does not pass requireSecure');
      });
    }
    await withEnv({ TRUST_PROXY: undefined, TRUST_PROXY_HOPS: '1' }, async () => {
      assert.deepEqual(await ask(), { ip: '127.0.0.1', secure: false, protocol: 'http' }, 'legacy hop-only config trusts nobody');
    });
    await withEnv({ TRUST_PROXY: 'loopback', TRUST_PROXY_HOPS: '1' }, async () => {
      assert.deepEqual(await ask(), { ip: '160.79.104.10', secure: true, protocol: 'https' }, 'a listed proxy is believed');
    });
  } finally {
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
  }
});

test('8.3 config: PUBLIC_BASE_URL is canonicalised and validated; MCP startup needs it', async () => {
  assert.deepEqual(parsePublicBaseUrl('https://EWork.Example.VN:443'), {
    issuer: 'https://ework.example.vn',
    mcpUrl: 'https://ework.example.vn/api/mcp',
    publicHostname: 'ework.example.vn',
  });
  assert.equal(parsePublicBaseUrl('https://ework.example.vn/').issuer, 'https://ework.example.vn');
  assert.equal(parsePublicBaseUrl('https://ework.example.vn:8443').mcpUrl, 'https://ework.example.vn:8443/api/mcp');
  for (const bad of ['http://ework.example.vn', 'https://ework.example.vn/app', 'https://ework.example.vn/?a=1', 'https://ework.example.vn/#x', 'https://u:p@ework.example.vn', 'not a url', '']) {
    assert.throws(() => parsePublicBaseUrl(bad), /PUBLIC_BASE_URL/, bad);
  }
  await withEnv({ PUBLIC_BASE_URL: undefined }, () => {
    assert.throws(() => assertMcpConfig(), /PUBLIC_BASE_URL is required/);
  });
  await withEnv({ TRUST_PROXY_HOPS: 'true' }, () => {
    assert.throws(() => assertMcpConfig(), /TRUST_PROXY_HOPS/);
  });
  await withEnv({ MCP_ALLOWED_CIDRS: '160.79.104.0/33' }, () => {
    assert.throws(() => assertMcpConfig(), /MCP_ALLOWED_CIDRS/);
  });
  assert.deepEqual(parseAllowedCidrs('160.79.104.0/21, 2001:db8::/32'), [
    { address: '160.79.104.0', prefix: 21, family: 'ipv4' },
    { address: '2001:db8::', prefix: 32, family: 'ipv6' },
  ]);
  assert.equal(assertMcpConfig().enabled, true);
});

test('8.3 config: OAUTH_REDIRECT_ALLOWLIST defaults to the Claude callbacks and refuses unsafe entries', () => {
  assert.deepEqual(parseRedirectAllowlist(undefined), [...DEFAULT_OAUTH_REDIRECT_ALLOWLIST]);
  assert.deepEqual(DEFAULT_OAUTH_REDIRECT_ALLOWLIST, [
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
  ]);
  assert.deepEqual(parseRedirectAllowlist(' https://a.example/cb ,https://a.example/cb'), ['https://a.example/cb']);
  assert.throws(() => parseRedirectAllowlist('http://a.example/cb'), /https/);
  assert.throws(() => parseRedirectAllowlist('https://a.example/cb#x'), /fragment/);
  assert.throws(() => parseRedirectAllowlist('relative/cb'), /absolute/);
});

test('8.4 unit: every client redirect carries iss and state through one builder', () => {
  const ok = new URL(buildClientRedirect('https://claude.ai/api/mcp/auth_callback', { code: 'c0de', state: 's t&=1' }));
  assert.equal(ok.origin + ok.pathname, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(ok.searchParams.get('code'), 'c0de');
  assert.equal(ok.searchParams.get('state'), 's t&=1');
  assert.equal(ok.searchParams.get('iss'), TEST_PUBLIC_BASE_URL);

  const denied = new URL(buildClientRedirect('https://claude.ai/api/mcp/auth_callback?keep=1', { error: 'access_denied', state: 'xyz' }));
  assert.equal(denied.searchParams.get('keep'), '1');
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.equal(denied.searchParams.get('state'), 'xyz');
  assert.equal(denied.searchParams.get('iss'), TEST_PUBLIC_BASE_URL);
  assert.equal(denied.searchParams.has('code'), false);

  const noState = new URL(buildClientRedirect('https://claude.ai/api/mcp/auth_callback', { error: 'invalid_request' }));
  assert.equal(noState.searchParams.has('state'), false);
  assert.equal(noState.searchParams.get('iss'), TEST_PUBLIC_BASE_URL);
});

test('8.3 AC6 + 8.5: repo Nginx: `/.well-known/oauth-` to the API, `/connect/` anti-framing, SPA served from web dist', () => {
  const nginxDir = path.resolve(__dirname, '../../../../nginx');
  const blockBody = (conf: string, location: string) => {
    const block = conf.slice(conf.indexOf(`location ${location} {`));
    return block.slice(0, block.search(/\n\s*\}/)); // closing brace on its own line (`${uri}` contains one)
  };
  const checkCommon = (conf: string, file: string) => {
    const discovery = blockBody(conf, '^~ /.well-known/oauth-');
    assert.match(discovery, /proxy_pass http:\/\/localhost:9010;/, file);
    const connect = blockBody(conf, '^~ /connect/');
    assert.doesNotMatch(connect, /localhost:9010/, file);
    assert.match(connect, /add_header Content-Security-Policy "frame-ancestors 'none'" always;/, file);
    assert.match(connect, /add_header X-Frame-Options DENY always;/, file);
    assert.match(connect, /add_header Referrer-Policy no-referrer always;/, file);
    return { discovery, connect };
  };
  // Deployed hosts (symlinked into /etc/nginx/sites-enabled): static SPA, Cloudflare-gated scheme.
  for (const file of ['ework.expsolution.io.conf']) {
    const conf = readFileSync(path.join(nginxDir, file), 'utf8');
    const locations = [...conf.matchAll(/location\s+([^{]+?)\s*\{/g)].map((match) => match[1].trim());
    assert.deepEqual([...locations].sort(), ['/', '/api/', '^~ /.well-known/oauth-', '^~ /connect/', '^~ /assets/'].sort(), file);
    const { discovery, connect } = checkCommon(conf, file);
    assert.match(discovery, /X-Forwarded-Proto \$ework_forwarded_proto;/, file);
    assert.doesNotMatch(conf, /X-Forwarded-Proto \$scheme/, file);
    assert.doesNotMatch(conf, /localhost:9011/, file);
    assert.match(conf, /^\s*root \/home\/vmc03\/toan\/scmager\/apps\/web\/dist;/m, file);
    assert.match(blockBody(conf, '/'), /try_files \$uri \$uri\.html \$\{uri\}index\.html \/index\.html;/, file);
    // try_files on a file (not a URI fallback) keeps the response inside /connect/, so the anti-framing headers apply
    assert.match(connect, /try_files \/index\.html =404;/, file);
    assert.match(blockBody(conf, '^~ /assets/'), /try_files \$uri =404;/, file);
  }
  // The .naot.me hosts were retired on 2026-12-03: no config for them may come back.
  assert.deepEqual(readdirSync(nginxDir).filter((name) => name.includes('naot.me')), []);
});

test('Cloudflare Flexible: X-Forwarded-Proto is trusted only from Cloudflare ranges, otherwise the real scheme', () => {
  const conf = readFileSync(path.resolve(__dirname, '../../../../nginx/cloudflare-proto.conf'), 'utf8');
  assert.match(conf, /geo \$realip_remote_addr \$ework_from_cloudflare \{\s*\n\s*default 0;/);
  assert.ok((conf.match(/^\s+[0-9a-f.:]+\/\d+ 1;$/gm) ?? []).length >= 10, 'Cloudflare ranges listed');
  assert.match(conf, /map "\$ework_from_cloudflare:\$http_x_forwarded_proto" \$ework_forwarded_proto \{\s*\n\s*default \$scheme;/);
  assert.match(conf, /"1:https" https;/);
  assert.doesNotMatch(conf, /"0:https"/, 'never trust the header from a non-Cloudflare peer');
});

test('8.4 unit: verifyPasswordAsync accepts the existing pbkdf2 format exactly like verifyPassword', async () => {
  const stored = hashPassword('Mat-khau-1');
  assert.match(stored, /^pbkdf2\$120000\$[0-9a-f]{32}\$[0-9a-f]{128}$/, 'stored format unchanged');
  assert.equal(await verifyPasswordAsync('Mat-khau-1', stored), true);
  assert.equal(verifyPassword('Mat-khau-1', stored), true);
  assert.equal(await verifyPasswordAsync('mat-khau-1', stored), false);
  for (const malformed of ['', 'bcrypt$1$a$b', 'pbkdf2$abc$salt$hash', 'pbkdf2$0$salt$hash', 'pbkdf2$1000$salt']) {
    assert.equal(await verifyPasswordAsync('x', malformed), false, malformed);
  }
});

test('AD-38: mcp-grant.service is the only writer of McpGrant', () => {
  const srcRoot = path.resolve(__dirname, '..');
  const writers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'test') walk(full);
      } else if (entry.name.endsWith('.ts')
        && /McpGrantModel\.(create|insertMany|update\w*|findOneAndUpdate|findByIdAndUpdate|delete\w*|replaceOne|bulkWrite)\(/.test(readFileSync(full, 'utf8'))) {
        writers.push(path.relative(srcRoot, full));
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(writers, [path.join('services', 'mcp-grant.service.ts')]);
});
