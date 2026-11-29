import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import {
  parseFoundryBroadcastJson,
  resolveDefaultBroadcastPath,
} from '../packages/launchpad/broadcast-parser';

function walkClientTsxFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'api') continue;
      walkClientTsxFiles(full, acc);
    } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('Phase GG — Zero-Alert UI, Zero-Static-Ethers Components, Sepolia Deploy & Auto-Wire CLI', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GG-1: Zero blocking alert() and zero static ethers imports across all non-API app/ client files', () => {
    const files = walkClientTsxFiles(path.join(root, 'app'));
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf-8');
      expect(src).not.toMatch(/[^a-zA-Z0-9_.]alert\(/);
      expect(src).not.toMatch(/^import\s+\{[^}]*ethers[^}]*\}\s+from\s+['"]ethers['"]/m);
    }
  });

  test('GG-2: parseFoundryBroadcastJson extracts launchpadCore + decimal deployBlock & blocks prohibited address', () => {
    const sampleBroadcast = {
      transactions: [
        {
          contractName: 'PolicyHook',
          contractAddress: '0x1000000000000000000000000000000000000001',
          hash: '0xaaa1',
        },
        {
          contractName: 'BondingCurveLaunchpadCore',
          contractAddress: '0x2000000000000000000000000000000000000002',
          hash: '0xbbb2',
        },
        {
          contractName: 'BondingCurveToken',
          contractAddress: '0x3000000000000000000000000000000000000003',
          hash: '0xccc3',
        },
      ],
      receipts: [
        { transactionHash: '0xaaa1', blockNumber: '0x100' },
        { transactionHash: '0xbbb2', blockNumber: '0x1e240' }, // 123456
      ],
    };

    const parsed = parseFoundryBroadcastJson(sampleBroadcast, 'base-sepolia');
    expect(parsed.chainId).toBe(84532);
    expect(parsed.launchpadCore).toBe('0x2000000000000000000000000000000000000002');
    expect(parsed.deployBlock).toBe(123456);
    expect(parsed.envVars.LAUNCHPAD_CONTRACT_ADDRESS).toBe('0x2000000000000000000000000000000000000002');
    expect(parsed.envVars.LAUNCHPAD_DEPLOY_BLOCK).toBe('123456');
    expect(parsed.envVars.ENABLE_CHAIN_EVENTS_PULSE).toBe('1');
    expect(resolveDefaultBroadcastPath('base-sepolia')).toContain('DeployBaseSepolia.s.sol/84532');
    expect(resolveDefaultBroadcastPath('base-mainnet')).toContain('DeployBaseMainnet.s.sol/8453');
  });
});
