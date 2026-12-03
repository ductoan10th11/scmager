import type { AuthUser } from '../types/auth';

/**
 * The only builder of `AuthUser` (AD-37). Used by `requireAuth`, socket auth
 * and, later, the MCP token verifier, so permissions never diverge.
 * Returns null when the user has no populated role.
 */
export const toAuthUser = (user: any): AuthUser | null => {
  const role = user?.role;
  if (!role) return null;

  const org = user?.organization;
  const dept = user?.department;
  return {
    id: String(user._id),
    email: user.email,
    username: user.username,
    fullName: user.fullName,
    position: user.position ?? null,
    role: {
      id: String(role._id),
      code: role.code,
      name: role.name,
      level: role.level,
    },
    organization: org ? String(org._id ?? org) : null,
    department: dept ? String(dept._id ?? dept) : null,
    status: user.status,
  };
};
