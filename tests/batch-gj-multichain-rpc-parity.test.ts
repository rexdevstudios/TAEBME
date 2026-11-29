import { describe, expect, test } from 'bun:test';
import { KNOWN_NETWORKS } from '../packages/network-registry/rpc-manager';
import { getEvmPublicClient, resolveEvmRpcUrls } from '../packages/launchpad/evm-verifier';

describe('Phase GJ — Full 9-Chain Multi-Chain & Multi-RPC Failover Parity', () => {
  test('GJ-1: Every network in KNOWN_NETWORKS resolves >= 1 valid HTTPS RPC URL', () => {
    const networks = Object.values(KNOWN_NETWORKS);
    expect(networks.length).toBe(9);

    for (const def of networks) {
      const urls = resolveEvmRpcUrls(def.networkId);
      expect(urls.length).toBeGreaterThanOrEqual(1);
      for (const u of urls) {
        expect(u.startsWith('https://')).toBe(true);
      }
    }

    // Core high-traffic networks must have >= 2 Multi-RPC failover URLs
    for (const id of [
      'base-mainnet',
      'base-sepolia',
      'arbitrum-mainnet',
      'bsc-mainnet',
      'bsc-testnet',
      'optimism-mainnet',
      'polygon-mainnet',
    ]) {
      expect(resolveEvmRpcUrls(id).length).toBeGreaterThanOrEqual(2);
    }
  });

  test('GJ-2: getEvmPublicClient returns a valid PublicClient with matching chain.id for all 9 KNOWN_NETWORKS', () => {
    for (const def of Object.values(KNOWN_NETWORKS)) {
      const client = getEvmPublicClient(def.networkId);
      expect(client).not.toBeNull();
      expect(client?.chain?.id).toBe(def.chainId);
    }
  });
});
