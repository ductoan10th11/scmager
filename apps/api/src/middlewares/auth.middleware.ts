import { randomUUID } from 'node:crypto';
import { isValidObjectId } from 'mongoose';
import { NextFunction, Request, Response } from 'express';
import { AUTH_COOKIE_NAME, parseCookies } from '../utils/cookie';
import { verifyJwt } from '../utils/jwt';
import { unauthorized } from '../utils/http-error';
import { userRepository } from '../repositories/user.repository';
import { toAuthUser } from '../utils/auth-user';
import { getRequestContext, runWithRequestContext } from '../utils/request-context';

export const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
  let actorId: string;
  try {
    const token = parseCookies(req.headers.cookie)[AUTH_COOKIE_NAME];
    if (!token) {
      next(unauthorized('Authentication cookie is missing.'));
      return;
    }

    const payload = verifyJwt(token);
    if (!payload) {
      next(unauthorized('Authentication session is invalid or expired.'));
      return;
    }
    if (!isValidObjectId(payload.id)) {
      next(unauthorized('Authentication session is invalid or expired.'));
      return;
    }

    const user = await userRepository.findAuthById(payload.id);
    if (!user || user.status !== 'ACTIVE') {
      next(unauthorized('Authentication user is inactive or no longer exists.'));
      return;
    }

    const authUser = toAuthUser(user);
    if (!authUser) {
      next(unauthorized('Authentication user role is invalid.'));
      return;
    }

    (req as any).currentUser = authUser;
    (req as any).currentUserDocument = user;
    actorId = authUser.id;
  } catch (err) {
    // DB timeout, network error, etc. – do not leak details
    next(unauthorized('Authentication failed due to a server error.'));
    return;
  }

  // AD-45: the rest of the request runs inside the request context.
  const existing = getRequestContext();
  if (existing) {
    if (!existing.actorId) existing.actorId = actorId;
    next();
    return;
  }
  runWithRequestContext(
    { via: 'web', actorId, traceId: (req as any).traceId ?? randomUUID() },
    () => next(),
  );
};
