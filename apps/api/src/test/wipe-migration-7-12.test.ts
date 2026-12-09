import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import mongoose from 'mongoose';
import {
  EMPTY_COLLECTIONS,
  KEEP_COLLECTIONS,
  classifyCollections,
} from '../scripts/wipe-migration-7-12';

test('K1–K2: every model collection is either kept or emptied, never both', async () => {
  const modelsDir = path.resolve(__dirname, '../models');
  for (const file of readdirSync(modelsDir)) {
    if (file.endsWith('.model.ts')) await import(path.join(modelsDir, file));
  }
  const names = mongoose.modelNames().map((name) => mongoose.model(name).collection.collectionName);
  const plan = classifyCollections(names);
  assert.deepEqual(plan.unknown, [], `classify these collections first: ${plan.unknown.join(', ')}`);
  const overlap = KEEP_COLLECTIONS.filter((name) => (EMPTY_COLLECTIONS as readonly string[]).includes(name));
  assert.deepEqual(overlap, []);
});

test('K1–K2: people, settings, MCP/OAuth, connectors and the audit log stay; document and work data go', () => {
  const plan = classifyCollections([
    'users', 'organizations', 'departments', 'roles', 'configs', 'auditlogs', 'connectors', 'mcptokens',
    'officedocumentcontexts', 'tasks', 'workdeclarations', 'notifications', 'mcpcalllogs', 'leadershipassessments',
    'system.views', 'somethingnew',
  ]);
  assert.deepEqual(plan.keep, ['auditlogs', 'configs', 'connectors', 'departments', 'mcptokens', 'organizations', 'roles', 'users']);
  assert.deepEqual(plan.empty, ['leadershipassessments', 'mcpcalllogs', 'notifications', 'officedocumentcontexts', 'tasks', 'workdeclarations']);
  assert.deepEqual(plan.unknown, ['somethingnew']);
});
