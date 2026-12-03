import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose, { Schema } from 'mongoose';
import app, { duplicateConflict } from '../app';
import { HttpError, badRequest, conflict, forbidden, notFound, toErrorShape, unauthorized, VALIDATION_FAILED_MESSAGE } from '../utils/http-error';

// Story 8.2 / AD-50: one error shape for the global handler and MCP.

const TestModel = mongoose.models.McpErrorShapeProbe
  || mongoose.model('McpErrorShapeProbe', new Schema({ title: { type: String, required: true }, count: { type: Number, min: 0 } }));

const validationError = () => new TestModel({ count: -5 }).validateSync() as mongoose.Error.ValidationError;
const castError = () => {
  try {
    TestModel.castObject({ count: 'secret-value' });
  } catch (error) {
    return (error as any).errors?.count ?? error;
  }
  return new mongoose.Error.CastError('Number', 'secret-value', 'count');
};
const duplicateKey = (keyPattern?: Record<string, unknown>) =>
  Object.assign(new Error('E11000 duplicate key error collection: x index: y dup key: { name: "secret" }'), { code: 11000, keyPattern });

/** The global error handler registered last in app.ts. */
const globalHandler = () => {
  const stack = (app as any).router.stack as Array<{ handle: Function }>;
  const handler = stack[stack.length - 1].handle;
  assert.equal(handler.length, 4, 'last layer is the 4-arg error handler');
  return handler;
};

const respond = (err: unknown) => {
  const captured: { status?: number; body?: any } = {};
  const res = {
    headersSent: false,
    status(code: number) { captured.status = code; return this; },
    json(body: unknown) { captured.body = body; return this; },
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    globalHandler()(err, { traceId: 't' }, res, () => { throw new Error('next should not be called'); });
  } finally {
    console.error = originalError;
  }
  return captured;
};

test('8.2 AD-50: HttpError keeps status, code, message and details', () => {
  const cases: Array<[HttpError, Record<string, unknown>]> = [
    [badRequest('Thiếu tiêu đề.', { field: 'title' }), { statusCode: 400, code: 'VALIDATION_ERROR', message: 'Thiếu tiêu đề.', details: { field: 'title' } }],
    [unauthorized(), { statusCode: 401, code: 'UNAUTHORIZED', message: 'Unauthorized' }],
    [forbidden('Không có quyền.'), { statusCode: 403, code: 'FORBIDDEN', message: 'Không có quyền.' }],
    [notFound('Không tìm thấy.'), { statusCode: 404, code: 'NOT_FOUND', message: 'Không tìm thấy.' }],
    [conflict('Đã thay đổi.', { revision: 3 }), { statusCode: 409, code: 'CONFLICT', message: 'Đã thay đổi.', details: { revision: 3 } }],
    [new HttpError(429, 'Quá nhiều yêu cầu.', undefined, 'RATE_LIMITED'), { statusCode: 429, code: 'RATE_LIMITED', message: 'Quá nhiều yêu cầu.' }],
    [new HttpError(400, 'Có details null.', null), { statusCode: 400, code: 'VALIDATION_ERROR', message: 'Có details null.', details: null }],
  ];
  for (const [error, expected] of cases) {
    assert.deepEqual(toErrorShape(error), expected);
    const { statusCode, ...body } = expected;
    assert.deepEqual(respond(error), { status: statusCode, body: { error: body } }, 'web handler output unchanged');
  }
});

test('8.2 AD-50: E11000 maps to 409 with the same messages and details as before', () => {
  assert.deepEqual(toErrorShape(duplicateKey({ organizationId: 1, name: 1 })), {
    statusCode: 409, code: 'CONFLICT', message: 'Tên Connector đã tồn tại trong tổ chức này.', details: { field: 'name' },
  });
  assert.deepEqual(toErrorShape(duplicateKey({ email: 1 })), { statusCode: 409, code: 'CONFLICT', message: 'Giá trị đã tồn tại.' });
  assert.deepEqual(respond(duplicateKey({ email: 1 })), { status: 409, body: { error: { code: 'CONFLICT', message: 'Giá trị đã tồn tại.' } } });
  assert.deepEqual(respond(duplicateKey({ organizationId: 1, name: 1 })), {
    status: 409, body: { error: { code: 'CONFLICT', message: 'Tên Connector đã tồn tại trong tổ chức này.', details: { field: 'name' } } },
  });
  assert.equal(duplicateConflict(new Error('other')), null, 'app.ts still exports duplicateConflict');
});

test('8.2 AD-50: Mongoose ValidationError gets a short message without paths or values, fields in details', () => {
  const error = validationError();
  assert.equal(error.name, 'ValidationError');
  assert.match(error.message, /McpErrorShapeProbe validation failed/, 'raw message is long and leaks paths');
  const shape = toErrorShape(error);
  assert.deepEqual(shape, { statusCode: 400, code: 'VALIDATION_ERROR', message: VALIDATION_FAILED_MESSAGE, details: { fields: ['count', 'title'] } });
  assert.doesNotMatch(shape.message, /count|title|-5|Path/);
  assert.deepEqual(respond(error), { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: VALIDATION_FAILED_MESSAGE, details: { fields: ['count', 'title'] } } } });
});

test('8.2 AD-50 + review L10: CastError is a 400 with a generic message (no model, path or value)', () => {
  const error = castError();
  assert.equal(error.name, 'CastError');
  assert.match(error.message, /secret-value/, 'raw message leaks the value');
  const objectIdError = new mongoose.Error.CastError('ObjectId', 'x', '_id');
  for (const item of [error, objectIdError]) {
    const shape = toErrorShape(item);
    assert.deepEqual(shape, { statusCode: 400, code: 'VALIDATION_ERROR', message: VALIDATION_FAILED_MESSAGE });
    assert.doesNotMatch(JSON.stringify(shape), /secret-value|count|_id|ObjectId|Cast|model/);
    assert.deepEqual(respond(item), { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: VALIDATION_FAILED_MESSAGE } } });
  }
});

test('8.2 AD-50: unknown errors become a generic 500 and are logged', () => {
  const logged: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  const captured: { status?: number; body?: any } = {};
  const res = { headersSent: false, status(code: number) { captured.status = code; return this; }, json(body: unknown) { captured.body = body; return this; } };
  try {
    globalHandler()(new Error('db password in stack'), { traceId: 'trace-500' }, res, () => {});
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(toErrorShape(new Error('x')), { statusCode: 500, code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  assert.deepEqual(captured, { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.' } } });
  assert.equal(logged.length, 1);

  // Known errors are not logged as unhandled.
  logged.length = 0;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    globalHandler()(notFound('x'), {}, { ...res }, () => {});
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 0);
});

test('8.2 AD-50: a response already sent is passed to next', () => {
  let forwarded: unknown;
  const error = new Error('late');
  globalHandler()(error, {}, { headersSent: true }, (err: unknown) => { forwarded = err; });
  assert.equal(forwarded, error);
});
