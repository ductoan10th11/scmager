/**
 * DB fixtures for the OAuth authorize/consent tests (Story 8.4): roles, users
 * with real password hashes, org MCP setting, a registered client and a
 * session cookie. Requires the replica-set harness to be connected.
 */
import { createHash, randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { RoleModel } from '../../models/role.model';
import { UserModel } from '../../models/user.model';
import { OrganizationModel } from '../../models/organization.model';
import { McpOrgSettingModel } from '../../models/mcp-org-setting.model';
import { McpOAuthClientModel } from '../../models/mcp-oauth-client.model';
import { clearMcpOrgSettingCache } from '../../services/mcp-org-setting.service';
import { AUTH_COOKIE_NAME } from '../../utils/cookie';
import { signJwt } from '../../utils/jwt';
import { hashPassword } from '../../utils/password';

export const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
export const MCP_URL = 'https://ework.example.vn/api/mcp';
export const PASSWORD = 'Mat-khau-dung-123';
// One shared hash keeps fixtures fast (pbkdf2 120k rounds per hash).
const PASSWORD_HASH = hashPassword(PASSWORD);

export const pkcePair = () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

export type Fixture = {
  organizationId: string;
  otherOrganizationId: string;
  specialist: { id: string; cookie: string };
  leader: { id: string; cookie: string };
  admin: { id: string; cookie: string };
  orphan: { id: string; cookie: string };
  otherOrgUser: { id: string; cookie: string };
  clientId: string;
};

const sessionCookie = (id: string, email: string) =>
  `${AUTH_COOKIE_NAME}=${signJwt({ id, email, exp: Math.floor(Date.now() / 1000) + 3600 })}`;

export const seedOAuthFixture = async (options: { orgEnabled?: boolean } = {}): Promise<Fixture> => {
  clearMcpOrgSettingCache();
  const roles = await RoleModel.create([
    { code: 'ADMIN', name: 'Quản trị', level: 0 },
    { code: 'DEPARTMENT_LEADER', name: 'Trưởng phòng', level: 3 },
    { code: 'SPECIALIST', name: 'Chuyên viên', level: 4 },
  ]);
  const roleId = (code: string) => roles.find((role: any) => role.code === code)!._id;
  const [org, otherOrg] = await OrganizationModel.create([
    { name: 'UBND Xã A', code: 'XA-A', type: 'COMMUNE' },
    { name: 'UBND Xã B', code: 'XA-B', type: 'COMMUNE' },
  ]);

  const makeUser = async (username: string, role: string, organization: Types.ObjectId | null) => {
    const user = await UserModel.create({
      username,
      fullName: `Người dùng ${username}`,
      email: `${username}@example.test`,
      passwordHash: PASSWORD_HASH,
      role: roleId(role),
      organization,
      status: 'ACTIVE',
    });
    return { id: String(user._id), cookie: sessionCookie(String(user._id), `${username}@example.test`) };
  };

  const specialist = await makeUser('chuyenvien', 'SPECIALIST', org._id);
  const leader = await makeUser('truongphong', 'DEPARTMENT_LEADER', org._id);
  const admin = await makeUser('quantri', 'ADMIN', org._id);
  const orphan = await makeUser('khongtochuc', 'SPECIALIST', null);
  const otherOrgUser = await makeUser('xab', 'SPECIALIST', otherOrg._id);

  await McpOrgSettingModel.create([
    { organization: org._id, enabled: options.orgEnabled ?? true },
    { organization: otherOrg._id, enabled: false },
  ]);
  const client = await McpOAuthClientModel.create({
    clientId: 'ewk_client_test_claude_0001',
    clientName: 'Claude',
    redirectUris: [CLAUDE_CALLBACK],
  });

  return {
    organizationId: String(org._id),
    otherOrganizationId: String(otherOrg._id),
    specialist,
    leader,
    admin,
    orphan,
    otherOrgUser,
    clientId: client.clientId,
  };
};

export const authorizeQuery = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value);
  return `/api/oauth/authorize?${search.toString()}`;
};

export const validAuthorizeParams = (clientId: string, challenge: string, overrides: Record<string, string | undefined> = {}) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: CLAUDE_CALLBACK,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'state-from-claude-123',
  resource: MCP_URL,
  scope: 'mcp offline_access',
  ...overrides,
});
