import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Types } from 'mongoose';
import { MCP_HOUSEKEEPING_INTERVAL_MS, mcpHousekeepingJob, runMcpHousekeeping } from '../mcp/housekeeping';
import { MCP_MODELS, syncMcpIndexes, syncMcpIndexesAtStartup } from '../mcp/indexes';
import { McpAuthRequestModel } from '../models/mcp-auth-request.model';
import { McpGrantModel } from '../models/mcp-grant.model';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { McpRateBucketModel } from '../models/mcp-rate-bucket.model';
import { McpTokenModel } from '../models/mcp-token.model';
import { NotificationModel } from '../models/notification.model';
import { UserModel } from '../models/user.model';
import { mcpGrantNoticeService } from '../services/mcp-grant-notice.service';
import { useMongoReplSet } from './helpers/mongo-rs';
import { CLAUDE_CALLBACK, seedOAuthFixture, type Fixture } from './helpers/oauth-fixtures';
import { setOAuthTestEnv } from './helpers/oauth-http';

// Story 8.7 AC3–AC5 (AD-49): worker housekeeping and startup index sync.
setOAuthTestEnv();
const rs = useMongoReplSet();

const DAY = 24 * 60 * 60 * 1000;

const seed = async () => {
  await rs.reset();
  await syncMcpIndexes();
  mcpHousekeepingJob.reset();
  return seedOAuthFixture();
};

const makeGrant = async (fixture: Fixture, userId: string, expiresAt: Date, overrides: Record<string, unknown> = {}) => {
  const grant = await McpGrantModel.create({
    user: userId,
    organization: fixture.organizationId,
    clientId: fixture.clientId,
    clientName: 'Claude',
    durationDays: 30,
    status: 'ACTIVE',
    expiresAt,
    ...overrides,
  });
  return String(grant._id);
};

const notices = (type: string, grantId: string) => NotificationModel.countDocuments({ type, relatedId: grantId });

test('8.7 AC3: two workers in parallel mark expired grants EXPIRED and send exactly one T-7 and one expired notice', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const now = new Date();
  const expiring = await makeGrant(fixture, fixture.specialist.id, new Date(now.getTime() + 3 * DAY));
  const expired = await makeGrant(fixture, fixture.leader.id, new Date(now.getTime() - 60_000));
  const later = await makeGrant(fixture, fixture.otherOrgUser.id, new Date(now.getTime() + 10 * DAY));
  const revokedPast = await makeGrant(fixture, fixture.orphan.id, new Date(now.getTime() - DAY), {
    status: 'REVOKED', revokeReason: 'USER_REVOKED', revokedAt: new Date(now.getTime() - 2 * DAY),
  });

  const [first, second] = await Promise.all([runMcpHousekeeping(now), runMcpHousekeeping(now)]);
  assert.equal(first.expiryNotices + second.expiryNotices, 1);
  assert.equal(first.expiredNotices + second.expiredNotices, 1);

  const expiredGrant: any = await McpGrantModel.findById(expired).lean();
  assert.equal(expiredGrant.status, 'EXPIRED');
  assert.equal(expiredGrant.revokeReason, null);
  assert.ok(expiredGrant.expiredNoticeSentAt);
  assert.equal((await McpGrantModel.findById(expiring).lean() as any).status, 'ACTIVE');
  assert.ok((await McpGrantModel.findById(expiring).lean() as any).expiryNoticeSentAt);
  assert.equal((await McpGrantModel.findById(later).lean() as any).expiryNoticeSentAt, null);
  assert.equal((await McpGrantModel.findById(revokedPast).lean() as any).status, 'REVOKED');

  assert.equal(await notices('MCP_GRANT_EXPIRING', expiring), 1);
  assert.equal(await notices('MCP_GRANT_EXPIRED', expired), 1);
  assert.equal(await notices('MCP_GRANT_EXPIRING', later), 0);
  assert.equal(await notices('MCP_GRANT_EXPIRED', revokedPast), 0, 'revoked grants get no expired notice');
  const notice: any = await NotificationModel.findOne({ type: 'MCP_GRANT_EXPIRING', relatedId: expiring }).lean();
  assert.equal(String(notice.recipient), fixture.specialist.id);
  assert.equal(notice.relatedModel, 'McpGrant');

  // Later runs (and more parallel workers) never send again.
  const runs = await Promise.all([1, 2, 3].map(() => runMcpHousekeeping(new Date(now.getTime() + 60_000))));
  assert.equal(runs.reduce((sum, run) => sum + run.expiryNotices + run.expiredNotices, 0), 0);
  assert.equal(await notices('MCP_GRANT_EXPIRING', expiring), 1);
  assert.equal(await notices('MCP_GRANT_EXPIRED', expired), 1);

  // When the T-7 grant then expires: one expired notice, still one T-7.
  const afterExpiry = new Date(now.getTime() + 4 * DAY);
  await Promise.all([runMcpHousekeeping(afterExpiry), runMcpHousekeeping(afterExpiry)]);
  assert.equal((await McpGrantModel.findById(expiring).lean() as any).status, 'EXPIRED');
  assert.equal(await notices('MCP_GRANT_EXPIRING', expiring), 1);
  assert.equal(await notices('MCP_GRANT_EXPIRED', expiring), 1);
});

