/**
 * For office-document unit tests that stub the models instead of running Mongo
 * (Story 9.1 moved these writes into `runMutation` with an AuditLog row).
 *
 * `runMutation` sees a standalone server (no transactions) and runs the write
 * once with a null session, exactly as the web does with MCP off; AuditLog
 * rows are collected in the returned array instead of reaching a database.
 * Transactions, rollback and CAS are proven on a real replica set in
 * `mcp-office-document-foundation.test.ts`.
 */
import { after, before } from 'node:test';
import AuditLogModel from '../../models/audit-log.model';

export const stubOfficeDocumentMutations = () => {
  const audits: any[] = [];
  const mongooseRuntime = require('mongoose');
  let restore: (() => void) | null = null;
  before(() => {
    const originalStartSession = mongooseRuntime.startSession;
    const originalCreate = (AuditLogModel as any).create;
    mongooseRuntime.startSession = async () => ({
      withTransaction: async () => { throw new Error('Transaction numbers are only allowed on a replica set member or mongos'); },
      endSession: async () => {},
    });
    (AuditLogModel as any).create = async (entry: unknown) => {
      const rows = Array.isArray(entry) ? entry : [entry];
      audits.push(...rows);
      return Array.isArray(entry) ? rows : entry;
    };
    restore = () => {
      mongooseRuntime.startSession = originalStartSession;
      (AuditLogModel as any).create = originalCreate;
    };
  });
  after(() => restore?.());
  return audits;
};
