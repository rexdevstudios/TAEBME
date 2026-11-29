/**
 * scripts/wire-launchpad-env.ts
 *
 * Non-Custodial Post-Deploy Auto-Wiring CLI (Phase GG).
 * Reads Foundry broadcast `run-latest.json` (or explicit --address + --block),
 * prints a clean saveable record of all deployment values, and with `--apply`:
 *  1. Wires LAUNCHPAD_CONTRACT_ADDRESS, NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS,
 *     and LAUNCHPAD_DEPLOY_BLOCK into the target Vercel project (`rtrader-testnet` or `rtrader-production`).
 *  2. Enables `"ENABLE_CHAIN_EVENTS_PULSE": "1"` in `workers/cloudflare-autopilot-cron/wrangler.jsonc`.
 *
 * Usage:
 *   bun run wire:launchpad --network=base-sepolia
 *   bun run wire:launchpad --network=base-mainnet --apply
 *   bun run wire:launchpad --network=base-sepolia --address=0x... --block=12345678 --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  parseFoundryBroadcastJson,
  resolveDefaultBroadcastPath,
  type ParsedFoundryDeployment,
  type SupportedDeployNetwork,
} from '../packages/launchpad/broadcast-parser';

function getArg(prefix: string): string | undefined {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

function main() {
  const rawNet = (getArg('--network=') || 'base-sepolia').toLowerCase();
  const network: SupportedDeployNetwork =
    rawNet === 'base-mainnet' || rawNet === 'mainnet' || rawNet === 'production'
      ? 'base-mainnet'
      : 'base-sepolia';
  const apply = process.argv.includes('--apply');
  const explicitAddr = getArg('--address=');
  const explicitBlock = getArg('--block=');
  const customBroadcast = getArg('--broadcast=');

  let parsed: ParsedFoundryDeployment;
  if (explicitAddr && explicitBlock) {
    const blockNum = parseInt(explicitBlock, 10);
    if (!/^0x[a-fA-F0-9]{40}$/.test(explicitAddr) || !Number.isInteger(blockNum) || blockNum <= 0) {
      console.error('[ERROR] Invalid --address (0x...) or --block (positive integer).');
      process.exit(1);
    }
    parsed = {
      network,
      chainId: network === 'base-mainnet' ? 8453 : 84532,
      launchpadCore: explicitAddr,
      deployBlock: blockNum,
      policyHook: null,
      launchpadToken: null,
      traderPass: null,
      envVars: {
        LAUNCHPAD_CONTRACT_ADDRESS: explicitAddr,
        NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS: explicitAddr,
        LAUNCHPAD_DEPLOY_BLOCK: String(blockNum),
        ENABLE_CHAIN_EVENTS_PULSE: '1',
      },
    };
  } else {
    const broadcastRel = customBroadcast || resolveDefaultBroadcastPath(network);
    const broadcastAbs = path.resolve(process.cwd(), broadcastRel);
    if (!fs.existsSync(broadcastAbs)) {
      console.error(`[INFO] Broadcast file not found yet: ${broadcastRel}`);
      console.error('       Run Foundry deploy first, e.g.:');
      if (network === 'base-sepolia') {
        console.error(
          '       forge script contracts/script/DeployBaseSepolia.s.sol:DeployBaseSepolia --rpc-url https://sepolia.base.org --broadcast --account deployer'
        );
      } else {
        console.error(
          '       MAINNET_SAFE_TREASURY_ADDRESS=0x<Safe2of3> ADMIN_WALLET_PUBLIC_ADDRESS=0x0c9f4a82b5ae258e8e65ca40ac4f1abc455c34b6 forge script contracts/script/DeployBaseMainnet.s.sol:DeployBaseMainnet --rpc-url https://mainnet.base.org --broadcast --verify --account deployer'
        );
      }
      process.exit(1);
    }
    const rawJson = JSON.parse(fs.readFileSync(broadcastAbs, 'utf-8'));
    parsed = parseFoundryBroadcastJson(rawJson, network);
  }

  const vercelProject = network === 'base-mainnet' ? 'rtrader-production' : 'rtrader-testnet';

  console.log('========================================================================');
  console.log(`  POOLNET POST-DEPLOY LAUNCHPAD RECORD (${parsed.network.toUpperCase()} · Chain ${parsed.chainId})`);
  console.log('========================================================================');
  console.log(`  launchpadCore                        : ${parsed.launchpadCore}`);
  console.log(`  deployBlock                          : ${parsed.deployBlock}`);
  if (parsed.policyHook) console.log(`  policyHook                           : ${parsed.policyHook}`);
  if (parsed.launchpadToken) console.log(`  launchpadToken                       : ${parsed.launchpadToken}`);
  if (parsed.traderPass) console.log(`  traderPass                           : ${parsed.traderPass}`);
  console.log('------------------------------------------------------------------------');
  console.log('  ENV VALUES (SAVE FOR YOUR RECORDS):');
  console.log(`  LAUNCHPAD_CONTRACT_ADDRESS=${parsed.envVars.LAUNCHPAD_CONTRACT_ADDRESS}`);
  console.log(`  NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS=${parsed.envVars.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS}`);
  console.log(`  LAUNCHPAD_DEPLOY_BLOCK=${parsed.envVars.LAUNCHPAD_DEPLOY_BLOCK}`);
  console.log(`  ENABLE_CHAIN_EVENTS_PULSE=${parsed.envVars.ENABLE_CHAIN_EVENTS_PULSE}`);
  console.log(`  Target Vercel Project                : ${vercelProject}`);
  console.log('========================================================================');

  if (!apply) {
    console.log('\n[DRY-RUN] Re-run with `--apply` to push these env vars to Vercel & enable Cloudflare pulse.');
    process.exit(0);
  }

  // 1. Enable ENABLE_CHAIN_EVENTS_PULSE in workers/cloudflare-autopilot-cron/wrangler.jsonc
  const wranglerPath = path.resolve(process.cwd(), 'workers/cloudflare-autopilot-cron/wrangler.jsonc');
  const wranglerCfg = JSON.parse(fs.readFileSync(wranglerPath, 'utf-8'));
  wranglerCfg.vars = {
    ...(wranglerCfg.vars || {}),
    ENABLE_CHAIN_EVENTS_PULSE: '1',
  };
  fs.writeFileSync(wranglerPath, `${JSON.stringify(wranglerCfg, null, 2)}\n`, 'utf-8');
  console.log('[OK] Updated workers/cloudflare-autopilot-cron/wrangler.jsonc -> ENABLE_CHAIN_EVENTS_PULSE="1"');

  // 2. Link & push env vars to Vercel
  const linkProc = Bun.spawnSync(['npx', 'vercel', 'link', '--yes', '--project', vercelProject], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if ((linkProc.exitCode ?? 1) !== 0) {
    console.error(`[ERROR] Failed to link Vercel project ${vercelProject}`);
    process.exit(1);
  }

  for (const [key, val] of [
    ['LAUNCHPAD_CONTRACT_ADDRESS', parsed.envVars.LAUNCHPAD_CONTRACT_ADDRESS],
    ['NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS', parsed.envVars.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS],
    ['LAUNCHPAD_DEPLOY_BLOCK', parsed.envVars.LAUNCHPAD_DEPLOY_BLOCK],
  ] as const) {
    Bun.spawnSync(['npx', 'vercel', 'env', 'rm', key, 'production', '--yes'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const addProc = Bun.spawnSync(['npx', 'vercel', 'env', 'add', key, 'production'], {
      stdin: Buffer.from(`${val}\n`),
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if ((addProc.exitCode ?? 1) !== 0) {
      console.error(`[ERROR] Failed to set Vercel env ${key}`);
      process.exit(1);
    }
    console.log(`[OK] Set Vercel (${vercelProject}) ${key}=${val}`);
  }

  // Always re-link workspace back to rtrader-testnet safety invariant
  if (vercelProject !== 'rtrader-testnet') {
    Bun.spawnSync(['npx', 'vercel', 'link', '--yes', '--project', 'rtrader-testnet'], {
      stdout: 'ignore',
      stderr: 'ignore',
    });
  }

  console.log('\n[DONE] All Vercel & Cloudflare Worker env vars wired cleanly!');
}

main();