test('8.7 AC3: no notice for an owner who is not ACTIVE; a failed notice is retried on the next run', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const now = new Date();
  const inactiveOwner = await makeGrant(fixture, fixture.specialist.id, new Date(now.getTime() + 2 * DAY));
  await UserModel.updateOne({ _id: fixture.specialist.id }, { $set: { status: 'INACTIVE' } });
  const flaky = await makeGrant(fixture, fixture.leader.id, new Date(now.getTime() + 2 * DAY));

  const original = mcpGrantNoticeService.notifyExpiring;
  mcpGrantNoticeService.notifyExpiring = async () => { throw new Error('notification store down'); };
  try {
    const result = await runMcpHousekeeping(now);
    assert.equal(result.expiryNotices, 0);
  } finally {
    mcpGrantNoticeService.notifyExpiring = original;
  }
  assert.equal((await McpGrantModel.findById(flaky).lean() as any).expiryNoticeSentAt, null, 'claim released');

  const retry = await runMcpHousekeeping(new Date(now.getTime() + 60_000));
  assert.equal(retry.expiryNotices, 1);
  assert.equal(await notices('MCP_GRANT_EXPIRING', flaky), 1);
  assert.equal(await notices('MCP_GRANT_EXPIRING', inactiveOwner), 0);
  assert.equal((await McpGrantModel.findById(inactiveOwner).lean() as any).expiryNoticeSentAt, null);
});

test('8.7 AC4: DCR clients that never had a grant are purged after 7 days; others are kept', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const now = new Date();
  const old = new Date(now.getTime() - 8 * DAY);
  const make = async (clientId: string, createdAt: Date) => {
    await McpOAuthClientModel.create({ clientId, clientName: clientId, redirectUris: [CLAUDE_CALLBACK] });
    await McpOAuthClientModel.collection.updateOne({ clientId }, { $set: { createdAt } });
  };
  await make('ewk_client_old_unused', old);
  await make('ewk_client_old_revoked_grant', old);
  await make('ewk_client_old_pending', old);
  await make('ewk_client_old_expired_request', old);
  await make('ewk_client_recent_unused', new Date(now.getTime() - 6 * DAY));
  await McpOAuthClientModel.collection.updateOne({ clientId: fixture.clientId }, { $set: { createdAt: old } });
  await makeGrant(fixture, fixture.specialist.id, new Date(now.getTime() - DAY), {
    clientId: 'ewk_client_old_revoked_grant', status: 'REVOKED', revokeReason: 'USER_REVOKED',
  });
  await makeGrant(fixture, fixture.leader.id, new Date(now.getTime() + 20 * DAY));
  const client: any = await McpOAuthClientModel.findOne({ clientId: 'ewk_client_old_pending' }).lean();
  const request = (clientId: string, expiresAt: Date) => ({
    requestIdHash: `hash-${clientId}`,
    requestIdPepperVersion: 1,
    bindingHash: 'binding',
    bindingPepperVersion: 1,
    client: client._id,
    clientId,
    redirectUri: CLAUDE_CALLBACK,
    state: 'state',
    codeChallenge: 'challenge',
    codeChallengeMethod: 'S256',
    resource: 'https://ework.example.vn/api/mcp',
    status: 'PENDING',
    expiresAt,
  });
  await McpAuthRequestModel.create([
    request('ewk_client_old_pending', new Date(now.getTime() + 5 * 60_000)),
    request('ewk_client_old_expired_request', new Date(now.getTime() - 60_000)),
  ]);

  const [a, b] = await Promise.all([runMcpHousekeeping(now), runMcpHousekeeping(now)]);
  assert.equal(a.purgedClients + b.purgedClients, 2);
  const remaining = (await McpOAuthClientModel.find().select('clientId').lean()).map((item: any) => item.clientId).sort();
  assert.deepEqual(remaining, [
    fixture.clientId,
    'ewk_client_old_pending',
    'ewk_client_old_revoked_grant',
    'ewk_client_recent_unused',
  ].sort());
});

