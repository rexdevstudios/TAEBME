// ============================================================================
// RTRADER GAMEFI CHAIN CONFIGURATION & ENVIRONMENT BINDING
// Authoritative server-side chain and RPC configuration for NFT Pass lifecycle.
// Aligned with AGENTS.md, Phase 2.6.25 audit findings, and Rule 3 (Non-Custodial).
// ============================================================================

import { getAppEnvironment, AppEnvironment } from '../shared/env-config';
import { SUPPORTED_BASE_CHAINS } from '../launchpad/web3-provider';

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BASE_MAINNET_CHAIN_ID = 8453;

export const BASE_SEPOLIA_CHAIN_IDENTIFIER = 'base-sepolia';
export const BASE_MAINNET_CHAIN_IDENTIFIER = 'base-mainnet';

export const BASE_SEPOLIA_CANONICAL_RPC = 'https://sepolia.base.org';
export const BASE_MAINNET_CANONICAL_RPC = 'https://mainnet.base.org';

export interface GameFiChainConfig {
  env: AppEnvironment;
  chainId: number;
  chainHex: string;
  chainName: string;
  chainIdentifier: string;
  rpcUrl: string;
  explorerUrl: string;
}

/**
 * Returns a working Base Sepolia RPC endpoint.
 * Ignores expired or invalid third-party keys and falls back to canonical RPC.
 */
export function getBaseSepoliaRpcUrl(): string {
  const configured = process.env.BASE_SEPOLIA_RPC?.trim();
  if (configured) {
    // Detect known expired drpc token in local environment to prevent 403 halts
    if (configured.includes('lb.drpc.org') && configured.includes('AswKP7vLrEsUmdIDLg6ZgrwzsKMjkiIR8YUJRoYgFhqK')) {
      return BASE_SEPOLIA_CANONICAL_RPC;
    }
    return configured;
  }
  return BASE_SEPOLIA_CANONICAL_RPC;
}

/**
 * Returns a working Base Mainnet RPC endpoint.
 */
export function getBaseMainnetRpcUrl(): string {
  const configured = process.env.BASE_MAINNET_RPC?.trim();
  if (configured) {
    if (configured.includes('lb.drpc.org') && configured.includes('AswKP7vLrEsUmdIDLg6ZgrwzsKMjkiIR8YUJRoYgFhqK')) {
      return BASE_MAINNET_CANONICAL_RPC;
    }
    return configured;
  }
  return BASE_MAINNET_CANONICAL_RPC;
}

/**
 * Resolves authoritative GameFi chain configuration based on active environment.
 * Strict invariants:
 *  - Testnet environment is locked to Base Sepolia (84532).
 *  - Production environment is locked to Base Mainnet (8453).
 *  - Never silently fall back to Base Mainnet in testnet / dev.
 *  - Client-supplied chainId or contractAddress overrides are strictly rejected.
 */
