// ============================================================================
// RTRADER ENVIRONMENT CONFIGURATION & ISOLATION MODULE
// ============================================================================
//
// Invariants:
// 1. Strict separation of testnet (Base Sepolia: 84532) and production (Base Mainnet: 8453).
// 2. Fail-closed: Never silently fall back from testnet to production or vice-versa.
// 3. Reject unallowlisted or mismatched Host headers (anti-host-header-injection).
// 4. Redis keys are strictly namespaced by environment (e.g., testnet:*, prod:*).
// ============================================================================

export type AppEnvironment = 'production' | 'testnet' | 'development' | 'test';

export interface EnvironmentConfig {
  env: AppEnvironment;
  domain: string;
  canonicalUrl: string;
  chainId: number;
  chainHex: string;
  chainName: string;
  redisPrefix: string;
}

const ALLOWED_DOMAINS: Record<string, AppEnvironment> = {
  'pndigi.site': 'production',
  'www.pndigi.site': 'production',
  'testnet.pndigi.site': 'testnet',
  'rbtrade.fun': 'production',
  'www.rbtrade.fun': 'production',
  'testnet.rbtrade.fun': 'testnet',
  'staging.rbtrade.fun': 'testnet',
  'localhost': 'development',
  '127.0.0.1': 'development',
};

/**
 * Validates and normalizes an environment variable value.
 * Strict rules:
 * - If key is present in process.env, it must be a non-empty string.
 * - Whitespace-only strings are rejected with SECURITY_MISCONFIGURATION.
 * - Normalizes allowed aliases:
 *     production / prod -> production
 *     testnet / staging -> testnet
 *     development / dev -> development
 *     test -> test
 * - Any unrecognized value is rejected with SECURITY_MISCONFIGURATION.
 */
export function parseAndNormalizeEnv(key: string, rawVal: unknown): AppEnvironment | null {
  if (rawVal === undefined) return null;
  if (typeof rawVal !== 'string') {
    throw new Error(`SECURITY_MISCONFIGURATION: ${key} must be a string.`);
  }
  const trimmed = rawVal.trim();
  if (trimmed.length === 0) {
    throw new Error(`SECURITY_MISCONFIGURATION: ${key} is configured but is empty or whitespace-only.`);
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'production' || lower === 'prod') return 'production';
  if (lower === 'testnet' || lower === 'staging') return 'testnet';
  if (lower === 'development' || lower === 'dev') return 'development';
  if (lower === 'test') return 'test';

  throw new Error(
    `SECURITY_MISCONFIGURATION: Unrecognized ${key} value "${rawVal}". Allowed environments: production, testnet, development, test.`
  );
}

/**
 * Resolves active application environment with strict fail-closed security.
 * Invariants:
 * 1. Strict separation of testnet and production.
 * 2. In NODE_ENV=production, APP_ENV is mandatory and cannot be 'development' or 'test'.
 * 3. Client NEXT_PUBLIC_APP_ENV cannot independently authorize production server runtime.
 * 4. Conflicting explicit environments throw ENVIRONMENT_CONFLICT immediately.
 * 5. Whitespace-only and unknown environment values throw SECURITY_MISCONFIGURATION.
 * 6. Zero heuristic environment guessing (no chain ID or URL-based inference).
 */
