import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import OfficeDocumentContextModel from '../models/office-document-context.model';
import { runExtensionStatusOnlyIngest } from '../services/extension-status-ingest.service';

// The sync runs unless EXTENSION_STATUS_SYNC_ENABLED is 'false'. The host's .env
// may switch it off, which must not leak into tests of the running sync.
let hostStatusSyncFlag: string | undefined;
beforeEach(() => {
  hostStatusSyncFlag = process.env.EXTENSION_STATUS_SYNC_ENABLED;
  delete process.env.EXTENSION_STATUS_SYNC_ENABLED;
});
afterEach(() => {
  if (hostStatusSyncFlag === undefined) delete process.env.EXTENSION_STATUS_SYNC_ENABLED;
  else process.env.EXTENSION_STATUS_SYNC_ENABLED = hostStatusSyncFlag;
});

test('status-only ingest selects unfinished extension incoming contexts and updates only their status projection', async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const originalUpdateOne = OfficeDocumentContextModel.updateOne;
  const filters: any[] = [];
  const updates: any[] = [];
  const chain = {
    sort: () => chain,
    limit: () => chain,
    lean: async () => [{
      _id: '507f1f77bcf86cd799439011',
      pageType: 'incoming',
      externalDocumentId: 'EXT-123',
      observation: { soKyHieu: '01/TEST' },
      statusSync: { attempts: 0 },
    }],
  };

  OfficeDocumentContextModel.find = ((filter: unknown) => {
    filters.push(filter);
    return chain;
  }) as unknown as typeof OfficeDocumentContextModel.find;
  OfficeDocumentContextModel.updateOne = (async (filter: unknown, update: unknown) => {
    updates.push({ filter, update });
    return { modifiedCount: 1 };
  }) as unknown as typeof OfficeDocumentContextModel.updateOne;
  try {
    const result = await runExtensionStatusOnlyIngest({}, {
      getCsrfToken: async () => 'csrf',
      getTrackLog: async () => [{
        id: '9',
        sender: { username: 'vanthu-xathientan', fullName: 'Văn thư xã Thiện Tân' },
        receiver: { username: 'tvhung-04', fullName: 'Trần Văn Hưng' },
        action: 'Đã tạo phúc đáp', content: '', comment: 'Điểm: 3.2. Đồng xử lý: Người không hiển thị. Thao tác: Đã tạo phúc đáp',
        receivedAt: null, processingAt: null, completedAt: '23/07/2026 09:00',
      }],
      resolveDocumentWorkflow: (async () => ({ status: 'COMPLETED', currentAssignee: null, primaryAssignee: null, assignees: [] })) as any,
      disposeSession: async () => {},
    });
    assert.deepEqual(result, { selected: 1, synced: 1, completed: 1, failed: 0, sessionHealed: 0, errors: [] });
    assert.equal(filters.length, 1);
    assert.equal(filters[0].pageType, 'incoming');
    assert.deepEqual(filters[0].origin, { $ne: 'MANUAL' });
    assert.deepEqual(filters[0]['statusSync.completed'], { $ne: true });
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].filter, { _id: '507f1f77bcf86cd799439011', 'statusSync.completed': { $ne: true } });
    assert.equal(updates[0].update.$set['statusSync.status'], 'COMPLETED');
    assert.equal(updates[0].update.$set['statusSync.completed'], true);
    assert.equal(updates[0].update.$set['statusSync.trackLogs'].length, 1);
    // The extension owns the document's own fields; this job writes statusSync
    // only, so a sync must never overwrite note, comment, point, rework count
    // or timeline that the extension supplied.
    const written = Object.keys(updates[0].update.$set);
    assert.equal(
      written.some((key) => key.startsWith('observation.')),
      false,
      `status sync must not touch observation fields, got: ${written.join(', ')}`,
    );
  } finally {
    OfficeDocumentContextModel.find = originalFind;
    OfficeDocumentContextModel.updateOne = originalUpdateOne;
  }
});

test('status sync switched off reads and writes nothing', async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const originalFlag = process.env.EXTENSION_STATUS_SYNC_ENABLED;
  let reads = 0;
  OfficeDocumentContextModel.find = (() => {
    reads += 1;
    throw new Error('status sync must not read documents while switched off');
  }) as unknown as typeof OfficeDocumentContextModel.find;
  process.env.EXTENSION_STATUS_SYNC_ENABLED = 'false';
  try {
    const result = await runExtensionStatusOnlyIngest();
    assert.deepEqual(result, { selected: 0, synced: 0, completed: 0, failed: 0, sessionHealed: 0, errors: [] });
    assert.equal(reads, 0);
  } finally {
    OfficeDocumentContextModel.find = originalFind;
    if (originalFlag === undefined) delete process.env.EXTENSION_STATUS_SYNC_ENABLED;
    else process.env.EXTENSION_STATUS_SYNC_ENABLED = originalFlag;
  }
});

