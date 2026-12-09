import OfficeDocumentContextModel from '../models/office-document-context.model';
import {
  getCsrfToken,
  getLatestTrackLog,
  getTrackLog,
  isCompletedDocumentTrackLog,
  LANGSON_COMPLETED_RULE,
  type TrackLogItem,
} from './langson-dwr.service';
import { resolveDocumentWorkflow } from './document-workflow.service';
import { langson } from './langson-client.service';
import { dataCutoff } from '../utils/data-cutoff';

export type ExtensionStatusSyncSummary = {
  selected: number;
  synced: number;
  completed: number;
  failed: number;
  sessionHealed: number;
  errors: string[];
};

export type ExtensionStatusSyncLogInfo = {
  contextId: string;
  documentId: string;
  soKyHieu: string;
  status: 'PENDING_RESPONSE' | 'RESPONSE_CREATED' | 'IN_PROGRESS' | 'COMPLETED';
  completed: boolean;
};

export type ExtensionStatusSyncHooks = {
  onDocumentSynced?: (info: ExtensionStatusSyncLogInfo) => void;
};

type StatusOnlyDependencies = {
  getCsrfToken: typeof getCsrfToken;
  getTrackLog: typeof getTrackLog;
  resolveDocumentWorkflow: typeof resolveDocumentWorkflow;
  disposeSession: typeof langson.dispose;
};

const defaultDependencies: StatusOnlyDependencies = {
  getCsrfToken,
  getTrackLog,
  resolveDocumentWorkflow,
  disposeSession: langson.dispose,
};

const numberFromEnv = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
};

const config = () => ({
  // A smaller batch with a human-like pause between reads keeps the job from
  // firing a burst of track-log requests the source could flag as a bot.
  limit: Math.min(100, Math.max(1, Math.floor(numberFromEnv('EXTENSION_STATUS_INGEST_BATCH_SIZE', 15)))),
  orgPrefix: process.env.LANGSON_ORG_PREFIX ?? 'QLVB_LSN_XATHIENTAN.',
  retryBaseMs: Math.max(1_000, numberFromEnv('EXTENSION_STATUS_INGEST_RETRY_BASE_MS', 60_000)),
  retryMaxMs: Math.max(60_000, numberFromEnv('EXTENSION_STATUS_INGEST_RETRY_MAX_MS', 60 * 60_000)),
  sessionHealDelayMs: Math.max(0, numberFromEnv('LANGSON_INGEST_SESSION_HEAL_DELAY_MS', 2_000)),
  // Base pause between two track-log reads, spread by requestJitterPercent so no
  // two reads are exactly the same distance apart. 0 disables pacing.
  requestDelayMs: Math.max(0, numberFromEnv('EXTENSION_STATUS_INGEST_REQUEST_DELAY_MS', 4_500)),
  requestJitterPercent: Math.min(90, Math.max(0, numberFromEnv('EXTENSION_STATUS_INGEST_REQUEST_JITTER_PERCENT', 35))),
});

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

// IdP redirect URLs contain short-lived authentication parameters. They are useful
// for detecting a session failure, but must never be retained in monitoring logs.
const safeErrorMessage = (error: unknown) => messageOf(error)
  .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/giu, '$1?[redacted]')
  .slice(0, 1_000);

const isSessionError = (error: unknown) => /(401|403|unauthorized|forbidden|login|session|authentication|probe failed)/i.test(messageOf(error));
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// A pause of base ± jitter%, e.g. 4500ms ± 35% -> ~2.9s..6.1s, so the gap
// between reads looks like a person clicking, not a fixed-interval scraper.
const jitteredDelay = (baseMs: number, jitterPercent: number) => {
  if (baseMs <= 0) return 0;
  const spread = jitterPercent / 100;
  return Math.max(0, Math.round(baseMs * (1 + (Math.random() * 2 - 1) * spread)));
};

const retryAt = (attempts: number, now: Date, c: ReturnType<typeof config>) => {
  const delay = Math.min(c.retryBaseMs * (2 ** Math.max(0, attempts - 1)), c.retryMaxMs);
  return new Date(now.getTime() + delay);
};

const responseCreated = (log: TrackLogItem | null) => String(log?.action ?? '')
  .normalize('NFC')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase() === 'đã tạo phúc đáp';

const statusFrom = (trackLogs: TrackLogItem[], completed: boolean, workflow: { status?: string }) => {
  if (completed) return 'COMPLETED' as const;
  if (responseCreated(getLatestTrackLog(trackLogs))) return 'RESPONSE_CREATED' as const;
  if (workflow.status === 'IN_PROGRESS') return 'IN_PROGRESS' as const;
  return 'PENDING_RESPONSE' as const;
};

const appendError = (summary: ExtensionStatusSyncSummary, documentId: string, error: unknown) => {
  if (summary.errors.length < 20) summary.errors.push(`${documentId}: ${safeErrorMessage(error)}`.slice(0, 500));
};

/**
 * Reads eOffice track logs for extension-origin incoming contexts only.
 * It deliberately never calls list/discovery APIs and never writes DocumentModel
 * or outgoing-document records.
 */
