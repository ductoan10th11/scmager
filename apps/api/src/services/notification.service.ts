import { isValidObjectId, type ClientSession } from 'mongoose';
import { notificationRepository } from '../repositories/notification.repository';
import { DepartmentModel, RoleModel, UserModel, WorkDeclarationModel } from '../models';
import { AuthUser } from '../types/auth';
import { badRequest, forbidden, notFound } from '../utils/http-error';
import { emitUserNotification, emitUserNotificationChanged } from '../realtime/ingest.socket';

const OUTBOX_MAX_ATTEMPTS = 5;
const OUTBOX_LOCK_MS = 60_000;
const OUTBOX_BASE_RETRY_MS = 1_000;
const POINT_ADJUSTMENT_PENDING_TYPES = [
  'WORK_DECLARATION_POINT_ADJUSTMENT_REQUESTED',
  'WORK_DECLARATION_POINT_ADJUSTMENT_FORWARDED',
];

type WorkDeclarationOutboxInput = {
  session: ClientSession | null;
  recipient: string;
  actor?: string | null;
  type: string;
  title: string;
  message?: string;
  entityId: string;
  organizationId: string;
  revision: number;
  metadata?: Record<string, unknown>;
};

const parsePagination = (query: Record<string, unknown>) => {
  const page = Math.max(Number(query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const assertObjectId = (value: unknown, field: string) => {
  if (!value || typeof value !== 'string' || !isValidObjectId(value)) {
    throw badRequest(`${field} must be a valid ObjectId.`);
  }
  return value;
};

const startOfToday = () => {
  const value = new Date();
  value.setHours(0, 0, 0, 0);
  return value;
};

const reconcileWorkDeclarationNotifications = async (recipient: string) => {
  const pending = await notificationRepository.findUnreadWorkDeclarationActions(recipient);
  if (!pending.length) return;
  const recipientUser: any = await UserModel.findById(recipient)
    .select('organization department role')
    .populate('role', 'code')
    .lean();
  const declarationIds = [...new Set(pending.map((item: any) => String(item.relatedId)))];
  const declarations = await WorkDeclarationModel.find({ _id: { $in: declarationIds } })
    .select('_id organization department status approval.currentApprover approval.openToHigher pointAdjustment.status pointAdjustment.currentApprover')
    .lean();
  const currentById = new Map(declarations.map((item: any) => [String(item._id), item]));
  const staleIds = pending.filter((notification: any) => {
    const declaration: any = currentById.get(String(notification.relatedId));
    if (POINT_ADJUSTMENT_PENDING_TYPES.includes(notification.type)) {
      return !declaration
        || declaration.pointAdjustment?.status !== 'PENDING'
        || String(declaration.pointAdjustment?.currentApprover ?? '') !== recipient;
    }
    if (!declaration || !['PENDING_APPROVAL', 'PENDING_COMPLETION'].includes(declaration.status)) {
      return true;
    }
    if (!declaration.approval?.openToHigher) {
      return String(declaration.approval?.currentApprover ?? '') !== recipient;
    }
    if (!recipientUser || String(recipientUser.organization ?? '') !== String(declaration.organization ?? '')) {
      return true;
    }
    if (['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER'].includes(recipientUser.role?.code)) {
      return false;
    }
    return recipientUser.role?.code !== 'DEPARTMENT_LEADER'
      || String(recipientUser.department ?? '') !== String(declaration.department ?? '');
  }).map((item: any) => String(item._id));
  if (!staleIds.length) return;
  await notificationRepository.markManyRead(staleIds);
  emitUserNotificationChanged(recipient);
};

export const createNotification = async ({
  recipient,
  actor = null,
  type,
  title,
  message,
  body,
  entityModel,
  entityId,
  relatedModel,
  relatedId,
  metadata = {},
}: {
  recipient: string;
  actor?: string | null;
  type: string;
  title: string;
  message?: string;
  body?: string;
  entityModel?: string;
  entityId?: string;
  relatedModel?: string;
  relatedId?: string;
  metadata?: Record<string, unknown>;
}) => {
  if (!recipient || !type || !title) return null;
  const model = relatedModel ?? entityModel;
  const id = relatedId ?? entityId;
  if (!model || !id || !isValidObjectId(String(id)) || !isValidObjectId(String(recipient))) return null;

  const dedupeKey = metadata?.dedupeKey;
  if (dedupeKey) {
    const existing = await notificationRepository.findOne({
      recipient,
      type,
      'metadata.dedupeKey': dedupeKey,
      createdAt: { $gte: startOfToday() },
    });
    if (existing) return existing;
  }

  const notification = await notificationRepository.create({
    recipient,
    actor,
    type,
    title,
    body: message ?? body,
    relatedModel: model,
    relatedId: id,
    metadata,
  });
  // Delivery is intentionally left to the durable publisher.  Emitting here
  // would race a transaction and duplicate a later outbox delivery.
  return notification;
};

/**
 * Transactional producer contract for the revisioned work lifecycle.  It only
 * persists an in-app outbox record; the publisher emits after commit.
 */
export const enqueueWorkDeclarationNotification = async ({
  session,
  recipient,
  actor = null,
  type,
  title,
  message,
  entityId,
  organizationId,
  revision,
  metadata = {},
}: WorkDeclarationOutboxInput): Promise<void> => {
  if (
    !isValidObjectId(recipient) || !isValidObjectId(entityId)
    || !isValidObjectId(organizationId) || !Number.isInteger(revision) || revision < 1
  ) {
    throw badRequest('Notification outbox scope or revision is invalid.');
  }
  await notificationRepository.upsertWorkDeclarationOutbox({
    recipient,
    actor: actor && isValidObjectId(actor) ? actor : null,
    organizationId,
    type,
    title: String(title).slice(0, 240),
    body: message ? String(message).slice(0, 1000) : undefined,
    relatedModel: 'WorkDeclaration',
    relatedId: entityId,
    revision,
    metadata: { ...metadata, dedupeKey: `work:${entityId}:${type}:${revision}` },
  }, session);
};

const safeOutboxError = (error: unknown) => error instanceof Error
  ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 500)
  : 'Notification publisher failed.';

export const notificationPublisherService = {
  async tick(maxItems = 50): Promise<number> {
    const limit = Math.min(Math.max(maxItems, 1), 100);
    let published = 0;
    for (let index = 0; index < limit; index += 1) {
      const now = new Date();
      const notification: any = await notificationRepository.claimOutbox(
        now,
        new Date(now.getTime() - OUTBOX_LOCK_MS),
      );
      if (!notification) break;
      try {
        emitUserNotification(String(notification.recipient), {
          id: String(notification._id),
          type: notification.type,
          title: notification.title,
          revision: notification.revision,
        });
        await notificationRepository.markOutboxPublished(String(notification._id));
        published += 1;
      } catch (error) {
        const attempts = Number(notification.outboxAttempts ?? 0) + 1;
        const deadLetter = attempts >= OUTBOX_MAX_ATTEMPTS;
        const delay = OUTBOX_BASE_RETRY_MS * (2 ** Math.min(attempts - 1, 8));
        await notificationRepository.rescheduleOutbox(
          String(notification._id),
          attempts,
          new Date(Date.now() + delay),
          safeOutboxError(error),
          deadLetter,
        );
      }
    }
    return published;
  },
};

export const notifyUser = async (
  recipient: string | null | undefined,
  payload: Omit<Parameters<typeof createNotification>[0], 'recipient'>,
) => {
  if (!recipient) return null;
  return createNotification({ ...payload, recipient: String(recipient) });
};

export const notifyDepartmentLeaders = async (
  departmentId: string | null | undefined,
  payload: Omit<Parameters<typeof createNotification>[0], 'recipient'>,
) => {
  if (!departmentId || !isValidObjectId(String(departmentId))) return [];
  const department = await DepartmentModel.findById(departmentId).select('leader');
  const recipients = new Set<string>();
  if (department?.leader) recipients.add(String(department.leader));

  const role = await RoleModel.findOne({ code: 'DEPARTMENT_LEADER' }).select('_id');
  if (role) {
    const users = await UserModel.find({
      role: (role as any)._id,
      department: departmentId,
      status: 'ACTIVE',
    }).select('_id');
    users.forEach((user: any) => recipients.add(String(user._id)));
  }

  return Promise.all([...recipients].map((recipient) => createNotification({
    ...payload,
    recipient,
  })));
};

export const notifyRoleUsers = async (
  roleCode: string,
  organizationId: string | null | undefined,
  payload: Omit<Parameters<typeof createNotification>[0], 'recipient'>,
) => {
  const role = await RoleModel.findOne({ code: roleCode }).select('_id');
  if (!role) return [];

  const filter: Record<string, unknown> = {
    role: (role as any)._id,
    status: 'ACTIVE',
  };
  if (organizationId && isValidObjectId(String(organizationId))) {
    filter.organization = organizationId;
  }

  const users = await UserModel.find(filter).select('_id');
  return Promise.all(users.map((user: any) => createNotification({
    ...payload,
    recipient: String(user._id),
  })));
};

export const listNotificationsService = async (
  actor: AuthUser,
  query: Record<string, unknown>,
) => {
  await reconcileWorkDeclarationNotifications(actor.id);
  const { page, limit, skip } = parsePagination(query);
  const filter: Record<string, unknown> = { recipient: actor.id };
  if (query.unread === 'true' || query.status === 'unread') filter.readAt = null;

  const [items, total] = await Promise.all([
    notificationRepository.findMany(filter, skip, limit),
    notificationRepository.count(filter),
  ]);

  return {
    data: items,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const getUnreadCountService = async (actor: AuthUser) => {
  await reconcileWorkDeclarationNotifications(actor.id);
  const count = await notificationRepository.count({ recipient: actor.id, readAt: null });
  return { data: { count } };
};

/**
 * One of the caller's own notifications, scoped exactly like
 * `markNotificationReadService` (anything else is 404). Read by the MCP
 * ownership guard of `mark_notification_read` (AD-55).
 */
export const getOwnNotificationService = async (actor: AuthUser, id: unknown) => {
  const notificationId = assertObjectId(id, 'id');
  const notification = await notificationRepository.findOne({ _id: notificationId, recipient: actor.id });
  if (!notification) throw notFound('Notification not found.');
  return { data: notification };
};

export const markNotificationReadService = async (actor: AuthUser, id: unknown) => {
  const notificationId = assertObjectId(id, 'id');
  const notification = await notificationRepository.markRead(notificationId, actor.id);
  if (!notification) throw notFound('Notification not found.');
  if (String((notification as any).recipient?._id ?? (notification as any).recipient) !== actor.id) {
    throw forbidden('Access denied.');
  }
  emitUserNotificationChanged(actor.id);
  return { data: notification };
};

export const markAllNotificationsReadService = async (actor: AuthUser) => {
  await notificationRepository.markAllRead(actor.id);
  emitUserNotificationChanged(actor.id);
  return { data: { success: true } };
};

export const markWorkDeclarationNotificationsRead = async (
  recipient: string,
  declarationId: string,
) => {
  await notificationRepository.markRelatedRead(recipient, declarationId, [
    'WORK_DECLARATION_SUBMITTED',
    'WORK_DECLARATION_FORWARDED',
  ]);
  emitUserNotificationChanged(recipient);
};

export const markAllWorkDeclarationNotificationsRead = async (declarationId: string) => {
  const types = ['WORK_DECLARATION_SUBMITTED', 'WORK_DECLARATION_FORWARDED'];
  const recipients = await notificationRepository.unreadRelatedRecipients(declarationId, types);
  await Promise.all(recipients.map((recipient: any) => (
    notificationRepository.markRelatedRead(String(recipient), declarationId, types)
  )));
  recipients.forEach((recipient: any) => emitUserNotificationChanged(String(recipient)));
};

export const markWorkDeclarationPointAdjustmentNotificationsRead = async (
  recipient: string,
  declarationId: string,
) => {
  await notificationRepository.markRelatedRead(recipient, declarationId, POINT_ADJUSTMENT_PENDING_TYPES);
  emitUserNotificationChanged(recipient);
};

export const markAllWorkDeclarationPointAdjustmentNotificationsRead = async (declarationId: string) => {
  const recipients = await notificationRepository.unreadRelatedRecipients(
    declarationId,
    POINT_ADJUSTMENT_PENDING_TYPES,
  );
  await Promise.all(recipients.map((recipient: any) => (
    notificationRepository.markRelatedRead(String(recipient), declarationId, POINT_ADJUSTMENT_PENDING_TYPES)
  )));
  recipients.forEach((recipient: any) => emitUserNotificationChanged(String(recipient)));
};

export const markAllDocumentResultNotificationsRead = async (linkId: string) => {
  const types = ['DOCUMENT_RESULT_SUBMITTED', 'DOCUMENT_RESULT_FORWARDED'];
  const recipients = await notificationRepository.unreadRelatedModelRecipients(
    'DocumentResultLink',
    linkId,
    types,
  );
  await Promise.all(recipients.map((recipient: any) => (
    notificationRepository.markRelatedModelRead(
      String(recipient),
      'DocumentResultLink',
      linkId,
      types,
    )
  )));
  recipients.forEach((recipient: any) => emitUserNotificationChanged(String(recipient)));
};
