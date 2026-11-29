// ============================================================================
// PURE CHAIN NORMALIZER (Zero Web3/Ethers Dependencies — Client-Bundle Safe)
// ============================================================================

export type SupportedChainId =
  | 'base'
  | 'ethereum'
  | 'solana'
  | 'robinhood'
  | 'arc'
  | 'clanker'
  | 'arbitrum'
  | 'bsc';

/**
 * Normalizes chain alias strings into standardized SupportedChainId.
 */
export function normalizeChainName(chain?: string): SupportedChainId {
  if (!chain) return 'base';
  const c = chain.trim().toLowerCase();
  if (c === 'sol' || c === 'solana' || c === '101' || c.startsWith('solana') || c.startsWith('sol-')) return 'solana';
  if (c === 'eth' || c === 'ethereum' || c === '1' || c.startsWith('ethereum') || c.startsWith('eth-')) return 'ethereum';
  if (c === 'base' || c === '8453' || c.startsWith('base')) return 'base';
  if (c === 'rh' || c === 'robinhood' || c === '46688' || c === '4663' || c.startsWith('robinhood') || c.startsWith('rh-')) return 'robinhood';
  if (c === 'arc' || c === '5042' || c.startsWith('arc')) return 'arc';
  if (c === 'clanker' || c.startsWith('clanker')) return 'clanker';
  if (c === 'arb' || c === 'arbitrum' || c === '42161' || c.startsWith('arbitrum') || c.startsWith('arb-')) return 'arbitrum';
  if (c === 'bsc' || c === 'binance' || c === '56' || c.startsWith('bsc') || c.startsWith('binance')) return 'bsc';
  return 'base';
}
