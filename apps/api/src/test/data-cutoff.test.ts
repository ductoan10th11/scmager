import assert from 'node:assert/strict';
import test from 'node:test';
import OfficeDocumentContextModel from '../models/office-document-context.model';
import { runExtensionStatusOnlyIngest } from '../services/extension-status-ingest.service';
import { outgoingProductReconciliationInternals } from '../services/outgoing-product-reconciliation.service';
import { DEFAULT_DATA_CUTOFF_DATE, dataCutoff, notBeforeDataCutoff } from '../utils/data-cutoff';

const withCutoffEnv = async (value: string | undefined, run: () => Promise<void> | void) => {
  const previous = process.env.DATA_CUTOFF_DATE;
  if (value === undefined) delete process.env.DATA_CUTOFF_DATE;
  else process.env.DATA_CUTOFF_DATE = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.DATA_CUTOFF_DATE;
    else process.env.DATA_CUTOFF_DATE = previous;
  }
};

test('K3: the cutoff is 09/12/2026 at 00:00 Vietnam time unless DATA_CUTOFF_DATE moves it', async () => {
  assert.equal(DEFAULT_DATA_CUTOFF_DATE, '2026-12-09');
  await withCutoffEnv(undefined, () => {
    assert.equal(dataCutoff().toISOString(), '2026-12-08T17:00:00.000Z');
  });
  await withCutoffEnv('2027-01-01', () => {
    assert.equal(dataCutoff().toISOString(), '2026-12-31T17:00:00.000Z');
  });
  for (const invalid of ['09/12/2026', '2026-02-31', 'today']) {
    await withCutoffEnv(invalid, () => {
      const warn = console.warn;
      console.warn = () => {};
      try {
        assert.equal(dataCutoff().toISOString(), '2026-12-08T17:00:00.000Z', invalid);
      } finally {
        console.warn = warn;
      }
    });
  }
});

test('K3: a day before the cutoff is old data; the cutoff day itself and a missing day are not', () => {
  const cutoff = dataCutoff('2026-12-09');
  assert.equal(notBeforeDataCutoff(new Date('2026-12-08T23:59:59+07:00'), cutoff), false);
  assert.equal(notBeforeDataCutoff(new Date('2026-12-09T00:00:00+07:00'), cutoff), true);
  assert.equal(notBeforeDataCutoff(new Date('2026-12-15T08:00:00+07:00'), cutoff), true);
  assert.equal(notBeforeDataCutoff(null, cutoff), true);
});

test('K3: the outgoing sync and its backfill skip documents published before the cutoff', () => {
  const item = (documentId: string, ngayVanBan: string) => ({
    documentId, ngayVanBan, soKyHieu: '', trichYeu: '', donViBanHanh: '', hinhThuc: '', doKhan: '', donViSoanThao: '',
  });
  const kept = outgoingProductReconciliationInternals.publishedFromCutoff([
    item('1', '30/11/2026'),
    item('2', '08/12/2026'),
    item('3', '09/12/2026'),
    item('4', '10/12/2026 14:30'),
  ], dataCutoff('2026-12-09'));
  assert.deepEqual(kept.map((entry) => entry.documentId), ['3', '4']);
});

test('K3: the track-log sync only reads records created on or after the cutoff', async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const previousFlag = process.env.EXTENSION_STATUS_SYNC_ENABLED;
  delete process.env.EXTENSION_STATUS_SYNC_ENABLED;
  const filters: any[] = [];
  const chain = { sort: () => chain, limit: () => chain, lean: async () => [] };
  OfficeDocumentContextModel.find = ((filter: unknown) => {
    filters.push(filter);
    return chain;
  }) as unknown as typeof OfficeDocumentContextModel.find;
  try {
    await withCutoffEnv(undefined, async () => {
      const result = await runExtensionStatusOnlyIngest();
      assert.equal(result.selected, 0);
    });
    assert.equal(filters.length, 1);
    assert.deepEqual(filters[0].createdAt, { $gte: new Date('2026-12-08T17:00:00.000Z') });
  } finally {
    OfficeDocumentContextModel.find = originalFind;
    if (previousFlag === undefined) delete process.env.EXTENSION_STATUS_SYNC_ENABLED;
    else process.env.EXTENSION_STATUS_SYNC_ENABLED = previousFlag;
  }
});
