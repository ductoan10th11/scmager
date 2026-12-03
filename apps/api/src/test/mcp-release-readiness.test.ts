import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertMcpConfig, describeMcpStartup } from '../configs/mcp';
import { TOOL_REGISTRY } from '../mcp/registry';
import { createMcpRouter } from '../mcp/router';
import { SERVICE_READINESS, checkWaveGate } from '../mcp/service-readiness';
import { MONGO_RS_BINARY_VERSION } from './helpers/mongo-rs';

// Story 8.16: release configuration stays in step with configs/mcp.ts.

const repoRoot = path.resolve(__dirname, '../../../..');
const read = (relative: string) => readFileSync(path.join(repoRoot, relative), 'utf8');

/** Every `NAME` documented as "- `NAME`:" in the header comment of configs/mcp.ts. */
const documentedVars = (): string[] => {
  const source = read('apps/api/src/configs/mcp.ts');
  const header = source.slice(0, source.indexOf('*/'));
  return [...header.matchAll(/^ \* - `([A-Z][A-Z0-9_]+)`:/gm)].map((match) => match[1]!);
};

const parseEnvFile = (text: string): Map<string, string> => {
  const entries = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    assert.equal(entries.has(match[1]!), false, `${match[1]} declared twice`);
    entries.set(match[1]!, match[2]!);
  }
  return entries;
};

const SECRET_VARS = ['MCP_TOKEN_PEPPER', 'MCP_CURSOR_SECRET'];

test('8.16 config doc: the configs/mcp.ts header documents the whole spine Config list', () => {
  const vars = documentedVars();
  for (const name of ['MCP_ENABLED', 'MCP_WAVE', 'PUBLIC_BASE_URL', 'OAUTH_REDIRECT_ALLOWLIST', 'MCP_ALLOWED_ORIGINS',
    'MCP_ALLOWED_CIDRS', 'TRUST_PROXY', 'TRUST_PROXY_HOPS', 'MCP_TOKEN_PEPPER', 'MCP_TOKEN_PEPPER_VERSION', 'MCP_CURSOR_SECRET']) {
    assert.ok(vars.includes(name), name);
  }
});

