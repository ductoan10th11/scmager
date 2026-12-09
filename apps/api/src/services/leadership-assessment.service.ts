import { isValidObjectId } from 'mongoose';
import { AuditLogModel, LeadershipAssessmentModel, UserModel } from '../models';
import type { AuthUser } from '../types/auth';
import { canonicalHash } from '../utils/canonical-hash';
import { HttpError, badRequest, forbidden, notFound } from '../utils/http-error';
import { runMutation, type MutationSession } from '../utils/run-mutation';

const idOf = (value: any) => String(value?._id ?? value ?? '');
const idOrNull = (value: unknown) => idOf(value) || null;
const stamp = (value: unknown) => (value instanceof Date ? value.toISOString() : value ?? null);

// Only leaders above department level rate the three PL4 leadership criteria.
const RATER_ROLES = ['ADMIN', 'OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER'];

const SCORE_FIELDS = ['fieldResultScore', 'executionScore', 'cohesionScore'] as const;
export type LeadershipScoreField = (typeof SCORE_FIELDS)[number];
export const LEADERSHIP_SCORE_FIELDS: readonly LeadershipScoreField[] = SCORE_FIELDS;

/** Audit trail of a rating (Story 9.6, AD-45): one row per upsert, on the assessment record. */
export const LEADERSHIP_ASSESSMENT_AUDIT_ENTITY = 'LeadershipAssessment';
export const LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS = {
  created: 'LEADERSHIP_ASSESSMENT_CREATED',
  updated: 'LEADERSHIP_ASSESSMENT_UPDATED',
} as const;

/**
 * `expectedFingerprint`: the fingerprint a preview returned (CAS, AD-53); the web passes none.
 * `keepExistingWhenEmpty`: a criterion or note left empty keeps the stored value instead of
 * becoming null/'' (tool-catalog `upsert_leadership_assessment`); the web passes none.
 */
export type LeadershipAssessmentMutationOptions = {
  expectedFingerprint?: string | null;
  keepExistingWhenEmpty?: boolean;
};

export const LEADERSHIP_ASSESSMENT_STALE_CODE = 'STALE_FINGERPRINT';
export const LEADERSHIP_ASSESSMENT_STALE_MESSAGE =
  'Đánh giá đã thay đổi sau khi xem trước. Hãy tải lại rồi thử lại.';

const parsePeriod = (value: unknown) => {
  const period = String(value ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('period must use YYYY-MM.');
  return period;
};

const isEmpty = (value: unknown) => value === undefined || value === null || value === '';

// PL4 states each criterion as a ratio, so scores stay within 0..1 the same way
// the workbook's own example rows do.
const parseScore = (value: unknown, field: string) => {
  if (isEmpty(value)) return null;
  const score = Number(value);
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw badRequest(`${field} must be a number between 0 and 1.`);
  }
  return score;
};

const ensureRater = (actor: AuthUser) => {
  if (!RATER_ROLES.includes(actor.role.code)) {
    throw forbidden('Only a commune leader or office chief can rate leadership criteria.');
  }
};

export const listLeadershipAssessmentsService = async (actor: AuthUser, query: Record<string, unknown>) => {
  const period = parsePeriod(query.period);
  if (!actor.organization && actor.role.code !== 'ADMIN') {
    throw forbidden('User has no organization assigned.');
  }
  const filter: Record<string, unknown> = { period };
  if (actor.organization) filter.organization = actor.organization;
  // A department leader may read their own record; everyone else must be a rater.
  if (!RATER_ROLES.includes(actor.role.code)) {
    if (actor.role.code !== 'DEPARTMENT_LEADER') throw forbidden('Access denied.');
    filter.user = actor.id;
  }
  const items = await LeadershipAssessmentModel.find(filter)
    .populate('user', '_id fullName username department')
    .populate('ratedBy', '_id fullName username')
    .lean();
  return { data: items };
};

const withSession = (session: MutationSession) => (session ? { session } : undefined);

/**
 * Every check of an upsert, in the web's order, shared by the write and its
 * preview (Story 9.6): rater role, period, user id, target (active, same
 * organization unless ADMIN, a department leader), then the stored record of
 * that month, the scores (empty ones from the stored record when asked) and
 * the note. Reads only.
 */
const planUpsert = async (
  actor: AuthUser,
  body: Record<string, unknown>,
  options: LeadershipAssessmentMutationOptions,
  session: MutationSession,
) => {
  ensureRater(actor);
  const period = parsePeriod(body.period);
  const userId = String(body.userId ?? '');
  if (!isValidObjectId(userId)) throw badRequest('userId must be a valid ObjectId.');

  const target: any = await UserModel.findById(userId, null, withSession(session))
    .select('_id organization department role status')
    .populate('role', 'code name level')
    .lean();
  if (!target || target.status !== 'ACTIVE') throw notFound('User not found.');
  // Tenant rule (AD-53 org check): a non-ADMIN rater needs an organization and it must be the target's.
  if (actor.role.code !== 'ADMIN' && (!actor.organization || idOf(target.organization) !== actor.organization)) {
    throw forbidden('Access denied.');
  }
  if (target.role?.code !== 'DEPARTMENT_LEADER') {
    throw badRequest('Leadership criteria only apply to department leaders.');
  }

  const organization = idOf(target.organization);
  const existing: any = await LeadershipAssessmentModel.findOne(
    { organization, user: userId, period },
    null,
    withSession(session),
  ).lean();

  const keep = options.keepExistingWhenEmpty === true && Boolean(existing);
  const scores = {} as Record<LeadershipScoreField, number | null>;
  for (const field of SCORE_FIELDS) {
    scores[field] = parseScore(keep && isEmpty(body[field]) ? existing[field] : body[field], field);
  }
  if (SCORE_FIELDS.every((field) => scores[field] === null)) {
    throw badRequest('Provide at least one leadership score.');
  }

  const rawNote = keep && isEmpty(body.note) ? existing.note : body.note;
  const note = rawNote === undefined || rawNote === null ? '' : String(rawNote).trim().slice(0, 2_000);
  return { target, organization, userId, period, existing, scores, note };
};

