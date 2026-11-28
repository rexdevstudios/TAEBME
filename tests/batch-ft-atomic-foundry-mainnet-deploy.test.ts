import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { buildBaseMainnetDeploymentPlan } from '../packages/launchpad/mainnet-preflight';

const ROOT = process.cwd();
const VALID_SAFE_ADDR = '0x5aFe000000000000000000000000000000000203';
const VALID_ADMIN_ADDR = '0x1111111111111111111111111111111111111111';

describe('Phase FT: Atomic Foundry Base Mainnet Deployment Script & Dry-Run Suite', () => {
  test('[FT1] foundry.toml registers contracts/script and DeployBaseMainnet.s.sol enforces on-chain EOA/Mainnet guards', () => {
    const toml = fs.readFileSync(path.join(ROOT, 'foundry.toml'), 'utf-8');
    expect(toml).toContain('script = "contracts/script"');

    const scriptSrc = fs.readFileSync(path.join(ROOT, 'contracts/script/DeployBaseMainnet.s.sol'), 'utf-8');
    expect(scriptSrc).toContain('require(block.chainid == BASE_MAINNET_CHAIN_ID, "BASE_MAINNET_ONLY")');
    expect(scriptSrc).toContain('require(safeTreasury.code.length > 0, "EOA_TREASURY_REJECTED")');
    expect(scriptSrc).toContain('pass.transferOwnership(effectiveOwner)');
  });

  test('[FT2] DeployBaseMainnet.t.sol tests EOA rejection, chain guard, prohibited treasury, and atomic Safe ownership transfer', () => {
    const testSrc = fs.readFileSync(path.join(ROOT, 'contracts/test/DeployBaseMainnet.t.sol'), 'utf-8');
    expect(testSrc).toContain('test_RevertIfNotBaseMainnet');
    expect(testSrc).toContain('test_RevertIfTreasuryIsEoa');
    expect(testSrc).toContain('test_RevertIfTreasuryIsProhibited');
    expect(testSrc).toContain('test_AtomicDeployWithSafeMultisigSucceeds');
  });

  test('[FT3] buildBaseMainnetDeploymentPlan exposes 1-command hardware-wallet-ready atomicForgeScriptCommand', () => {
    const plan = buildBaseMainnetDeploymentPlan({
      treasuryMultisig: VALID_SAFE_ADDR,
      adminSigner: VALID_ADMIN_ADDR,
      tokenName: 'POOLNET Genesis',
      tokenSymbol: 'PNET',
    });
    expect(plan.atomicForgeScriptCommand).toContain(
      'forge script contracts/script/DeployBaseMainnet.s.sol:DeployBaseMainnet'
    );
    expect(plan.atomicForgeScriptCommand).toContain('--chain-id 8453');
    expect(plan.atomicForgeScriptCommand).toContain(`MAINNET_SAFE_TREASURY_ADDRESS=${VALID_SAFE_ADDR}`);
  });
});
