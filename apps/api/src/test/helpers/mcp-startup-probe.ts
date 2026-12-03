/**
 * Story 9.7: what `server.ts` runs before it touches the database, in a fresh
 * process with the caller's environment: load the app (mounting `/api/mcp`
 * runs the registry check and the wave gate, AD-57), then the runtime config
 * check, then the startup line. Prints the line and exits 0; any refusal
 * exits non-zero with the error on stderr.
 */
import app from '../../app';
import { describeMcpStartup } from '../../configs/mcp';
import { assertRuntimeConfig } from '../../configs/runtime-config';
import { TOOL_REGISTRY } from '../../mcp/registry';

try {
  void app;
  assertRuntimeConfig();
  console.log(describeMcpStartup(TOOL_REGISTRY));
  process.exit(0);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
