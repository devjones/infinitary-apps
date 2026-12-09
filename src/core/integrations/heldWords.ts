import type { IntegrationView } from "@shared/integrations";

/**
 * What the first mate and crew read about a row the administrator's policy
 * holds (docs/managed-policy.md): without it a held server reads as healthy
 * until a call is refused.
 */
export const HELD_ROSTER_WORDS: Record<NonNullable<IntegrationView["held"]>, string> = {
  // i18n-exempt: words served to the crew, which stay English
  "loopback-policy":
    "held by the administrator's policy, which allows an MCP server on this computer only at localhost or 127.0.0.1 with a port from 1024 to 65535; the captain removes it in Settings → Integrations",
};
