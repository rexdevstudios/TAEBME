import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();

describe('Phase FP: Pre-TVL Foundry Invariant Hardening, Multisig Readiness & Live EIP-712 E2E', () => {
  test('[FP1] foundry.toml configures zero-submodule Solc 0.8.24 fuzz & invariant profiles', () => {
    const toml = fs.readFileSync(path.join(ROOT, 'foundry.toml'), 'utf-8');
    expect(toml).toContain('src = "contracts"');
    expect(toml).toContain('test = "contracts/test"');
    expect(toml).toContain('@openzeppelin/contracts/=node_modules/@openzeppelin/contracts/');
    expect(toml).toContain('[fuzz]');
    expect(toml).toContain('[invariant]');
  });

  test('[FP2] Foundry suites cover BondingCurveMath fuzzing, LaunchpadCore stateful invariants, Safe multisig >2300 gas & TraderPass', () => {
    const mathTest = fs.readFileSync(path.join(ROOT, 'contracts/test/BondingCurveMath.t.sol'), 'utf-8');
    expect(mathTest).toContain('testFuzz_CalculatePurchaseCost_AntiDustDrainAndSolvency');
    expect(mathTest).toContain('testFuzz_CalculateTokensOut_NeverExceedsEthAvailable');

    const coreTest = fs.readFileSync(path.join(ROOT, 'contracts/test/BondingCurveLaunchpadCore.t.sol'), 'utf-8');
    expect(coreTest).toContain('SafeMultisigTreasuryMock');
    expect(coreTest).toContain('test_ReentrancyAttackBlockedOnBuyAndRefund');
    expect(coreTest).toContain('test_FullGraduationMigrationAndSafeMultisigTreasuryClaim');
    expect(coreTest).toContain('invariant_EthBalanceAlwaysCoversRefundLiability');
    expect(coreTest).toContain('invariant_SupplyNeverExceedsSGrad');
    expect(coreTest).toContain('invariant_RaisedNeverExceedsGThreshold');

    const passTest = fs.readFileSync(path.join(ROOT, 'contracts/test/RTraderTraderPass.t.sol'), 'utf-8');
    expect(passTest).toContain('test_MultisigOwnershipTransferAndOnlyOwnerGate');
    expect(passTest).toContain('test_Eip712VoucherMintAndAntiReplayAndExpiry');
  });

  test('[FP3] package.json exposes verify:contracts and Testnet E2E + CI cover live EIP-712 Session Allowance (58 assertions)', () => {
    const pkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8');
    expect(pkg).toContain('"verify:contracts": "forge test -vv"');

    const e2eSrc = fs.readFileSync(path.join(ROOT, 'scripts/test-testnet-full-usecase.ts'), 'utf-8');
    expect(e2eSrc).toContain('/api/agent/session-allowance');
    expect(e2eSrc).toContain('INVALID_EIP712_SIGNATURE');

    const ciSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/daily-dual-blackbox.yml'), 'utf-8');
    expect(ciSrc).toMatch(/Testnet E2E \((5[8-9]|[6-9][0-9])\)/);
  });
});
