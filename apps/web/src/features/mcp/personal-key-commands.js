// Story 8.17: what the MCP tab shows ONCE after a personal key is created.
//
// - Claude Code (CLI): `claude mcp add` with an HTTP transport and a bearer
//   header (https://code.claude.com/docs/en/mcp). `--header` is variadic, so it
//   stays LAST, after the name and URL. One line, double quotes only: the same
//   text works in bash/zsh, Windows cmd and PowerShell because the key and URL
//   contain no character those shells expand (checked below).
// - Claude Desktop: `mcp-remote` (pinned) as a stdio bridge. The header value
//   comes from `env` (`Authorization:${EWORK_AUTH}`, no space) to avoid the
//   Windows space-in-args bug documented in the mcp-remote README.

/** Pinned exact version (npm `latest` on 2026-12-03). Node.js 18+ is required. */
export const MCP_REMOTE_VERSION = '0.17.2'
export const MCP_SERVER_NAME = 'ework'

const KEY_PATTERN = /^ewk_at_[A-Za-z0-9_-]{49}$/
// HTTPS URL without whitespace, quotes or shell metacharacters (`$ % ^ & | < > ( ) ; !`).
const URL_PATTERN = /^https:\/\/[A-Za-z0-9.\-:]+(\/[A-Za-z0-9._~\-/]*)?$/

/** True when both values can be embedded verbatim in the commands below. */
export const isSafeKeyPayload = (mcpUrl, key) =>
  typeof mcpUrl === 'string' && URL_PATTERN.test(mcpUrl) && typeof key === 'string' && KEY_PATTERN.test(key)

export const claudeCodeCommand = (mcpUrl, key) =>
  `claude mcp add --transport http --scope user ${MCP_SERVER_NAME} ${mcpUrl} --header "Authorization: Bearer ${key}"`

export const claudeDesktopConfig = (mcpUrl, key) => JSON.stringify({
  mcpServers: {
    [MCP_SERVER_NAME]: {
      command: 'npx',
      args: ['-y', `mcp-remote@${MCP_REMOTE_VERSION}`, mcpUrl, '--header', 'Authorization:${EWORK_AUTH}'],
      env: { EWORK_AUTH: `Bearer ${key}` },
    },
  },
}, null, 2)

export const CLAUDE_DESKTOP_CONFIG_PATHS = {
  macos: '~/Library/Application Support/Claude/claude_desktop_config.json',
  windows: '%APPDATA%\\Claude\\claude_desktop_config.json',
}