test('8.16 docker-compose: Mongo 8.0.38 pinned by digest as an authenticated replica set (keyFile), Mongo and API on loopback, every MCP variable passed with MCP off by default', () => {
  const compose = read('docker-compose.yml');
  const images = [...compose.matchAll(/image: (mongo:\S+)/g)].map((match) => match[1]!);
  assert.equal(images.length, 2, 'mongodb and mongo-init');
  for (const image of images) assert.match(image, /^mongo:8\.0\.38@sha256:[0-9a-f]{64}$/);
  assert.match(compose, /ports: \["127\.0\.0\.1:9006:27017"\]/);
  assert.match(compose, /ports: \["127\.0\.0\.1:9010:8004"\]/);
  assert.doesNotMatch(compose, /"9006:27017"|"9010:8004"/);
  // Replica set with auth needs a keyFile (mongod refuses --auth --replSet without one).
  assert.match(compose, /command: \["mongod", "--replSet", "rs0", "--bind_ip_all", "--keyFile", "\/tmp\/mongo-replica\.key"\]/);
  // Review M4: the key is required by the mongodb entrypoint only (clear error), not by every compose command.
  assert.match(compose, /MONGO_REPLICA_KEY: \$\{MONGO_REPLICA_KEY:-\}/);
  assert.doesNotMatch(compose, /MONGO_REPLICA_KEY:\?/);
  assert.match(compose, /if \[ -z "\$\$\{MONGO_REPLICA_KEY:-\}" \]; then\n\s+echo "MONGO_REPLICA_KEY is required[^"]*" >&2\n\s+exit 1/);

  // Review M4: the replica set never opens the 6.0 data of the old `mongodb_data` volume.
  const service = (name: string) => {
    const start = compose.indexOf(`\n  ${name}:\n`);
    const end = compose.slice(start + 1).search(/\n  [a-z-]+:\n/);
    return compose.slice(start, end === -1 ? undefined : start + 1 + end);
  };
  const mongodb = service('mongodb');
  assert.match(mongodb, /volumes: \["mongodb_data_rs8:\/data\/db"\]/);
  assert.doesNotMatch(compose.replace(/^\s*#.*$/gm, ''), /\bmongodb_data(?!_rs8)\b/, 'the old volume is not referenced');
  assert.match(compose, /\nvolumes:\n  mongodb_data_rs8:\n/);
  assert.match(mongodb, /healthcheck:\n\s+test: \["CMD", "mongosh", "--quiet", "--eval", "db\.adminCommand\(\{ ping: 1 \}\)\.ok"\]/);
  const init = service('mongo-init');
  assert.match(init, /depends_on:\n\s+mongodb:\n\s+condition: service_healthy/);
  assert.match(init, /if \[ "\$\$tries" -ge 60 \]; then echo "[^"]+" >&2; exit 1; fi/, 'bounded wait');
  assert.doesNotMatch(init, /do sleep 2; done/, 'no unbounded loop');

  // Both api and worker get the shared anchor.
  const anchor = compose.slice(compose.indexOf('environment: &runtime-environment'), compose.indexOf('command:', compose.indexOf('environment: &runtime-environment')));
  assert.match(compose, /<<: \*runtime-environment/);
  for (const name of documentedVars()) {
    assert.match(anchor, new RegExp(`^ {6}${name}: \\$\\{${name}:-[^}]*\\}$`, 'm'), name);
  }
  assert.match(anchor, /^ {6}MCP_ENABLED: \$\{MCP_ENABLED:-false\}$/m);
  assert.match(anchor, /^ {6}MCP_WAVE: \$\{MCP_WAVE:-1\}$/m);
  // No secret default in the compose file.
  for (const name of SECRET_VARS) assert.match(anchor, new RegExp(`^ {6}${name}: \\$\\{${name}:-\\}$`, 'm'), name);
});

test('compose = production stack: no image tag to set, API and worker run the mounted repo, no web container, data volume external', () => {
  const compose = read('docker-compose.yml');
  assert.doesNotMatch(compose, /IMAGE_TAG/, '`docker compose ps` must work with the .env of the host');
  assert.match(compose, /^name: scmager$/m);
  for (const [name, command] of [['sc-api', 'npm run start'], ['sc-worker', 'npm run start:worker']]) {
    const start = compose.indexOf(`container_name: ${name}\n`);
    assert.ok(start > 0, name);
    const block = compose.slice(start, compose.indexOf('\n\n', start));
    assert.match(block, /image: node:20-slim|working_dir: \/app\/apps\/api/);
    assert.match(block, /volumes: \["\.:\/app"\]/, name);
    assert.ok(block.includes(`command: ["sh", "-c", "${command}"]`), name);
  }
  assert.match(compose, /container_name: sc-mongodb8\n/);
  assert.doesNotMatch(compose, /\n {2}web:\n|9011/, 'the web is static files served by the host Nginx');
  assert.doesNotMatch(compose.replace(/^\s*#.*$/gm, ''), /NODE_ENV/, 'production runs without NODE_ENV (auth cookie behaviour)');
  assert.match(compose, /\n {4}name: scmager_mongodb_data_rs8\n {4}external: true\n/);
});

test('8.16 env example: every documented variable once, MCP off, empty secrets; the example cannot start an enabled API until secrets are set', () => {
  const example = parseEnvFile(read('apps/api/.env.mcp.example'));
  assert.deepEqual([...example.keys()].sort(), [...documentedVars(), 'MONGO_REPLICA_KEY'].sort());
  assert.equal(example.get('MONGO_REPLICA_KEY'), '');
  assert.equal(example.get('MCP_ENABLED'), 'false');
  assert.equal(example.get('MCP_WAVE'), '1');
  for (const name of SECRET_VARS) assert.equal(example.get(name), '', name);
  assert.equal(example.get('MCP_TOKEN_PEPPER_PREVIOUS'), '');

  const env = Object.fromEntries(example) as NodeJS.ProcessEnv;
  assert.doesNotThrow(() => assertMcpConfig(env), 'the example as is (MCP off) is a valid configuration');
  assert.throws(() => assertMcpConfig({ ...env, MCP_ENABLED: 'true' }), /MCP_TOKEN_PEPPER is required/);
  assert.throws(
    () => assertMcpConfig({ ...env, MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: 'p'.repeat(32) }),
    /MCP_CURSOR_SECRET is required/,
  );
  // A short stand-in value fails startup even with MCP off, which is why the example leaves secrets empty.
  assert.throws(() => assertMcpConfig({ ...env, MCP_TOKEN_PEPPER: 'REPLACE_ME' }), /at least 32 characters/);
  assert.doesNotThrow(() => assertMcpConfig({
    ...env, MCP_ENABLED: 'true', MCP_TOKEN_PEPPER: 'p'.repeat(32), MCP_CURSOR_SECRET: 'c'.repeat(32),
  }));
});

test('8.16 startup line: enabled, wave, public host and tool counts by mode, without any secret', () => {
  const pepper = 'pepper-secret-value-0123456789abcdef';
  const cursor = 'cursor-secret-value-0123456789abcdef';
  const env: NodeJS.ProcessEnv = {
    MCP_ENABLED: 'true',
    MCP_WAVE: '1',
    PUBLIC_BASE_URL: 'https://ework.example.vn',
    MCP_TOKEN_PEPPER: pepper,
    MCP_TOKEN_PEPPER_PREVIOUS: `1:${pepper}-old`,
    MCP_TOKEN_PEPPER_VERSION: '2',
    MCP_CURSOR_SECRET: cursor,
    TRUST_PROXY: 'loopback,192.168.0.1',
    TRUST_PROXY_HOPS: '1',
    MCP_ALLOWED_CIDRS: '160.79.104.0/21',
  };
  const line = describeMcpStartup(TOOL_REGISTRY, env);
  for (const secret of [pepper, cursor, 'pepper-secret', 'cursor-secret']) assert.equal(line.includes(secret), false);

  const served = TOOL_REGISTRY.filter((tool) => tool.wave <= 1);
  const count = (mode: string) => served.filter((tool) => tool.mode === mode && !(tool as { confirmAction?: boolean }).confirmAction).length;
  assert.equal(
    line,
    `[mcp] enabled=true wave=1 publicHost=ework.example.vn tools=${served.length}`
      + ` (read=${count('read')} direct=${count('direct')} confirm=${count('confirm')} confirm_action=1)`
      + ' trustProxy=loopback,192.168.0.1 trustProxyHops=1 allowedCidrs=1 allowedOrigins=0',
  );
});

test('8.16 startup line: defaults are off, wave-2 tools are not counted at wave 1, invalid values never throw', () => {
  const tools = [
    { mode: 'read', wave: 1 },
    { mode: 'direct', wave: 2 },
    { mode: 'confirm', wave: 1 },
    { mode: 'confirm', wave: 1, confirmAction: true },
  ];
  assert.equal(
    describeMcpStartup(tools, {}),
    '[mcp] enabled=false wave=1 publicHost=unset tools=3 (read=1 direct=0 confirm=1 confirm_action=1)'
      + ' trustProxy=loopback(default) trustProxyHops=unset allowedCidrs=0 allowedOrigins=0',
  );
  assert.match(describeMcpStartup(tools, { MCP_WAVE: '2' }), /wave=2 publicHost=unset tools=4 \(read=1 direct=1 /);
  const invalid = describeMcpStartup(tools, {
    PUBLIC_BASE_URL: 'http://ework.example.vn/path',
    TRUST_PROXY_HOPS: 'yes',
    MCP_ALLOWED_CIDRS: 'nope',
    MCP_ALLOWED_ORIGINS: 'ftp://x',
  });
  assert.match(invalid, /publicHost=invalid .* trustProxyHops=invalid allowedCidrs=invalid allowedOrigins=invalid$/);
});

test('8.16 test harness: the replica-set binary matches the production Mongo version', () => {
  const compose = read('docker-compose.yml');
  const version = /image: mongo:(\d+\.\d+\.\d+)@/.exec(compose)?.[1];
  assert.equal(version, '8.0.38');
  if (!process.env.MONGOMS_VERSION) assert.equal(MONGO_RS_BINARY_VERSION, version);
});

// ---------------------------------------------------------------------------
// Story 9.7: enabling wave 2
// ---------------------------------------------------------------------------

const ENABLED_ENV = {
  MCP_ENABLED: 'true',
  PUBLIC_BASE_URL: 'https://ework.example.vn',
  MCP_TOKEN_PEPPER: 'p'.repeat(40),
  MCP_CURSOR_SECRET: 'c'.repeat(40),
};

const startupProbe = (env: Record<string, string>) => spawnSync(
  process.execPath,
  ['--import', 'tsx', path.join(__dirname, 'helpers', 'mcp-startup-probe.ts')],
  { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, APP_ROLE: 'api', ...env }, encoding: 'utf8', timeout: 90_000 },
);

test('9.7 startup: a fresh API process with MCP_ENABLED=true and MCP_WAVE=2 passes the registry check, the wave gate and the config check, and serves every wave-2 tool', () => {
  const wave2 = startupProbe({ ...ENABLED_ENV, MCP_WAVE: '2' });
  assert.equal(wave2.status, 0, wave2.stderr);
  const line = wave2.stdout.split('\n').find((entry) => entry.startsWith('[mcp] '));
  assert.ok(line, wave2.stdout);
  assert.match(line!, new RegExp(`^\\[mcp\\] enabled=true wave=2 publicHost=ework\\.example\\.vn tools=${TOOL_REGISTRY.length} `));
  assert.ok(TOOL_REGISTRY.some((tool) => tool.wave === 2), 'the registry has wave-2 tools');

  // The rollback value starts as well, serving only wave 1.
  const wave1 = startupProbe({ ...ENABLED_ENV, MCP_WAVE: '1' });
  assert.equal(wave1.status, 0, wave1.stderr);
  const served = TOOL_REGISTRY.filter((tool) => tool.wave <= 1).length;
  assert.match(wave1.stdout, new RegExp(`\\[mcp\\] enabled=true wave=1 publicHost=ework\\.example\\.vn tools=${served} `));
  assert.ok(served < TOOL_REGISTRY.length);

  // A value other than 1 or 2 refuses startup.
  const invalid = startupProbe({ ...ENABLED_ENV, MCP_WAVE: '3' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /MCP_WAVE must be 1 or 2/);
});

test('9.7 wave gate: with the real registry and SERVICE_READINESS the router starts at MCP_WAVE=2; a wave-2 service without readiness refuses startup at wave 2 only, and with MCP off it only warns', () => {
  const env2 = { ...ENABLED_ENV, MCP_WAVE: '2' };
  assert.doesNotThrow(() => assertMcpConfig(env2));
  assert.deepEqual(checkWaveGate(TOOL_REGISTRY, SERVICE_READINESS, 2), []);
  assert.doesNotThrow(() => createMcpRouter({ env: env2 }));

  // Every service a wave-2 write tool calls is gated: drop one and wave 2 is refused, wave 1 still starts.
  const wave2Services = [...new Set(TOOL_REGISTRY.filter((tool) => tool.wave === 2 && tool.mode !== 'read')
    .flatMap((tool) => (tool as { services?: readonly string[] }).services ?? []))];
  assert.ok(wave2Services.length > 0);
  for (const service of wave2Services) {
    const { [service]: _dropped, ...readiness } = SERVICE_READINESS;
    assert.throws(() => createMcpRouter({ readiness, env: env2 }), /MCP wave gate refused MCP_WAVE=2/, service);
    assert.doesNotThrow(() => createMcpRouter({ readiness, env: { ...ENABLED_ENV, MCP_WAVE: '1' } }), service);
  }
  const { [wave2Services[0]!]: _first, ...missing } = SERVICE_READINESS;
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.doesNotThrow(() => createMcpRouter({ readiness: missing, env: { MCP_ENABLED: 'false', MCP_WAVE: '2' } }));
  } finally {
    console.warn = warn;
  }
});
