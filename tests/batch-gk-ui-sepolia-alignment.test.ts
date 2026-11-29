import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(import.meta.dir, '..');

describe('Phase GK — UI Launchpad & Navbar Base Sepolia Chain Alignment', () => {
  test('GK-1: HeaderNav.tsx delegates default host chain to resolveDefaultBaseLaunchpadChain', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/components/HeaderNav.tsx'), 'utf-8');
    expect(src).toContain('resolveDefaultBaseLaunchpadChain');
    expect(src).not.toContain("mountedHost === 'testnet.pndigi.site' ? '0x14a34' : '0x2105'");
  });

  test('GK-2: app/launchpad/page.tsx uses resolveDefaultBaseLaunchpadChain instead of hardcoded 0x2105', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/launchpad/page.tsx'), 'utf-8');
    expect(src).toContain('resolveDefaultBaseLaunchpadChain');
    expect(src).not.toContain("const targetChainHex = isRobinhood ? '0x1237' : '0x2105';");
    expect(src).not.toContain("base: '0x2105',");
    expect(src).toContain('BASE-SEPOLIA');
  });
});
