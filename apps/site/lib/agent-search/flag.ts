/** VIL-827. Off, /.well-known/search is a 404 and llms.txt does not name it. Exactly `true` is on. */
export const SITE_AGENT_ENDPOINT_ENABLED_ENV = 'SITE_AGENT_ENDPOINT_ENABLED';

export function siteAgentEndpointEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[SITE_AGENT_ENDPOINT_ENABLED_ENV] === 'true';
}
