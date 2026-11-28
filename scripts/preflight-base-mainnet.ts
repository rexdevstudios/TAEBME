/**
 * scripts/preflight-base-mainnet.ts
 *
 * Read-Only Base Mainnet (8453) Pre-Deployment & Safe 2-of-3 Multisig Preflight CLI.
 * - Spends 0.0 ETH and requires ZERO private keys (AGENTS.md Rule 3).
 * - Checks Multi-RPC connectivity to Base Mainnet and verifies canonical Aerodrome Router/Factory bytecode.
 * - When MAINNET_SAFE_TREASURY_ADDRESS is set, validates on-chain Safe 2-of-3+ threshold & owners.
 */

import * as dotenv from 'dotenv';
dotenv.config();

import { resolveEvmRpcUrls } from '../packages/launchpad/evm-verifier';
import {
  BASE_MAINNET_CHAIN_ID,
  CANONICAL_AERODROME_FACTORY,
  CANONICAL_AERODROME_ROUTER,
  CANONICAL_BASE_WETH,
  buildBaseMainnetDeploymentPlan,
  verifySafeMultisigTarget,
} from '../packages/launchpad/mainnet-preflight';

async function main() {
  console.log('========================================================================');
  console.log('  POOLNET BASE MAINNET (8453) PRE-DEPLOYMENT & MULTISIG PREFLIGHT');
  console.log('  Mode: READ-ONLY (0 ETH spent · 0 private keys)');
  console.log('========================================================================');

  const rpcUrls = resolveEvmRpcUrls('base-mainnet');
  console.log(`\n[1] Multi-RPC Failover Pool (${rpcUrls.length} endpoints):`);
  rpcUrls.forEach((u, i) => console.log(`    ${i + 1}. ${u}`));

  console.log('\n[2] Verifying Canonical Base Mainnet Infrastructure Bytecode:');
  const [routerCheck, factoryCheck, wethCheck] = await Promise.all([
    verifySafeMultisigTarget({ address: CANONICAL_AERODROME_ROUTER, allowNonSafeContract: true }),
    verifySafeMultisigTarget({ address: CANONICAL_AERODROME_FACTORY, allowNonSafeContract: true }),
    verifySafeMultisigTarget({ address: CANONICAL_BASE_WETH, allowNonSafeContract: true }),
  ]);

  console.log(`    Aerodrome Router  (${CANONICAL_AERODROME_ROUTER}): ${routerCheck.isContract ? 'CONTRACT OK' : routerCheck.reason}`);
  console.log(`    Aerodrome Factory (${CANONICAL_AERODROME_FACTORY}): ${factoryCheck.isContract ? 'CONTRACT OK' : factoryCheck.reason}`);
  console.log(`    Canonical WETH9   (${CANONICAL_BASE_WETH}): ${wethCheck.isContract ? 'CONTRACT OK' : wethCheck.reason}`);

  if (!routerCheck.isContract || !factoryCheck.isContract || !wethCheck.isContract) {
    console.error('\n[FAIL] One or more canonical Base Mainnet infrastructure contracts could not be verified on-chain.');
    process.exit(1);
  }

  const treasuryEnv = process.env.MAINNET_SAFE_TREASURY_ADDRESS?.trim();
  const adminSignerEnv = process.env.ADMIN_WALLET_PUBLIC_ADDRESS?.trim() || CANONICAL_AERODROME_ROUTER;

  if (!treasuryEnv) {
    console.log('\n[3] Safe 2-of-3 Multisig Treasury Check:');
    console.log('    INFO: MAINNET_SAFE_TREASURY_ADDRESS not set in environment.');
    console.log('    Set MAINNET_SAFE_TREASURY_ADDRESS=0x<YourBaseSafeMultisig> and re-run to validate 2-of-3 threshold on-chain.');
    console.log('\n[PASS] Base Mainnet infrastructure & Multi-RPC preflight verified.');
    return;
  }

  console.log(`\n[3] Safe 2-of-3 Multisig Treasury Verification (${treasuryEnv}):`);
  const safeCheck = await verifySafeMultisigTarget({ address: treasuryEnv });
  console.log(`    Status:  ${safeCheck.status}`);
  console.log(`    Details: ${safeCheck.reason}`);

  if (!safeCheck.validForMainnetTvl) {
    console.error('\n[FAIL] Treasury target is NOT approved for Base Mainnet TVL.');
    process.exit(1);
  }

  const plan = buildBaseMainnetDeploymentPlan({
    treasuryMultisig: safeCheck.address,
    adminSigner: adminSignerEnv,
  });

  console.log(`\n[4] Atomic 1-Command Foundry Deployment (Hardware-Wallet / Keystore Ready):`);
  console.log(`    ${plan.atomicForgeScriptCommand}`);

  console.log(`\n[5] Deterministic 5-Step Base Mainnet Deployment Plan (Chain ID ${BASE_MAINNET_CHAIN_ID}):`);
  for (const step of plan.steps) {
    console.log(`    Step ${step.order}: ${step.name}`);
    console.log(`      Verify: ${step.verifyCommand}`);
  }
  console.log('\n[PASS] Base Mainnet Multisig & Deployment Preflight READY.');
}

main().catch((err) => {
  console.error('[FATAL]', err?.message || err);
  process.exit(1);
});
