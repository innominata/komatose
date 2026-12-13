import { REMOTE_PROVIDERS } from '../remoteProviders';

/**
 * Environment variable names sent as Bearer tokens to model endpoints.
 * Allow catalog names and ordinary API key variables, and refuse the app's own secrets.
 */
export const BLOCKED_PROBE_KEY = /SECRET|PASSWORD|SESSION|DATABASE|COOKIE|^SCAN_/;

export function allowedProbeKeyEnv(name: string): boolean {
	if (!name) return true;
	if (!/^[A-Z][A-Z0-9_]*$/.test(name) || BLOCKED_PROBE_KEY.test(name)) return false;
	if (/_(API_KEY|KEY|TOKEN)$/.test(name)) return true;
	return REMOTE_PROVIDERS.some((item) => item.apiKeyEnv === name);
}

/** Scrub a secret from upstream error bodies or logs before surfacing them. */
export function redactSecret(text: string, secret: string): string {
	return secret ? text.split(secret).join('[redacted]') : text;
}
