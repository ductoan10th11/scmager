/**
 * Role "Chuyên viên giám sát" (SUPERVISOR), docs/migration_7-12/chot-diem-va-extension.md
 * C6 + I1–I4:
 * - I2: every power of OFFICE_CHIEF, except managing users, roles and connectors;
 * - I3: still a specialist: assigned work, credited and ranked in KPI like one,
 *   and never scoring or deciding a complaint on their own documents;
 * - I4: only ADMIN gives or takes the role.
 *
 * Its role level is the specialist's (4), so the hierarchy treats the person as
 * a specialist (who can assign them work, who approves their declarations).
 * When it acts on others it does so with the office chief's level: see
 * `authorityLevel`.
 */
export const SUPERVISOR_ROLE = 'SUPERVISOR';

type RoleLike = { code?: string | null; level?: number | null } | null | undefined;
const codeOf = (role: RoleLike | string) => (typeof role === 'string' ? role : role?.code ?? '');

/** The roles holding the office chief's powers (I2). */
export const OFFICE_CHIEF_ROLES = ['OFFICE_CHIEF', SUPERVISOR_ROLE] as const;

export const hasOfficeChiefPowers = (role: RoleLike | string) =>
  (OFFICE_CHIEF_ROLES as readonly string[]).includes(codeOf(role));

/** The roles worked, credited and ranked as a specialist (I3). */
export const SPECIALIST_ROLES = ['SPECIALIST', SUPERVISOR_ROLE] as const;

export const worksAsSpecialist = (role: RoleLike | string) =>
  (SPECIALIST_ROLES as readonly string[]).includes(codeOf(role));

export const isSupervisor = (role: RoleLike | string) => codeOf(role) === SUPERVISOR_ROLE;

/** The office chief's level. */
const OFFICE_CHIEF_LEVEL = 1;

/**
 * The level a role acts with over other people: a supervisor acts as an office
 * chief would. The level of the person acted on stays their own role's level.
 */
export const authorityLevel = (role: RoleLike) =>
  (isSupervisor(role) ? OFFICE_CHIEF_LEVEL : Number(role?.level));
