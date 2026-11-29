/**
 * app/lib/classifyHostname.ts
 *
 * Pure function: maps a normalised hostname string to a UI network label.
 *
 * CONTRACT
 * --------
 * - Returns one of: 'Base Mainnet' | 'Base Sepolia' | 'Local / Dev' |
 *   'Preview' | 'Unknown Network' | '—'
 * - Input should be lower-cased with trailing dot stripped (see normalizeHostname).
 * - This label is INFORMATIONAL ONLY. It is NOT a wallet chain-ID check
 *   and MUST NOT be used to authorise transactions or bypass risk gates.
 *
 * ALLOWLIST POLICY (Strict Hardening)
 * -----------------------------------
 * 1. Production: ONLY 'pndigi.site' (exact match).
 *    'www.pndigi.site' is NOT included because no operational evidence exists
 *    in repository config (vercel.json, .env*, DOMAIN_MAP.md, SSOT.md).
 * 2. Testnet: ONLY 'testnet.pndigi.site' (exact match).
 *    No substring match on 'testnet' to prevent spoofing by unverified domains.
 * 3. Local: 'localhost', '127.0.0.1', '0.0.0.0' (exact match).
 * 4. Preview: Vercel preview deployments (*.vercel.app).
 *    No broad prefix matching (preview.*, preview-* removed).
 * 5. Everything else falls through to 'Unknown Network'.
 */

/** Explicit allowlist - ONLY hostnames verified as production. */
const PRODUCTION_HOSTNAMES = new Set<string>([
  'pndigi.site',
]);

/** Explicit allowlist - ONLY hostnames verified as testnet. */
const TESTNET_HOSTNAMES = new Set<string>([
  'testnet.pndigi.site',
]);

/** Local-development exact-match hostnames. */
const LOCAL_HOSTNAMES = new Set<string>([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
]);

/**
 * Normalise a raw hostname by lowercasing and stripping trailing dots.
 */
export function normalizeHostname(raw: string): string {
  return raw.toLowerCase().replace(/\.+$/, '');
}

/**
 * Classify a normalised hostname into a UI network label.
 *
 * @param host - Lowercase hostname with trailing dot already stripped.
 *
 * Exported for unit testing without a DOM environment.
 */
export function classifyHostname(host: string): string {
  // 1. Production allowlist (exact match)
  if (PRODUCTION_HOSTNAMES.has(host)) return 'Base Mainnet';

  // 2. Testnet allowlist (exact match - no broad substring match)
  if (TESTNET_HOSTNAMES.has(host)) return 'Base Sepolia';

  // 3. Local development (exact match)
  if (LOCAL_HOSTNAMES.has(host)) return 'Local / Dev';

  // 4. Vercel preview URLs (deterministic subdomain on vercel.app)
  if (host.endsWith('.vercel.app')) return 'Preview';

  // 5. Fallback for unverified or foreign hostnames
  return 'Unknown Network';
}

/**
 * Public entry point used by HeaderNav.
 *
 * Handles:
 *  - SSR guard (window unavailable): returns '—' (neutral dash).
 *  - Hostname normalisation: lowercase + trailing-dot strip.
 */
export function getNetworkLabel(): string {
  if (typeof window === 'undefined') {
    return '—';
  }
  return classifyHostname(normalizeHostname(window.location.hostname));
}