test('8.7 AC3: the worker job runs only when MCP_ENABLED=true, at most once per interval, and never throws', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const fixture = await seed();
  const now = new Date();
  const expired = await makeGrant(fixture, fixture.specialist.id, new Date(now.getTime() - 60_000));

  process.env.MCP_ENABLED = 'false';
  try {
    assert.equal(await mcpHousekeepingJob.tick(now), null);
  } finally {
    process.env.MCP_ENABLED = 'true';
  }
  assert.equal((await McpGrantModel.findById(expired).lean() as any).status, 'ACTIVE');

  const result = await mcpHousekeepingJob.tick(now);
  assert.equal(result?.expired, 1);
  assert.equal(await mcpHousekeepingJob.tick(new Date(now.getTime() + 1000)), null, 'throttled');
  assert.ok(await mcpHousekeepingJob.tick(new Date(now.getTime() + MCP_HOUSEKEEPING_INTERVAL_MS)));

  const original = McpGrantModel.updateMany;
  (McpGrantModel as any).updateMany = () => { throw new Error('db down'); };
  try {
    assert.equal(await mcpHousekeepingJob.tick(new Date(now.getTime() + 3 * MCP_HOUSEKEEPING_INTERVAL_MS)), null);
  } finally {
    (McpGrantModel as any).updateMany = original;
  }

  const worker = readFileSync(path.join(__dirname, '../../worker.ts'), 'utf8');
  assert.match(worker, /mcpHousekeepingJob\.tick\(\)/);
});

test('8.7 AC5: syncIndexes builds every Mcp* index invariant on an empty database', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  for (const model of MCP_MODELS) await model.collection.drop().catch(() => undefined);

  const synced = await syncMcpIndexes();
  assert.deepEqual(synced.sort(), MCP_MODELS.map((model) => model.modelName).sort());

  const grantIndexes = await McpGrantModel.collection.indexes();
  const oneActive: any = grantIndexes.find((index: any) => index.name === 'one_active_grant_per_user_kind');
  assert.ok(oneActive?.unique);
  assert.deepEqual(oneActive.key, { user: 1, kind: 1 });
  assert.equal(grantIndexes.some((index: any) => index.name === 'one_active_grant_per_user'), false);
  assert.deepEqual(oneActive.partialFilterExpression, { status: 'ACTIVE' });
  assert.ok(grantIndexes.some((index: any) => index.key.clientId === 1 && Object.keys(index.key).length === 1));
  const ttl = (await McpTokenModel.collection.indexes()).find((index: any) => index.key.expiresAt === 1);
  assert.equal(ttl?.expireAfterSeconds, 0);
  assert.ok((await McpTokenModel.collection.indexes()).some((index: any) => index.key.tokenHash === 1 && index.unique));
  assert.ok((await McpRateBucketModel.collection.indexes()).some((index: any) => index.unique && index.key.scope === 1));

  // The partial unique index enforces one ACTIVE grant per user and kind (Story 8.17).
  const user = new Types.ObjectId();
  const base = { user, organization: new Types.ObjectId(), clientId: 'c', durationDays: 30, expiresAt: new Date(Date.now() + DAY) };
  await McpGrantModel.collection.insertOne({ ...base, kind: 'OAUTH', status: 'ACTIVE' });
  await assert.rejects(McpGrantModel.collection.insertOne({ ...base, kind: 'OAUTH', status: 'ACTIVE' }), (error: any) => error?.code === 11000);
  await McpGrantModel.collection.insertOne({ ...base, kind: 'PERSONAL_KEY', status: 'ACTIVE' });
  await assert.rejects(McpGrantModel.collection.insertOne({ ...base, kind: 'PERSONAL_KEY', status: 'ACTIVE' }), (error: any) => error?.code === 11000);
  await McpGrantModel.collection.insertOne({ ...base, kind: 'OAUTH', status: 'REVOKED' });

  // A stale index left in an Mcp* collection is dropped.
  await McpGrantModel.collection.createIndex({ redirectHost: 1 }, { name: 'stale_index' });
  await syncMcpIndexes();
  assert.equal((await McpGrantModel.collection.indexes()).some((index: any) => index.name === 'stale_index'), false);
});