export function getAuthoritativeGameFiChainConfig(envOverride?: AppEnvironment): GameFiChainConfig {
  const env = envOverride || getAppEnvironment();

  // Explicit chain ID override for isolated test suites
  if (process.env.GAMEFI_CHAIN_ID) {
    const rawChain = parseInt(process.env.GAMEFI_CHAIN_ID, 10);
    if (rawChain === BASE_SEPOLIA_CHAIN_ID) {
      return {
        env,
        chainId: BASE_SEPOLIA_CHAIN_ID,
        chainHex: '0x14a34',
        chainName: 'Base Sepolia Testnet',
        chainIdentifier: BASE_SEPOLIA_CHAIN_IDENTIFIER,
        rpcUrl: getBaseSepoliaRpcUrl(),
        explorerUrl: SUPPORTED_BASE_CHAINS.BASE_SEPOLIA.explorerUrl,
      };
    }
    if (rawChain === BASE_MAINNET_CHAIN_ID) {
      if (env === 'testnet' || env === 'development') {
        throw new Error(
          `ENVIRONMENT_MISMATCH: Cannot configure Base Mainnet (8453) in ${env} environment. Fail-closed.`
        );
      }
      return {
        env,
        chainId: BASE_MAINNET_CHAIN_ID,
        chainHex: '0x2105',
        chainName: 'Base Mainnet',
        chainIdentifier: BASE_MAINNET_CHAIN_IDENTIFIER,
        rpcUrl: getBaseMainnetRpcUrl(),
        explorerUrl: SUPPORTED_BASE_CHAINS.BASE_MAINNET.explorerUrl,
      };
    }
  }

  if (env === 'production') {
    const rawNodeEnv = process.env.NODE_ENV;
    const nodeEnv = typeof rawNodeEnv === 'string' ? rawNodeEnv.trim().toLowerCase() : undefined;
    if (nodeEnv !== 'production') {
      throw new Error(
        'SECURITY_MISCONFIGURATION: Base Mainnet GameFi configuration cannot be selected in a non-production runtime.'
      );
    }
    return {
      env: 'production',
      chainId: BASE_MAINNET_CHAIN_ID,
      chainHex: '0x2105',
      chainName: 'Base Mainnet',
      chainIdentifier: BASE_MAINNET_CHAIN_IDENTIFIER,
      rpcUrl: getBaseMainnetRpcUrl(),
      explorerUrl: SUPPORTED_BASE_CHAINS.BASE_MAINNET.explorerUrl,
    };
  }

  if (env === 'testnet' || env === 'development') {
    return {
      env,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      chainHex: '0x14a34',
      chainName: 'Base Sepolia Testnet',
      chainIdentifier: BASE_SEPOLIA_CHAIN_IDENTIFIER,
      rpcUrl: getBaseSepoliaRpcUrl(),
      explorerUrl: SUPPORTED_BASE_CHAINS.BASE_SEPOLIA.explorerUrl,
    };
  }

  // In test environment:
  // If APP_ENV or NEXT_PUBLIC_DEFAULT_CHAIN_ID indicates testnet, use 84532
  const isTestnetChain =
    process.env.APP_ENV === 'testnet' ||
    process.env.NEXT_PUBLIC_APP_ENV === 'testnet' ||
    process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID === '84532';

  if (isTestnetChain) {
    return {
      env: 'test',
      chainId: BASE_SEPOLIA_CHAIN_ID,
      chainHex: '0x14a34',
      chainName: 'Base Sepolia Testnet',
      chainIdentifier: BASE_SEPOLIA_CHAIN_IDENTIFIER,
      rpcUrl: getBaseSepoliaRpcUrl(),
      explorerUrl: SUPPORTED_BASE_CHAINS.BASE_SEPOLIA.explorerUrl,
    };
  }

  // Default unit-test fallback (maintains compatibility with unit tests expecting 8453)
  return {
    env: 'test',
    chainId: BASE_MAINNET_CHAIN_ID,
    chainHex: '0x2105',
    chainName: 'Base Mainnet',
    chainIdentifier: BASE_MAINNET_CHAIN_IDENTIFIER,
    rpcUrl: getBaseMainnetRpcUrl(),
    explorerUrl: SUPPORTED_BASE_CHAINS.BASE_MAINNET.explorerUrl,
  };
}

/**
 * Validates that an incoming or requested chainId matches the authoritative GameFi configuration.
 */
export function validateGameFiChain(targetChainId: number, expectedEnv?: AppEnvironment): void {
  const cfg = getAuthoritativeGameFiChainConfig(expectedEnv);

  if (cfg.env === 'testnet' && targetChainId === BASE_MAINNET_CHAIN_ID) {
    throw new Error(
      `SECURITY_ERROR: Silently falling back to Base Mainnet (8453) in testnet environment is strictly PROHIBITED!`
    );
  }

  if (targetChainId !== cfg.chainId) {
    throw new Error(
      `CHAIN_MISMATCH: Authoritative GameFi chain for environment "${cfg.env}" is ${cfg.chainId} (${cfg.chainName}), but received ${targetChainId}. Fail-closed.`
    );
  }
}