export function getAppEnvironment(): AppEnvironment {
  const appEnv = parseAndNormalizeEnv('APP_ENV', process.env.APP_ENV);
  const publicEnv = parseAndNormalizeEnv('NEXT_PUBLIC_APP_ENV', process.env.NEXT_PUBLIC_APP_ENV);

  // 1. Strict Conflict Detection
  if (appEnv && publicEnv && appEnv !== publicEnv) {
    throw new Error(
      `ENVIRONMENT_CONFLICT: Server APP_ENV ("${process.env.APP_ENV}") conflicts with client NEXT_PUBLIC_APP_ENV ("${process.env.NEXT_PUBLIC_APP_ENV}").`
    );
  }

  // 2. Normalize and check NODE_ENV
  const rawNodeEnv = process.env.NODE_ENV;
  const nodeEnv = typeof rawNodeEnv === 'string' ? rawNodeEnv.trim().toLowerCase() : undefined;

  // Validate NODE_ENV allowlist if explicitly set
  if (nodeEnv !== undefined && nodeEnv !== 'production' && nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error(
      `SECURITY_MISCONFIGURATION: Unrecognized NODE_ENV value "${rawNodeEnv}". Allowed runtimes: production, development, test.`
    );
  }

  // 3. Mandatory Production Runtime Policy
  if (nodeEnv === 'production') {
    if (!appEnv) {
      throw new Error(
        'SECURITY_MISCONFIGURATION: APP_ENV must be explicitly configured in production runtime (NODE_ENV=production). NEXT_PUBLIC_APP_ENV cannot independently authorize server runtime.'
      );
    }
    if (appEnv === 'development' || appEnv === 'test') {
      throw new Error(
        `SECURITY_MISCONFIGURATION: APP_ENV="${process.env.APP_ENV}" is forbidden when NODE_ENV=production. Development and test modes cannot run in a production runtime.`
      );
    }
    return appEnv;
  }

  // 4. Non-Production Runtime Policy (development, test, or undefined)
  // CRITICAL INVARIANT: APP_ENV=production is strictly forbidden in non-production runtimes!
  if (appEnv === 'production') {
    throw new Error(
      `SECURITY_MISCONFIGURATION: APP_ENV="production" is forbidden in non-production runtime (NODE_ENV=${rawNodeEnv || 'development'}). Production environment cannot run in a non-production runtime.`
    );
  }
  if (publicEnv === 'production') {
    throw new Error(
      `SECURITY_MISCONFIGURATION: NEXT_PUBLIC_APP_ENV="production" is forbidden in non-production runtime (NODE_ENV=${rawNodeEnv || 'development'}). Client variable cannot authorize production mode.`
    );
  }

  // 5. Non-Production Server Environment Precedence
  if (appEnv) {
    return appEnv;
  }

  // 6. Non-Production Fallback via NEXT_PUBLIC_APP_ENV
  if (publicEnv) {
    return publicEnv;
  }

  // 7. Automated Testing Fallback (Vitest / Bun)
  if (nodeEnv === 'test') {
    return 'test';
  }

  // 8. Default Development Fallback
  return 'development';
}

/**
 * Returns the environment configuration for the active environment.
 */
export function getEnvironmentConfig(envOverride?: AppEnvironment): EnvironmentConfig {
  const env = envOverride || getAppEnvironment();

  switch (env) {
    case 'production':
      return {
        env: 'production',
        domain: 'rbtrade.fun',
        canonicalUrl: 'https://rbtrade.fun',
        chainId: 8453,
        chainHex: '0x2105',
        chainName: 'Base Mainnet',
        redisPrefix: 'prod:',
      };
    case 'testnet':
      return {
        env: 'testnet',
        domain: 'testnet.rbtrade.fun',
        canonicalUrl: 'https://testnet.rbtrade.fun',
        chainId: 84532,
        chainHex: '0x14a34',
        chainName: 'Base Sepolia Testnet',
        redisPrefix: 'testnet:',
      };
    case 'test':
      return {
        env: 'test',
        domain: 'localhost:3000',
        canonicalUrl: 'http://localhost:3000',
        chainId: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? 8453 : 84532,
        chainHex: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? '0x2105' : '0x14a34',
        chainName: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? 'Base Mainnet' : 'Base Sepolia Testnet',
        redisPrefix: 'test:',
      };
    case 'development':
    default:
      return {
        env: 'development',
        domain: 'localhost:3000',
        canonicalUrl: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000',
        chainId: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? 8453 : 84532,
        chainHex: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? '0x2105' : '0x14a34',
        chainName: process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '8453' ? 'Base Mainnet' : 'Base Sepolia Testnet',
        redisPrefix: 'dev:',
      };
  }
}

/**
 * Validates request Host against allowlist and current environment.
 * Throws an explicit error if Host is untrusted or mismatches the active environment (Fail-Closed).
 */
