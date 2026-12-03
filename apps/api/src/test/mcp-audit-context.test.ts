import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import mongoose, { Types } from 'mongoose';
import { useMongoReplSet } from './helpers/mongo-rs';
import { AuditLogModel } from '../models/audit-log.model';
import { requireAuth } from '../middlewares/auth.middleware';
import { correlationMiddleware } from '../middlewares/correlation.middleware';
import { userRepository } from '../repositories/user.repository';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { signJwt } from '../utils/jwt';
import { runWithRequestContext } from '../utils/request-context';

// 8.LG-INT-002 (Story 8.1): AuditLog hook on a real replica set.
process.env.JWT_SECRET = 'test-jwt-secret-for-mcp-audit-context';
process.env.MONGO_URI = 'mongodb://127.0.0.1:1/unused';

const rs = useMongoReplSet();

const entry = (action: string, metadata?: Record<string, unknown>) => ({
  actor: new Types.ObjectId(),
  action,
  entityModel: 'WorkDeclaration',
  entityId: new Types.ObjectId(),
  ...(metadata ? { metadata } : {}),
});

const stored = async (action: string) => {
  const doc = await AuditLogModel.findOne({ action }).lean() as any;
  assert.ok(doc, `audit ${action} stored`);
  return doc.metadata;
};

const mcpContext = { via: 'mcp' as const, actorId: 'u1', grantId: 'grant-123', tool: 'submit_work_declaration', traceId: 'trace-mcp-1' };

test('8.LG-INT-002: create and insertMany in an MCP context add {via, grantId, tool} without overwriting service keys', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();

  await runWithRequestContext({ ...mcpContext }, async () => {
    await AuditLogModel.create(entry('A_CREATE', { note: 'service' }));
    await AuditLogModel.create(entry('A_OWN_VIA', { via: 'kept-by-service', tool: 'kept-tool' }));
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await AuditLogModel.create([entry('A_CREATE_SESSION')], { session });
        await AuditLogModel.insertMany([entry('A_INSERT_MANY_1', { a: 1 }), entry('A_INSERT_MANY_2')], { session });
      });
    } finally {
      await session.endSession();
    }
    await AuditLogModel.insertMany([entry('A_INSERT_MANY_LEAN', { b: 2 })], { lean: true });
    await new AuditLogModel(entry('A_NEW_SAVE')).save();
  });

  const expected = { via: 'mcp', grantId: 'grant-123', tool: 'submit_work_declaration' };
  assert.deepEqual(await stored('A_CREATE'), { ...expected, note: 'service' });
  assert.deepEqual(await stored('A_OWN_VIA'), { via: 'kept-by-service', grantId: 'grant-123', tool: 'kept-tool' });
  assert.deepEqual(await stored('A_CREATE_SESSION'), expected);
  assert.deepEqual(await stored('A_INSERT_MANY_1'), { ...expected, a: 1 });
  assert.deepEqual(await stored('A_INSERT_MANY_2'), expected);
  assert.deepEqual(await stored('A_INSERT_MANY_LEAN'), { ...expected, b: 2 });
  assert.deepEqual(await stored('A_NEW_SAVE'), expected);
});

test('8.LG-INT-002: without a request context audit records are unchanged', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();

  await AuditLogModel.create(entry('B_CREATE', { note: 'x' }));
  await AuditLogModel.create(entry('B_DEFAULT'));
  await AuditLogModel.insertMany([entry('B_INSERT_MANY', { y: 1 })]);

  assert.deepEqual(await stored('B_CREATE'), { note: 'x' });
  assert.equal(await stored('B_DEFAULT'), undefined, 'empty default metadata is minimized as before');
  assert.deepEqual(await stored('B_INSERT_MANY'), { y: 1 });
});

test('8.LG-INT-002: a web request through requireAuth marks its audits via=web, concurrently with MCP work', async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();

  const userA = new Types.ObjectId().toString();
  const userB = new Types.ObjectId().toString();
  const userDoc = (id: string) => ({
    _id: id, email: `${id}@example.test`, username: id, fullName: 'Cán bộ', status: 'ACTIVE',
    role: { _id: new Types.ObjectId(), code: 'SPECIALIST', name: 'Chuyên viên', level: 3 },
    organization: new Types.ObjectId(), department: null,
  });
  const originalFind = userRepository.findAuthById;
  userRepository.findAuthById = (async (id: string) => userDoc(id)) as any;

  const app = express();
  app.use(correlationMiddleware);
  app.post('/audit/:action', requireAuth, async (req, res) => {
    await delay(Number(req.query.wait ?? 0));
    const [created] = await AuditLogModel.create([entry(String(req.params.action), { by: 'web-service' })]);
    res.json({ id: String(created._id) });
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const cookie = (id: string) => `${AUTH_COOKIE_NAME}=${signJwt({ id, email: `${id}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

  try {
    const webCalls = Array.from({ length: 10 }, (_, index) =>
      fetch(`http://127.0.0.1:${address.port}/audit/C_WEB_${index}?wait=${(index * 5) % 17}`, {
        method: 'POST',
        headers: { cookie: cookie(index % 2 ? userB : userA) },
      }).then((response) => assert.equal(response.status, 200)));
    const mcpCalls = Array.from({ length: 10 }, (_, index) =>
      runWithRequestContext({ ...mcpContext, grantId: `grant-${index}`, traceId: `trace-${index}` }, async () => {
        await delay((index * 3) % 11);
        await AuditLogModel.insertMany([entry(`C_MCP_${index}`)]);
      }));
    await Promise.all([...webCalls, ...mcpCalls]);
  } finally {
    userRepository.findAuthById = originalFind;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }

  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(await stored(`C_WEB_${index}`), { via: 'web', by: 'web-service' });
    assert.deepEqual(await stored(`C_MCP_${index}`), { via: 'mcp', grantId: `grant-${index}`, tool: 'submit_work_declaration' });
  }
});
