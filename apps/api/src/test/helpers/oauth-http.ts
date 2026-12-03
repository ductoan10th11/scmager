/**
 * Shared HTTP harness for `oauth-*.test.ts` (Stories 8.3–8.4): runs the real
 * `app` on an ephemeral port and sends raw `node:http` requests so tests can
 * set `Host` and `X-Forwarded-*` headers freely (fetch forbids `Host`).
 */
import { createServer, request as httpRequest, type IncomingHttpHeaders, type RequestListener, type Server } from 'node:http';
import { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import app from '../../app';

export const TEST_PUBLIC_BASE_URL = 'https://ework.example.vn';
export const TEST_HOST = 'ework.example.vn';
export const TEST_PEPPER = 'oauth-test-pepper-0123456789abcdef0123';
export const TEST_CURSOR_SECRET = 'mcp-test-cursor-secret-0123456789abcdef';

/** Env for an MCP-enabled API behind one proxy hop (Nginx). Call before importing `app`. */
export const setOAuthTestEnv = (overrides: Record<string, string | undefined> = {}) => {
  const values: Record<string, string | undefined> = {
    MCP_ENABLED: 'true',
    MCP_TOKEN_PEPPER: TEST_PEPPER,
    MCP_TOKEN_PEPPER_VERSION: '1',
    MCP_CURSOR_SECRET: TEST_CURSOR_SECRET,
    PUBLIC_BASE_URL: TEST_PUBLIC_BASE_URL,
    TRUST_PROXY: 'loopback',
    TRUST_PROXY_HOPS: '1',
    JWT_SECRET: process.env.JWT_SECRET || 'oauth-test-jwt-secret-0123456789abcdef',
    MONGO_URI: process.env.MONGO_URI || 'mongodb://127.0.0.1:1/unused',
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

export type RawResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
};

export type RawRequest = {
  method?: string;
  path: string;
  headers?: Record<string, string | undefined>;
  body?: string | Buffer;
  /** Sends `X-Forwarded-Proto: https` unless false (default true). */
  https?: boolean;
  /** Overrides the Host header (default `TEST_HOST`). */
  host?: string;
};

export type TestServer = {
  readonly port: number;
  send(options: RawRequest): Promise<RawResponse>;
  json(method: string, path: string, body: unknown, headers?: Record<string, string | undefined>): Promise<RawResponse>;
};

/** Starts the app (or another handler, e.g. a test MCP router) once per test file (before/after hooks). */
export const useOAuthServer = (handler: RequestListener = app as unknown as RequestListener): TestServer => {
  let server: Server | null = null;
  let port = 0;

  before(async () => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  const send = (options: RawRequest) => new Promise<RawResponse>((resolve, reject) => {
    const headers: Record<string, string> = { host: options.host ?? TEST_HOST };
    if (options.https !== false) headers['x-forwarded-proto'] = 'https';
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value === undefined) delete headers[key.toLowerCase()];
      else headers[key.toLowerCase()] = value;
    }
    if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
    const req = httpRequest({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });

  return {
    get port() { return port; },
    send,
    json: (method, path, body, headers = {}) => send({
      method,
      path,
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    }),
  };
};

/** Parses `Set-Cookie` headers into `{name: {value, attributes}}`. */
export const parseSetCookies = (headers: IncomingHttpHeaders) => {
  const list = headers['set-cookie'] ?? [];
  const result: Record<string, { value: string; attributes: string[]; raw: string }> = {};
  for (const raw of list) {
    const [pair, ...attributes] = raw.split(';').map((part) => part.trim());
    const index = pair.indexOf('=');
    result[pair.slice(0, index)] = { value: pair.slice(index + 1), attributes, raw };
  }
  return result;
};