export function validateAndResolveHost(rawHost?: string | null): { domain: string; env: AppEnvironment } {
  const currentEnv = getAppEnvironment();
  const config = getEnvironmentConfig(currentEnv);

  if (!rawHost || typeof rawHost !== 'string') {
    return { domain: config.domain, env: currentEnv };
  }

  // Strip port if present (e.g., localhost:3000 -> localhost)
  const cleanHost = rawHost.split(':')[0].toLowerCase().trim();

  // Allow test/dev environments to accept localhost / 127.0.0.1
  if ((currentEnv === 'development' || currentEnv === 'test') && (cleanHost === 'localhost' || cleanHost === '127.0.0.1')) {
    return { domain: rawHost.toLowerCase().trim(), env: currentEnv };
  }

  const matchedEnv = ALLOWED_DOMAINS[cleanHost];
  if (!matchedEnv) {
    if (currentEnv === 'production' || currentEnv === 'testnet') {
      throw new Error(`SECURITY_ERROR: Untrusted Host header "${rawHost}". Host not allowlisted for ${currentEnv}.`);
    }
    return { domain: config.domain, env: currentEnv };
  }

  if ((currentEnv === 'production' && matchedEnv !== 'production') ||
      (currentEnv === 'testnet' && matchedEnv !== 'testnet')) {
    throw new Error(`ENVIRONMENT_MISMATCH: Host "${rawHost}" (${matchedEnv}) does not match active environment "${currentEnv}".`);
  }

  return { domain: cleanHost, env: matchedEnv };
}

/**
 * Authoritative SIWE configuration resolver for the active request.
 */
export function getSiweConfig(reqHost?: string | null): {
  domain: string;
  uri: string;
  chainId: number;
  statement: string;
} {
  const currentEnv = getAppEnvironment();
  const config = getEnvironmentConfig(currentEnv);
  const resolved = validateAndResolveHost(reqHost);

  const protocol = (currentEnv === 'development' || currentEnv === 'test') && resolved.domain.includes('localhost')
    ? 'http'
    : 'https';

  const uri = `${protocol}://${resolved.domain}/auth/login`;

  return {
    domain: resolved.domain,
    uri,
    chainId: config.chainId,
    statement: 'Sign in to Degen Launchpad & Trading Terminal Platform',
  };
}

/**
 * Prefixes a Redis key with the active environment namespace (e.g. `testnet:siwe:...`).
 */
export function formatRedisKey(rawKey: string): string {
  const config = getEnvironmentConfig();
  const prefix = config.redisPrefix;

  if (rawKey.startsWith('prod:') || rawKey.startsWith('testnet:') || rawKey.startsWith('dev:') || rawKey.startsWith('test:')) {
    return rawKey;
  }

  return `${prefix}${rawKey}`;
}

/**
 * Returns canonical app URL for links, OpenGraph, and redirects.
 */
export function getCanonicalAppUrl(): string {
  const config = getEnvironmentConfig();
  return config.canonicalUrl;
}

/**
 * Validates that a chainId is registered in the known multi-chain network registry.
 *
 * SECURITY CONTRACT (FINDING-A24-04 fix):
 * - Accepts any chainId that is registered in KNOWN_NETWORKS (packages/network-registry/rpc-manager.ts).
 * - Rejects completely unknown chainIds with SECURITY_MISCONFIGURATION to prevent rogue-network attacks.
 * - Does NOT enforce a single-chain lock — multi-chain EVM deployment is intentional (Base, Robinhood, Arbitrum, BSC, etc.).
 * - Environment-specific routing (production vs testnet) is enforced at the RPC/contract-address layer, not here.
 *
 * PREVIOUS BEHAVIOUR (pre A2.8.30.24 fix):
 *   Production was hard-locked to 8453; testnet to 84532. This blocked all multi-chain bounty settlement.
 */
export function validateChainAndContractConsistency(targetChainId: number): void {
  // Import KNOWN_NETWORKS inline to avoid circular dependency (env-config has no network-registry dep).
  // Known chain IDs: Base Mainnet (8453), Base Sepolia (84532), Robinhood (4663),
  //   BSC Mainnet (56), BSC Testnet (97), Arbitrum One (42161),
  //   Polygon (137), Optimism (10), Arc Mainnet (5042).
  const REGISTERED_CHAIN_IDS = new Set([8453, 84532, 4663, 56, 97, 42161, 137, 10, 5042]);

  if (!REGISTERED_CHAIN_IDS.has(targetChainId)) {
    throw new Error(
      `SECURITY_MISCONFIGURATION: Chain ID ${targetChainId} is not registered in KNOWN_NETWORKS. ` +
      `Registered IDs: ${[...REGISTERED_CHAIN_IDS].join(', ')}. ` +
      `Add the chain to packages/network-registry/rpc-manager.ts before using it.`
    );
  }
  // Chain is registered. Environment-level isolation (production URL ≠ testnet URL,
  // dedicated contract addresses per chain) is enforced at the call site (web3-provider / RPC manager).
}