test('a final clerk-created response is completed even before the outgoing document has a number', async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const originalUpdateOne = OfficeDocumentContextModel.updateOne;
  const updates: any[] = [];
  const chain = {
    sort: () => chain,
    limit: () => chain,
    lean: async () => [{
      _id: '507f1f77bcf86cd799439012',
      sourceHost: 'vanphongdientu.langson.gov.vn',
      pageType: 'incoming',
      externalDocumentId: 'EXT-124',
      observation: { soKyHieu: '02/TEST' },
      statusSync: { attempts: 0 },
    }],
  };

  OfficeDocumentContextModel.find = (() => chain) as unknown as typeof OfficeDocumentContextModel.find;
  OfficeDocumentContextModel.updateOne = (async (_filter: unknown, update: unknown) => {
    updates.push(update);
    return { modifiedCount: 1 };
  }) as unknown as typeof OfficeDocumentContextModel.updateOne;
  try {
    const result = await runExtensionStatusOnlyIngest({}, {
      getCsrfToken: async () => 'csrf',
      getTrackLog: async () => [{
        id: '10',
        sender: { username: 'vanthu-xathientan', fullName: 'Văn thư xã Thiện Tân' },
        receiver: { username: '', fullName: '' },
        action: 'Đã tạo phúc đáp', content: '', comment: '',
        receivedAt: null, processingAt: null, completedAt: '23/07/2026 09:00',
      }],
      resolveDocumentWorkflow: (async () => ({ status: 'COMPLETED', currentAssignee: null, primaryAssignee: null, assignees: [] })) as any,
      disposeSession: async () => {},
    });

    assert.deepEqual(result, { selected: 1, synced: 1, completed: 1, failed: 0, sessionHealed: 0, errors: [] });
    assert.equal(updates[0].$set['statusSync.status'], 'COMPLETED');
    assert.equal(updates[0].$set['statusSync.completed'], true);
    assert.equal(updates[0].$set['statusSync.completedRule'], 'LATEST_TRACKLOG_VANTHU_TAO_PHUC_DAP');
  } finally {
    OfficeDocumentContextModel.find = originalFind;
    OfficeDocumentContextModel.updateOne = originalUpdateOne;
  }
});

test('reads are paced apart so the job does not fire a burst the source could flag', async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const originalUpdateOne = OfficeDocumentContextModel.updateOne;
  const DELAY = 40;
  process.env.EXTENSION_STATUS_INGEST_REQUEST_DELAY_MS = String(DELAY);
  process.env.EXTENSION_STATUS_INGEST_REQUEST_JITTER_PERCENT = '0';
  const rows = ['a', 'b', 'c'].map((id) => ({
    _id: id,
    pageType: 'incoming',
    externalDocumentId: `EXT-${id}`,
    observation: { soKyHieu: `${id}/TEST` },
    statusSync: { attempts: 0 },
  }));
  const chain = { sort: () => chain, limit: () => chain, lean: async () => rows };
  OfficeDocumentContextModel.find = (() => chain) as unknown as typeof OfficeDocumentContextModel.find;
  OfficeDocumentContextModel.updateOne = (async () => ({ modifiedCount: 1 })) as unknown as typeof OfficeDocumentContextModel.updateOne;

  const callTimes: number[] = [];
  try {
    const result = await runExtensionStatusOnlyIngest({}, {
      getCsrfToken: async () => 'csrf',
      getTrackLog: async () => {
        callTimes.push(Date.now());
        return [{
          id: '1', sender: { username: 'u', fullName: 'U' }, receiver: { username: '', fullName: '' },
          action: '', content: '', comment: '', receivedAt: null, processingAt: null, completedAt: null,
        }];
      },
      resolveDocumentWorkflow: (async () => ({ status: 'IN_PROGRESS', currentAssignee: null, primaryAssignee: null, assignees: [] })) as any,
      disposeSession: async () => {},
    });
    assert.equal(result.selected, 3);
    assert.equal(callTimes.length, 3, 'every selected document is read once');
    // Two gaps between three reads, each at least the configured delay (small slack for timer jitter).
    assert.ok(callTimes[1] - callTimes[0] >= DELAY - 5, `gap 1 = ${callTimes[1] - callTimes[0]}ms`);
    assert.ok(callTimes[2] - callTimes[1] >= DELAY - 5, `gap 2 = ${callTimes[2] - callTimes[1]}ms`);
  } finally {
    delete process.env.EXTENSION_STATUS_INGEST_REQUEST_DELAY_MS;
    delete process.env.EXTENSION_STATUS_INGEST_REQUEST_JITTER_PERCENT;
    OfficeDocumentContextModel.find = originalFind;
    OfficeDocumentContextModel.updateOne = originalUpdateOne;
  }
});