type UpsertPlan = Awaited<ReturnType<typeof planUpsert>>;

/**
 * AD-53: exactly what an upsert reads or writes — the target's status,
 * organization and role (the checks) and the stored criteria, note, rater and
 * rating time of that month (what it overwrites). Never `updatedAt`.
 */
const fingerprintState = (plan: UpsertPlan) => ({
  target: {
    id: idOf(plan.target._id),
    status: plan.target.status ?? null,
    organization: idOrNull(plan.target.organization),
    role: plan.target.role?.code ?? null,
  },
  period: plan.period,
  assessment: plan.existing
    ? {
        id: idOf(plan.existing._id),
        fieldResultScore: plan.existing.fieldResultScore ?? null,
        executionScore: plan.existing.executionScore ?? null,
        cohesionScore: plan.existing.cohesionScore ?? null,
        note: plan.existing.note ?? '',
        ratedBy: idOrNull(plan.existing.ratedBy),
        ratedAt: stamp(plan.existing.ratedAt),
      }
    : null,
});

export const leadershipAssessmentFingerprint = (plan: UpsertPlan) => canonicalHash(fingerprintState(plan));

/** The criteria and note an upsert sets, and the ones that differ from the stored record. */
const changeOf = (plan: UpsertPlan) => {
  const next = { ...plan.scores, note: plan.note };
  const previous = plan.existing
    ? {
        fieldResultScore: plan.existing.fieldResultScore ?? null,
        executionScore: plan.existing.executionScore ?? null,
        cohesionScore: plan.existing.cohesionScore ?? null,
        note: plan.existing.note ?? '',
      }
    : null;
  const changedFields = (Object.keys(next) as Array<keyof typeof next>)
    .filter((field) => (previous ? previous[field] !== next[field] : next[field] !== null && next[field] !== ''));
  return { next, previous, changedFields };
};

/**
 * Read-only dry run of an upsert (Story 9.6): the same checks, in the same order
 * and with the same errors, as upsertLeadershipAssessmentService. Returns the
 * stored record (with its rater), the values the upsert would set and the
 * fingerprint to pass back as `expectedFingerprint`. Writes nothing.
 */
export const previewLeadershipAssessmentUpsertService = async (
  actor: AuthUser,
  body: Record<string, unknown>,
  options: LeadershipAssessmentMutationOptions = {},
) => {
  const plan = await planUpsert(actor, body, options, null);
  const [person, current] = await Promise.all([
    UserModel.findById(plan.userId).select('_id fullName position department').populate('department', 'name').lean(),
    plan.existing
      ? LeadershipAssessmentModel.findById(plan.existing._id)
          .populate({ path: 'ratedBy', select: '_id fullName position department', populate: { path: 'department', select: 'name' } })
          .lean()
      : null,
  ]);
  const { next, previous, changedFields } = changeOf(plan);
  return {
    data: { period: plan.period, user: person, current: current ?? null },
    change: { created: !plan.existing, previous, next, changedFields },
    fingerprint: leadershipAssessmentFingerprint(plan),
  };
};

const assertFingerprint = (expected: string | null | undefined, plan: UpsertPlan) => {
  if (expected === undefined || expected === null) return;
  if (expected !== leadershipAssessmentFingerprint(plan)) {
    throw new HttpError(409, LEADERSHIP_ASSESSMENT_STALE_MESSAGE, undefined, LEADERSHIP_ASSESSMENT_STALE_CODE);
  }
};

/**
 * Upserts one leader's PL4 criteria for a month. The web sends every criterion
 * and an empty one becomes null (unchanged behaviour). Story 9.6: the write and
 * its AuditLog commit in one `runMutation`; the record is read inside the
 * transaction and compared with `expectedFingerprint` (CAS: a change landing
 * after that read conflicts and re-runs the callback). Nothing happens after
 * the commit, so there is no post-commit step.
 */
export const upsertLeadershipAssessmentService = async (
  actor: AuthUser,
  body: Record<string, unknown>,
  options: LeadershipAssessmentMutationOptions = {},
) => runMutation(async (session) => {
  const plan = await planUpsert(actor, body, options, session);
  assertFingerprint(options.expectedFingerprint, plan);
  const { previous, changedFields } = changeOf(plan);

  const now = new Date();
  const assessment: any = await LeadershipAssessmentModel.findOneAndUpdate(
    { organization: plan.organization, user: plan.userId, period: plan.period },
    { $set: { ...plan.scores, note: plan.note, ratedBy: actor.id, ratedAt: now } },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true, ...(session ? { session } : {}) },
  ).lean();

  const entry = {
    actor: actor.id,
    action: plan.existing ? LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS.updated : LEADERSHIP_ASSESSMENT_AUDIT_ACTIONS.created,
    entityModel: LEADERSHIP_ASSESSMENT_AUDIT_ENTITY,
    entityId: assessment._id,
    organization: plan.organization || null,
    department: actor.department ?? null,
    metadata: {
      user: plan.userId,
      period: plan.period,
      changedCriteria: changedFields,
      previous: previous ? { ...previous, ratedBy: idOrNull(plan.existing.ratedBy), ratedAt: plan.existing.ratedAt ?? null } : null,
      ...plan.scores,
      note: plan.note,
    },
  };
  if (session) await AuditLogModel.create([entry], { session });
  else await AuditLogModel.create(entry);

  return { data: assessment };
});
