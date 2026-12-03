import assert from 'node:assert/strict';
import test from 'node:test';
import { Types } from 'mongoose';
import { useMongoReplSet } from './helpers/mongo-rs';
import { AuditLogModel } from '../models/audit-log.model';
import { ConfigModel } from '../models/config.model';
import { runWorkDeclarationMutation } from '../services/work-declaration.service';
import { runWithRequestContext } from '../utils/request-context';
import { runMutation, type MutationSession } from '../utils/run-mutation';

// Story 8.2: runMutation on a real replica set (mutation + audit are atomic).
const rs = useMongoReplSet();

const withMcpEnabled = async (value: string | undefined, run: () => Promise<void>) => {
  const original = process.env.MCP_ENABLED;
  if (value === undefined) delete process.env.MCP_ENABLED;
  else process.env.MCP_ENABLED = value;
  try {
    await run();
  } finally {
    if (original === undefined) delete process.env.MCP_ENABLED;
    else process.env.MCP_ENABLED = original;
  }
};

const stubStandaloneMongo = async (run: () => Promise<void>) => {
  const mongooseRuntime = require('mongoose');
  const original = mongooseRuntime.startSession;
  mongooseRuntime.startSession = async () => ({
    withTransaction: async () => { throw new Error('Transaction numbers are only allowed on a replica set member or mongos'); },
    endSession: async () => {},
  });
  try {
    await run();
  } finally {
    mongooseRuntime.startSession = original;
  }
};

const mutateWithAudit = (key: string, options: { failAudit?: boolean; failAfterAudit?: boolean } = {}) =>
  async (session: MutationSession) => {
    const [config] = await ConfigModel.create([{ key, value: { step: 1 } }], { session });
    await AuditLogModel.create([{
      actor: new Types.ObjectId(),
      action: options.failAudit ? undefined : 'CONFIG_SET',
      entityModel: 'Config',
      entityId: config._id,
      metadata: { key },
    }], { session });
    if (options.failAfterAudit) throw new Error('injected failure after audit');
    return String(config._id);
  };

test('8.2: WorkDeclaration reuses the shared runner', () => {
  assert.equal(runWorkDeclarationMutation, runMutation);
});

test('8.2: a committed mutation stores the change and its audit together', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const id = await runMutation(mutateWithAudit('commit.ok'));
  assert.equal(await ConfigModel.countDocuments({ key: 'commit.ok' }), 1);
  assert.equal(await AuditLogModel.countDocuments({ entityId: id, action: 'CONFIG_SET' }), 1);
});

test('8.2: a failing audit rolls the mutation back', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  await assert.rejects(() => runMutation(mutateWithAudit('audit.fails', { failAudit: true })), { name: 'ValidationError' });
  assert.equal(await ConfigModel.countDocuments({ key: 'audit.fails' }), 0);
  assert.equal(await AuditLogModel.countDocuments({}), 0);
});

test('8.2: a failure after the audit rolls both back, also with MCP enabled', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  await withMcpEnabled('true', async () => {
    await assert.rejects(() => runMutation(mutateWithAudit('after.audit', { failAfterAudit: true })), /injected failure after audit/);
    assert.equal(await ConfigModel.countDocuments({ key: 'after.audit' }), 0);
    assert.equal(await AuditLogModel.countDocuments({}), 0);

    // Transactions are available, so MCP mode commits normally.
    await runMutation(mutateWithAudit('mcp.commit'));
    assert.equal(await ConfigModel.countDocuments({ key: 'mcp.commit' }), 1);
    assert.equal(await AuditLogModel.countDocuments({ action: 'CONFIG_SET' }), 1);
  });
});

test('8.2: audits written inside runMutation carry the request context mark', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const id = await runWithRequestContext({ via: 'mcp', actorId: 'u1', grantId: 'g-1', tool: 'set_config', traceId: 't-1' },
    () => runMutation(mutateWithAudit('ctx.mark')));
  const audit = await AuditLogModel.findOne({ entityId: id }).lean() as any;
  assert.deepEqual(audit.metadata, { via: 'mcp', grantId: 'g-1', tool: 'set_config', key: 'ctx.mark' });
});

test('8.2: a void operation completes without a spurious conflict', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  const result = await runMutation(async (session) => {
    await ConfigModel.create([{ key: 'void.op', value: 1 }], { session });
  });
  assert.equal(result, undefined);
  assert.equal(await ConfigModel.countDocuments({ key: 'void.op' }), 1);
});

test('8.2: standalone Mongo keeps the old fallback when MCP is off', async () => {
  for (const value of [undefined, 'false']) {
    await withMcpEnabled(value, () => stubStandaloneMongo(async () => {
      const sessions: unknown[] = [];
      const result = await runMutation(async (session) => { sessions.push(session); return 'fallback'; });
      assert.equal(result, 'fallback');
      assert.deepEqual(sessions, [null]);
    }));
  }
});

test('8.2: standalone Mongo with MCP enabled fails with 503 TRANSACTION_REQUIRED', async () => {
  await withMcpEnabled('true', () => stubStandaloneMongo(async () => {
    let ran = false;
    await assert.rejects(
      () => runMutation(async () => { ran = true; return 'x'; }),
      (error: any) => error.statusCode === 503 && error.code === 'TRANSACTION_REQUIRED' && /transaction/i.test(error.message),
    );
    assert.equal(ran, false);
  }));
});
