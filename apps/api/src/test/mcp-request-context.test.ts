import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import { correlationMiddleware } from '../middlewares/correlation.middleware';
import { authenticateSocketUser } from '../realtime/ingest.socket';
import { userRepository } from '../repositories/user.repository';
import { mergeAuditContext } from '../models/audit-log.model';
import { toAuthUser } from '../utils/auth-user';
import { AUTH_COOKIE_NAME } from '../utils/cookie';
import { signJwt } from '../utils/jwt';
import { auditContextFields, getRequestContext, runWithRequestContext } from '../utils/request-context';

// Test-only values; runtime config is read lazily, so these win over any .env.
process.env.JWT_SECRET = 'test-jwt-secret-for-mcp-request-context';
process.env.MONGO_URI = 'mongodb://127.0.0.1:1/unused';

const userDoc = (id: string, overrides: Record<string, unknown> = {}) => ({
  _id: id,
  email: `${id}@example.test`,
  username: `user-${id.slice(-4)}`,
  fullName: 'Nguyễn Văn A',
  position: 'Chuyên viên',
  role: { _id: '507f1f77bcf86cd799439012', code: 'SPECIALIST', name: 'Chuyên viên', level: 3 },
  organization: { _id: '507f1f77bcf86cd799439013', name: 'UBND' },
  department: { _id: '507f1f77bcf86cd799439014', name: 'Phòng Nội vụ' },
  status: 'ACTIVE',
  ...overrides,
});

const USER_A = '507f1f77bcf86cd7994390a1';
const USER_B = '507f1f77bcf86cd7994390b2';

const cookieFor = (id: string) => `${AUTH_COOKIE_NAME}=${signJwt({ id, email: `${id}@example.test`, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

const withUsers = async (users: Record<string, any>, run: () => Promise<void>) => {
  const original = userRepository.findAuthById;
  userRepository.findAuthById = (async (id: string) => users[id] ?? null) as any;
  try {
    await run();
  } finally {
    userRepository.findAuthById = original;
  }
};

const withServer = async (app: express.Express, run: (base: string) => Promise<void>) => {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
};

/** Mini app: correlation → requireAuth → handler that crosses several async boundaries. */
const contextApp = () => {
  const app = express();
  app.use(correlationMiddleware);
  app.get('/ctx', requireAuth, async (req, res) => {
    const waitMs = Number(req.query.wait ?? 0);
    const seen: unknown[] = [];
    seen.push({ ...getRequestContext() });
    await delay(waitMs);
    seen.push({ ...getRequestContext() });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.resolve().then(() => seen.push({ ...getRequestContext() }));
    res.json({ seen, currentUser: (req as any).currentUser.id });
  });
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ error: { code: err.code } });
  });
  return app;
};

test('8.1 AC1: requireAuth and socket auth build the same AuthUser through toAuthUser', async () => {
  const doc = userDoc(USER_A);
  await withUsers({ [USER_A]: doc }, async () => {
    const app = express();
    app.get('/me', requireAuth, (req, res) => res.json((req as any).currentUser));
    await withServer(app, async (base) => {
      const response = await fetch(`${base}/me`, { headers: { cookie: cookieFor(USER_A) } });
      assert.equal(response.status, 200);
      const webUser = await response.json();
      const socketUser = await authenticateSocketUser({ handshake: { headers: { cookie: cookieFor(USER_A) } } } as any);
      assert.deepEqual(webUser, toAuthUser(doc));
      assert.deepEqual(socketUser, toAuthUser(doc));
      assert.equal(socketUser.position, 'Chuyên viên');
      assert.equal(socketUser.organization, '507f1f77bcf86cd799439013');
    });
  });
});

test('8.1 AC1: both entry points reject an inactive user and a user without role', async () => {
  await withUsers({ [USER_A]: userDoc(USER_A, { status: 'INACTIVE' }), [USER_B]: userDoc(USER_B, { role: null }) }, async () => {
    const app = express();
    app.get('/me', requireAuth, (req, res) => res.json((req as any).currentUser));
    app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.statusCode ?? 500).json({ error: { code: err.code } });
    });
    await withServer(app, async (base) => {
      for (const id of [USER_A, USER_B]) {
        const response = await fetch(`${base}/me`, { headers: { cookie: cookieFor(id) } });
        assert.equal(response.status, 401);
        await assert.rejects(() => authenticateSocketUser({ handshake: { headers: { cookie: cookieFor(id) } } } as any), /Active user required/);
      }
    });
  });
  assert.equal(toAuthUser({ _id: USER_A }), null);
});

test('8.1 AC2: requireAuth opens {via: web, actorId, traceId} for the whole request lifetime', async () => {
  await withUsers({ [USER_A]: userDoc(USER_A) }, async () => {
    await withServer(contextApp(), async (base) => {
      const response = await fetch(`${base}/ctx?wait=15`, {
        headers: { cookie: cookieFor(USER_A), 'x-correlation-id': 'trace-abc-12345' },
      });
      assert.equal(response.status, 200);
      const body = await response.json() as any;
      assert.equal(body.seen.length, 3);
      for (const context of body.seen) {
        assert.deepEqual(context, { via: 'web', actorId: USER_A, traceId: 'trace-abc-12345' });
      }
    });
  });
});

test('8.1 AC2: a rejected request never gets a context and nothing leaks outside requests', async () => {
  let reached = false;
  const app = express();
  app.get('/ctx', requireAuth, (_req, res) => { reached = true; res.json({}); });
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.statusCode ?? 500).json({ error: { code: err.code, hasContext: Boolean(getRequestContext()) } });
  });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/ctx`);
    assert.equal(response.status, 401);
    const body = await response.json() as any;
    assert.equal(body.error.code, 'UNAUTHORIZED');
    assert.equal(body.error.hasContext, false);
  });
  assert.equal(reached, false);
  assert.equal(getRequestContext(), undefined);
});