test('8.7 AC5: API and worker run the index sync after connecting and before serving; failure stops startup only with MCP on', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  const root = path.join(__dirname, '../..');
  const server = readFileSync(path.join(root, 'server.ts'), 'utf8');
  const worker = readFileSync(path.join(root, 'worker.ts'), 'utf8');
  const order = (source: string, steps: string[]) => {
    const positions = steps.map((step) => source.indexOf(step));
    positions.forEach((position, index) => assert.ok(position >= 0, `missing ${steps[index]}`));
    assert.deepEqual([...positions].sort((x, y) => x - y), positions, `order ${steps.join(' → ')}`);
  };
  order(server, ['await connectDB()', 'await syncMcpIndexesAtStartup("api")', 'server.listen(']);
  order(worker, ['await connectDB()', 'await syncMcpIndexesAtStartup("worker")', 'void tick()']);

  const original = McpTokenModel.syncIndexes;
  (McpTokenModel as any).syncIndexes = async () => { throw new Error('index build failed'); };
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    await assert.rejects(syncMcpIndexesAtStartup('api'), /MCP index sync failed \(api\): index build failed/);
    process.env.MCP_ENABLED = 'false';
    await syncMcpIndexesAtStartup('worker');
  } finally {
    process.env.MCP_ENABLED = 'true';
    (McpTokenModel as any).syncIndexes = original;
    console.warn = warn;
  }
  await syncMcpIndexesAtStartup('api');
});

test('8.17: index sync migrates an existing grants collection: legacy grants become OAUTH and {user} is replaced by {user, kind}', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  await McpGrantModel.collection.drop().catch(() => undefined);
  // The collection as Story 8.7 left it: old unique index, grants without `kind`.
  await McpGrantModel.collection.createIndex(
    { user: 1 },
    { unique: true, partialFilterExpression: { status: 'ACTIVE' }, name: 'one_active_grant_per_user' },
  );
  const user = new Types.ObjectId();
  const base = { user, organization: new Types.ObjectId(), clientId: 'c', durationDays: 30, expiresAt: new Date(Date.now() + DAY) };
  await McpGrantModel.collection.insertMany([{ ...base, status: 'ACTIVE' }, { ...base, status: 'REVOKED' }]);

  await syncMcpIndexes();
  await syncMcpIndexes(); // idempotent
  const names = (await McpGrantModel.collection.indexes()).map((index: any) => index.name);
  assert.ok(names.includes('one_active_grant_per_user_kind'));
  assert.equal(names.includes('one_active_grant_per_user'), false);
  assert.equal(await McpGrantModel.countDocuments({ kind: 'OAUTH' }), 2, 'legacy grants backfilled as OAUTH');
  // The legacy OAuth grant and a personal-key grant now coexist.
  await McpGrantModel.collection.insertOne({ ...base, kind: 'PERSONAL_KEY', status: 'ACTIVE' });
  await assert.rejects(McpGrantModel.collection.insertOne({ ...base, kind: 'OAUTH', status: 'ACTIVE' }), (error: any) => error?.code === 11000);
});
