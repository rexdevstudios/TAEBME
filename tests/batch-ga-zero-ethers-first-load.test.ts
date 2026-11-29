import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import {
  getContractConfiguration,
  resolveDexSellAmountAtomic,
  formatDexQuoteOutputSummary,
} from '../packages/launchpad/web3-provider';
import { normalizeChainName } from '../packages/shared/chain-normalizer';
import { normalizeChainName as legacyNormalizeChainName } from '../packages/shared/token-identifier';

describe('Phase GA — Zero-Ethers First Load JS Bundle Decoupling', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GA-1a: web3-provider.ts and chain-normalizer.ts have zero top-level runtime ethers imports', () => {
    const web3Src = fs.readFileSync(path.join(root, 'packages/launchpad/web3-provider.ts'), 'utf-8');
    expect(web3Src).not.toMatch(/^import\s+\{[^}]*ethers[^}]*\}\s+from\s+['"]ethers['"]/m);
    expect(web3Src).toContain("import type { ethers } from 'ethers'");
    expect(web3Src).toContain("await import('ethers')");

    const chainNormSrc = fs.readFileSync(path.join(root, 'packages/shared/chain-normalizer.ts'), 'utf-8');
    expect(chainNormSrc).not.toContain('ethers');

    const launchpadSrc = fs.readFileSync(path.join(root, 'app/launchpad/page.tsx'), 'utf-8');
    expect(launchpadSrc).toContain("@packages/shared/chain-normalizer");
    expect(launchpadSrc).not.toContain("@packages/shared/token-identifier");

    const tokenActionsSrc = fs.readFileSync(
      path.join(root, 'app/token/[chain]/[address]/TokenActionsClient.tsx'),
      'utf-8'
    );
    expect(tokenActionsSrc).not.toContain("import { ethers } from 'ethers'");
    expect(tokenActionsSrc).toContain("await import('ethers')");
  });

  test('GA-1b: Pure BigInt DEX atomic amount & quote formatting match exact decimal scaling', () => {
    // 1.5 USDC (6 decimals) on Base
    const sellUsdc = resolveDexSellAmountAtomic({
      side: 'SELL',
      quantity: 1.5,
      chainId: 8453,
      tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    });
    expect(sellUsdc.sellTokenDecimals).toBe(6);
    expect(sellUsdc.sellAmountAtomic).toBe('1500000');

    // 0.05 ETH (18 decimals) BUY
    const buyEth = resolveDexSellAmountAtomic({
      side: 'BUY',
      quantity: 0.05,
      chainId: 8453,
      tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    });
    expect(buyEth.sellTokenDecimals).toBe(18);
    expect(buyEth.sellAmountAtomic).toBe('50000000000000000');

    // Format 125500000 (6 decimals) -> 125.50 USDC
    const summary = formatDexQuoteOutputSummary({
      side: 'BUY',
      chainId: 8453,
      tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      buyAmountAtomic: '125500000',
      minBuyAmountAtomic: '124000000',
    });
    expect(summary.buyTokenSymbol).toBe('USDC');
    expect(summary.estimatedOutFormatted).toBe('125.50');
    expect(summary.minOutFormatted).toBe('124.00');
  });

  test('GA-1c: getContractConfiguration & normalizeChainName maintain 100% parity without ethers', () => {
    expect(getContractConfiguration('0x000000000000000000000000000000000000dEaD').isConfigured).toBe(true);
    expect(getContractConfiguration('0x1111111111111111111111111111111111111111').status).toBe('BLOCKED_DUMMY_ADDRESS');
    expect(getContractConfiguration('not-an-address').status).toBe('BLOCKED_INVALID_ADDRESS');

    for (const alias of ['base', 'base-mainnet', 'sol', 'eth', 'robinhood', 'arb', 'bsc', 'arc']) {
      expect(normalizeChainName(alias)).toBe(legacyNormalizeChainName(alias));
    }
  });
});