test('8.1 AC2: requireAuth applied twice keeps the request context opened first', async () => {
  await withUsers({ [USER_A]: userDoc(USER_A) }, async () => {
    const app = express();
    app.use(correlationMiddleware);
    app.get('/ctx', requireAuth, requireAuth, (_req, res) => res.json(getRequestContext()));
    await withServer(app, async (base) => {
      const response = await fetch(`${base}/ctx`, { headers: { cookie: cookieFor(USER_A), 'x-correlation-id': 'trace-twice-001' } });
      assert.deepEqual(await response.json(), { via: 'web', actorId: USER_A, traceId: 'trace-twice-001' });
    });
  });
});

test('8.1 AC4: concurrent requests never see each other\'s context', async () => {
  await withUsers({ [USER_A]: userDoc(USER_A), [USER_B]: userDoc(USER_B) }, async () => {
    await withServer(contextApp(), async (base) => {
      const calls = Array.from({ length: 24 }, (_, index) => {
        const id = index % 2 ? USER_B : USER_A;
        const traceId = `trace-concurrent-${index.toString().padStart(3, '0')}`;
        return fetch(`${base}/ctx?wait=${(index * 7) % 23}`, { headers: { cookie: cookieFor(id), 'x-correlation-id': traceId } })
          .then(async (response) => ({ id, traceId, body: await response.json() as any }));
      });
      for (const { id, traceId, body } of await Promise.all(calls)) {
        assert.equal(body.currentUser, id);
        for (const context of body.seen) assert.deepEqual(context, { via: 'web', actorId: id, traceId });
      }
    });
  });
});

test('8.1 AC3: audit metadata merge keeps service keys and is a no-op without context', () => {
  const serviceMetadata = { via: 'service-value', note: 'x' };
  assert.equal(mergeAuditContext(serviceMetadata), serviceMetadata, 'no context: same object, untouched');
  assert.equal(auditContextFields(), null);

  runWithRequestContext({ via: 'mcp', actorId: USER_A, grantId: 'grant-1', tool: 'submit_work_declaration', traceId: 't-1' }, () => {
    assert.deepEqual(mergeAuditContext({ note: 'x' }), { via: 'mcp', grantId: 'grant-1', tool: 'submit_work_declaration', note: 'x' });
    assert.deepEqual(mergeAuditContext({ via: 'service-value', tool: 'own' }), { via: 'service-value', grantId: 'grant-1', tool: 'own' });
    assert.deepEqual(mergeAuditContext(undefined), { via: 'mcp', grantId: 'grant-1', tool: 'submit_work_declaration' });
    assert.deepEqual(mergeAuditContext(['not', 'an', 'object']), ['not', 'an', 'object']);
  });
  runWithRequestContext({ via: 'web', actorId: USER_A, traceId: 't-2' }, () => {
    assert.deepEqual(mergeAuditContext({}), { via: 'web' }, 'web context adds only via');
  });
});

test('8.1 AC4: the context object is writable and isolated per run', async () => {
  const results = await Promise.all(['a', 'b', 'c'].map((tool, index) =>
    runWithRequestContext({ via: 'mcp', actorId: null, traceId: `t-${tool}` }, async () => {
      getRequestContext()!.tool = tool;
      await delay(10 - index * 3);
      getRequestContext()!.outcome = `ok-${tool}`;
      return { ...getRequestContext() };
    })));
  assert.deepEqual(results.map((context) => [context.tool, context.outcome, context.traceId]), [
    ['a', 'ok-a', 't-a'], ['b', 'ok-b', 't-b'], ['c', 'ok-c', 't-c'],
  ]);
});