export async function runExtensionStatusOnlyIngest(
  hooks: ExtensionStatusSyncHooks = {},
  dependencies: StatusOnlyDependencies = defaultDependencies,
): Promise<ExtensionStatusSyncSummary> {
  // Switches off this job alone: the ingest sprint around it keeps running.
  if (process.env.EXTENSION_STATUS_SYNC_ENABLED === 'false') {
    return { selected: 0, synced: 0, completed: 0, failed: 0, sessionHealed: 0, errors: [] };
  }
  const c = config();
  const now = new Date();
  const contexts = await OfficeDocumentContextModel.find({
    pageType: 'incoming',
    origin: { $ne: 'MANUAL' },
    // K3: a record from before the data cutoff is old data; stop reading its track log.
    createdAt: { $gte: dataCutoff() },
    'statusSync.completed': { $ne: true },
    'management.businessCompletion.completed': { $ne: true },
    $or: [
      { 'statusSync.nextRetryAt': null },
      { 'statusSync.nextRetryAt': { $lte: now } },
    ],
  })
    .sort({ 'statusSync.lastAttemptAt': 1, observedAt: 1 })
    .limit(c.limit)
    .lean();

  const summary: ExtensionStatusSyncSummary = {
    selected: contexts.length, synced: 0, completed: 0, failed: 0, sessionHealed: 0, errors: [],
  };
  if (!contexts.length) return summary;

  let csrf: string;
  try {
    csrf = await dependencies.getCsrfToken();
  } catch (error) {
    await Promise.all(contexts.map(async (context: any) => {
      const attempts = Number(context.statusSync?.attempts ?? 0) + 1;
      await OfficeDocumentContextModel.updateOne(
        { _id: context._id, 'statusSync.completed': { $ne: true } },
        { $set: {
          'statusSync.lastAttemptAt': now,
          'statusSync.nextRetryAt': retryAt(attempts, now, c),
          'statusSync.attempts': attempts,
          'statusSync.lastError': safeErrorMessage(error),
        } },
      );
      summary.failed += 1;
      appendError(summary, context.externalDocumentId, error);
    }));
    return summary;
  }

  let processed = 0;
  for (const context of contexts as any[]) {
    // Pace every read after the first; a session heal inside the loop already
    // waits on its own, so this only spaces out the ordinary track-log reads.
    if (processed > 0) await wait(jitteredDelay(c.requestDelayMs, c.requestJitterPercent));
    processed += 1;
    try {
      let trackLogs: TrackLogItem[];
      try {
        trackLogs = await dependencies.getTrackLog(context.externalDocumentId, c.orgPrefix, csrf);
      } catch (error) {
        if (!isSessionError(error)) throw error;
        summary.sessionHealed += 1;
        await dependencies.disposeSession();
        await wait(c.sessionHealDelayMs);
        csrf = await dependencies.getCsrfToken();
        trackLogs = await dependencies.getTrackLog(context.externalDocumentId, c.orgPrefix, csrf);
      }

      // The authoritative terminal event is the latest eOffice track log:
      // the office clerk has created the response.
      const completed = isCompletedDocumentTrackLog(trackLogs);
      const processing = await dependencies.resolveDocumentWorkflow(trackLogs, completed);
      const status = statusFrom(trackLogs, completed, processing);
      // Status sync writes statusSync only. The extension is the source of
      // truth for the document's own fields (note, comment, point, rework
      // count, timeline), so this job must never overwrite any of them.
      const updated = await OfficeDocumentContextModel.updateOne(
        { _id: context._id, 'statusSync.completed': { $ne: true } },
        { $set: {
          'statusSync.status': status,
          'statusSync.completed': completed,
          'statusSync.completedRule': completed ? LANGSON_COMPLETED_RULE : '',
          'statusSync.completedAt': completed ? now : null,
          'statusSync.trackLogs': trackLogs,
          'statusSync.processing': processing,
          'statusSync.lastSyncedAt': now,
          'statusSync.lastAttemptAt': now,
          'statusSync.nextRetryAt': null,
          'statusSync.attempts': 0,
          'statusSync.lastError': '',
        } },
      );
      if (!updated.modifiedCount) continue;

      summary.synced += 1;
      if (completed) summary.completed += 1;
      hooks.onDocumentSynced?.({
        contextId: String(context._id),
        documentId: context.externalDocumentId,
        soKyHieu: String(context.observation?.soKyHieu ?? ''),
        status,
        completed,
      });
    } catch (error) {
      const attempts = Number(context.statusSync?.attempts ?? 0) + 1;
      await OfficeDocumentContextModel.updateOne(
        { _id: context._id, 'statusSync.completed': { $ne: true } },
        { $set: {
          'statusSync.lastAttemptAt': now,
          'statusSync.nextRetryAt': retryAt(attempts, now, c),
          'statusSync.attempts': attempts,
          'statusSync.lastError': safeErrorMessage(error),
        } },
      );
      summary.failed += 1;
      appendError(summary, context.externalDocumentId, error);
    }
  }
  return summary;
}
