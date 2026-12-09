/**
 * Role "Chuyên viên giám sát" (SUPERVISOR), mirrored from apps/api/src/utils/roles.ts.
 * It holds the office chief's powers except user, role and connector management (I2),
 * stays a specialist for its own work (I3), and only ADMIN gives it (I4).
 * These only decide what to show: the API applies the same rules.
 */
const codeOf = (role) => (typeof role === "string" ? role : role?.code ?? "");

export const ROLE_LABELS = {
  ADMIN: "Quản trị hệ thống",
  OFFICE_CHIEF: "Chánh văn phòng",
  SUPERVISOR: "Chuyên viên giám sát",
  COMMUNE_LEADER: "Lãnh đạo UBND xã",
  DEPARTMENT_LEADER: "Lãnh đạo phòng",
  SPECIALIST: "Chuyên viên",
};

export const isSupervisor = (role) => codeOf(role) === "SUPERVISOR";
export const hasOfficeChiefPowers = (role) => ["OFFICE_CHIEF", "SUPERVISOR"].includes(codeOf(role));
export const worksAsSpecialist = (role) => ["SPECIALIST", "SUPERVISOR"].includes(codeOf(role));
/** The level a role acts with over others: a supervisor acts as an office chief. */
export const authorityLevel = (role) => (isSupervisor(role) ? 1 : Number(role?.level ?? 99));

/**
 * ADMIN only runs the system: organizations, users, connectors, ingest and
 * its own account settings. Every other page is for the people who do the work.
 */
export const ADMIN_HOME = "/users";
const ADMIN_PATHS = ["/users", "/organizations", "/connectors", "/ingest-monitor", "/settings"];
export const isAdmin = (role) => codeOf(role) === "ADMIN";
export const adminMayOpen = (path) =>
  ADMIN_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
/** Where a signed-in user lands. */
export const homePathFor = (role) => (isAdmin(role) ? ADMIN_HOME : "/dashboard");
