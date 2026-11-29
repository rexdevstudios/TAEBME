import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

describe('Phase GH — Interactive On-Chain Launchpad & Safe 2-of-3 Operator Wizard', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GH-1: setup-launchpad-onchain.ps1 wires canonical Safe v1.4.1, Foundry deploy & wire:launchpad --apply with zero hardcoded keys', () => {
    const ps1 = fs.readFileSync(path.join(root, 'scripts/setup-launchpad-onchain.ps1'), 'utf-8');
    expect(ps1).toContain('0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67'); // SafeProxyFactory
    expect(ps1).toContain('0x41675C099F32341bf84BFc5382aF534df5C7461a'); // SafeL2 Singleton
    expect(ps1).toContain('0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99'); // FallbackHandler
    expect(ps1).toContain('DeployBaseSepolia.s.sol:DeployBaseSepolia');
    expect(ps1).toContain('DeployBaseMainnet.s.sol:DeployBaseMainnet');
    expect(ps1).toContain('bun run wire:launchpad --network=$network --apply');
    expect(ps1).toContain('bun run preflight:mainnet');
    expect(ps1).not.toContain('--private-key');
  });

  test('GH-2: package.json exposes ops:deploy:launchpad script', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));
    expect(pkg.scripts['ops:deploy:launchpad']).toContain('scripts/setup-launchpad-onchain.ps1');
  });
});
