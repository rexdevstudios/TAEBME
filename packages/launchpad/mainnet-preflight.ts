/**
 * packages/launchpad/mainnet-preflight.ts
 *
 * Base Mainnet (8453) Pre-Deployment Preflight & Safe 2-of-3 Multisig Verification Gate.
 * - 100% read-only & non-custodial (zero private keys, 0 ETH spent).
 * - Reuses Multi-RPC failover (`resolveEvmRpcUrls`) from `evm-verifier.ts`.
 * - Enforces canonical Aerodrome Router/Factory & WETH9 on Base Mainnet (8453).
 * - Strictly blocks `PROHIBITED_TREASURY`, zero addresses, and EOA treasury/owner targets.
 */

import {
  createPublicClient,
  fallback,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
} from 'viem';
import { base } from 'viem/chains';
import { resolveEvmRpcUrls } from './evm-verifier';

export const BASE_MAINNET_CHAIN_ID = 8453;
export const CANONICAL_AERODROME_ROUTER = '0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43' as const;
export const CANONICAL_AERODROME_FACTORY = '0x420DD381b31aEf6683db6B902084cB0FFECe40Da' as const;
export const CANONICAL_BASE_WETH = '0x4200000000000000000000000000000000000006' as const;
export const PROHIBITED_TREASURY = '0x408Fca5F7ABf0A1C014Bf12095FbD3c0e4131621' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

const SAFE_READ_ABI = parseAbi([
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
]);

export type MultisigVerificationStatus =
  | 'SAFE_MULTISIG_VERIFIED'
  | 'REJECTED_SAFE_THRESHOLD_TOO_LOW'
  | 'CONTRACT_NON_SAFE'
  | 'REJECTED_EOA'
  | 'REJECTED_PROHIBITED'
  | 'REJECTED_INVALID'
  | 'RPC_ERROR';

export interface SafeMultisigCheckResult {
  address: string;
  validForMainnetTvl: boolean;
  status: MultisigVerificationStatus;
  isContract: boolean;
  safeThreshold?: number;
  safeOwnerCount?: number;
  reason: string;
}

export interface SafeMultisigCheckOptions {
  address: string;
  minThreshold?: number;
  minOwners?: number;
  allowNonSafeContract?: boolean;
  rpcUrls?: string[];
  customGetCode?: (address: Address) => Promise<string | undefined>;
  customReadSafe?: (address: Address) => Promise<{ threshold: bigint; owners: readonly string[] } | null>;
}

/**
 * Verifies on-chain that a Base Mainnet treasury or owner address is a deployed smart contract
 * (never an EOA, never zero, never PROHIBITED_TREASURY) and checks Gnosis Safe 2-of-3+ threshold/owners.
 */
export async function verifySafeMultisigTarget(
  options: SafeMultisigCheckOptions
): Promise<SafeMultisigCheckResult> {
  const minThreshold = options.minThreshold ?? 2;
  const minOwners = options.minOwners ?? 3;
  const allowNonSafeContract = options.allowNonSafeContract ?? false;
  const raw = String(options.address || '').trim();

  if (!raw || !isAddress(raw)) {
    return {
      address: raw,
      validForMainnetTvl: false,
      status: 'REJECTED_INVALID',
      isContract: false,
      reason: `INVALID_EVM_ADDRESS: "${raw}" is not a valid EVM address.`,
    };
  }

  const normalized = getAddress(raw);
  if (normalized === ZERO_ADDRESS) {
    return {
      address: normalized,
      validForMainnetTvl: false,
      status: 'REJECTED_INVALID',
      isContract: false,
      reason: 'ZERO_ADDRESS_PROHIBITED: Zero address cannot be used as Mainnet treasury or owner.',
    };
  }

  if (normalized.toLowerCase() === PROHIBITED_TREASURY.toLowerCase()) {
    return {
      address: normalized,
      validForMainnetTvl: false,
      status: 'REJECTED_PROHIBITED',
      isContract: false,
      reason: `PROHIBITED_TREASURY_ADDRESS: ${PROHIBITED_TREASURY} is permanently blocked.`,
    };
  }

  const rpcUrls = options.rpcUrls?.length ? options.rpcUrls : resolveEvmRpcUrls('base-mainnet');
  const client =
    options.customGetCode && options.customReadSafe
      ? null
      : createPublicClient({
          chain: base,
          transport: fallback(
            rpcUrls.map((url) => http(url, { timeout: 6_000 })),
            { rank: false }
          ),
        });

  let bytecode: string | undefined;
  try {
    bytecode = options.customGetCode
      ? await options.customGetCode(normalized)
      : await client!.getCode({ address: normalized });
  } catch (err: unknown) {
    return {
      address: normalized,
      validForMainnetTvl: false,
      status: 'RPC_ERROR',
      isContract: false,
      reason: `RPC_GET_CODE_FAILED: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const hasCode = Boolean(bytecode && bytecode !== '0x' && bytecode !== '0x0');
  if (!hasCode) {
    return {
      address: normalized,
      validForMainnetTvl: false,
      status: 'REJECTED_EOA',
      isContract: false,
      reason:
        'EOA_REJECTED_FOR_MAINNET_TVL: Target has no on-chain bytecode (EOA). Deploy and pass a Safe 2-of-3 Multisig contract address.',
    };
  }

  let safeInfo: { threshold: bigint; owners: readonly string[] } | null = null;
  try {
    if (options.customReadSafe) {
      safeInfo = await options.customReadSafe(normalized);
    } else if (client) {
      const [threshold, owners] = await Promise.all([
        (client.readContract as any)({
          address: normalized,
          abi: SAFE_READ_ABI,
          functionName: 'getThreshold',
        }) as Promise<bigint>,
        (client.readContract as any)({
          address: normalized,
          abi: SAFE_READ_ABI,
          functionName: 'getOwners',
        }) as Promise<readonly string[]>,
      ]);
      safeInfo = { threshold, owners };
    }
  } catch {
    safeInfo = null;
  }

  if (safeInfo) {
    const threshold = Number(safeInfo.threshold);
    const ownerCount = safeInfo.owners.length;
    if (threshold >= minThreshold && ownerCount >= minOwners) {
      return {
        address: normalized,
        validForMainnetTvl: true,
        status: 'SAFE_MULTISIG_VERIFIED',
        isContract: true,
        safeThreshold: threshold,
        safeOwnerCount: ownerCount,
        reason: `Verified Gnosis Safe ${threshold}-of-${ownerCount} multisig contract on Base Mainnet.`,
      };
    }

    return {
      address: normalized,
      validForMainnetTvl: false,
      status: 'REJECTED_SAFE_THRESHOLD_TOO_LOW',
      isContract: true,
      safeThreshold: threshold,
      safeOwnerCount: ownerCount,
      reason: `SAFE_THRESHOLD_TOO_LOW: Detected Safe ${threshold}-of-${ownerCount}, but Base Mainnet TVL requires at least ${minThreshold}-of-${minOwners}.`,
    };
  }

  return {
    address: normalized,
    validForMainnetTvl: allowNonSafeContract,
    status: 'CONTRACT_NON_SAFE',
    isContract: true,
    reason: allowNonSafeContract
      ? 'Deployed smart contract verified (non-Safe interface allowed by explicit flag).'
      : 'NON_SAFE_CONTRACT: Contract deployed, but getThreshold()/getOwners() failed. Use a Gnosis Safe 2-of-3+ multisig or pass allowNonSafeContract=true for audited timelocks.',
  };
}

export interface MainnetDeploymentStep {
  order: number;
  name: string;
  contract: string;
  constructorArgs: string[];
  verifyCommand: string;
}

export interface BaseMainnetDeploymentPlan {
  chainId: number;
  network: 'base-mainnet';
  treasuryMultisig: string;
  traderPassOwnerMultisig: string;
  adminSigner: string;
  dexRouter: string;
  dexFactory: string;
  weth: string;
  atomicForgeScriptCommand: string;
  steps: MainnetDeploymentStep[];
  postDeployChecklist: string[];
}

export function buildBaseMainnetDeploymentPlan(params: {
  treasuryMultisig: string;
  traderPassOwnerMultisig?: string;
  adminSigner: string;
  tokenName?: string;
  tokenSymbol?: string;
  dexRouter?: string;
  dexFactory?: string;
}): BaseMainnetDeploymentPlan {
  const router = getAddress(params.dexRouter || CANONICAL_AERODROME_ROUTER);
  const factory = getAddress(params.dexFactory || CANONICAL_AERODROME_FACTORY);

  if (router.toLowerCase() !== CANONICAL_AERODROME_ROUTER.toLowerCase()) {
    throw new Error(
      `INVALID_MAINNET_ROUTER: Base Mainnet BondingCurveLaunchpadCore enforces canonical Aerodrome Router ${CANONICAL_AERODROME_ROUTER}.`
    );
  }
  if (factory.toLowerCase() !== CANONICAL_AERODROME_FACTORY.toLowerCase()) {
    throw new Error(
      `INVALID_MAINNET_FACTORY: Base Mainnet BondingCurveLaunchpadCore enforces canonical Aerodrome Factory ${CANONICAL_AERODROME_FACTORY}.`
    );
  }

  if (!isAddress(params.treasuryMultisig)) {
    throw new Error('INVALID_TREASURY_MULTISIG: Provide a valid EVM address.');
  }
  const treasury = getAddress(params.treasuryMultisig);
  if (treasury === ZERO_ADDRESS || treasury.toLowerCase() === PROHIBITED_TREASURY.toLowerCase()) {
    throw new Error('PROHIBITED_TREASURY_ADDRESS: Zero or compromised treasury address rejected.');
  }

  const ownerTargetRaw = params.traderPassOwnerMultisig || treasury;
  if (!isAddress(ownerTargetRaw) || getAddress(ownerTargetRaw) === ZERO_ADDRESS) {
    throw new Error('INVALID_OWNER_MULTISIG: Provide a valid non-zero Safe multisig owner address.');
  }
  const traderPassOwner = getAddress(ownerTargetRaw);

  if (!isAddress(params.adminSigner) || getAddress(params.adminSigner) === ZERO_ADDRESS) {
    throw new Error('INVALID_ADMIN_SIGNER: Provide a valid non-zero GameFi adminSigner address.');
  }
  const adminSigner = getAddress(params.adminSigner);

  const tokenName = (params.tokenName || 'POOLNET Genesis').trim();
  const tokenSymbol = (params.tokenSymbol || 'PNET').trim();

  const steps: MainnetDeploymentStep[] = [
    {
      order: 1,
      name: 'Deploy PolicyHook (DEC-05/DEC-06)',
      contract: 'contracts/launchpad/PolicyHook.sol:PolicyHook',
      constructorArgs: [],
      verifyCommand:
        'forge verify-contract --chain base <POLICY_HOOK_ADDR> contracts/launchpad/PolicyHook.sol:PolicyHook --watch',
    },
    {
      order: 2,
      name: 'Deploy BondingCurveLaunchpadCore (Ownerless, Safe Treasury)',
      contract: 'contracts/launchpad/BondingCurveLaunchpadCore.sol:BondingCurveLaunchpadCore',
      constructorArgs: ['<POLICY_HOOK_ADDR>', treasury, router, factory],
      verifyCommand:
        'forge verify-contract --chain base <CORE_ADDR> contracts/launchpad/BondingCurveLaunchpadCore.sol:BondingCurveLaunchpadCore --constructor-args $(cast abi-encode "constructor(address,address,address,address)" <POLICY_HOOK_ADDR> ' +
        treasury +
        ' ' +
        router +
        ' ' +
        factory +
        ') --watch',
    },
    {
      order: 3,
      name: 'Deploy BondingCurveToken (1B Cap, ADV-01 Transfer Lock)',
      contract: 'contracts/launchpad/BondingCurveToken.sol:BondingCurveToken',
      constructorArgs: [tokenName, tokenSymbol, '<CORE_ADDR>'],
      verifyCommand:
        `forge verify-contract --chain base <TOKEN_ADDR> contracts/launchpad/BondingCurveToken.sol:BondingCurveToken --constructor-args $(cast abi-encode "constructor(string,string,address)" "${tokenName}" "${tokenSymbol}" <CORE_ADDR>) --watch`,
    },
    {
      order: 4,
      name: 'Bind Bidirectional Token <-> Launchpad (Core.setToken)',
      contract: 'BondingCurveLaunchpadCore.setToken(address)',
      constructorArgs: ['<TOKEN_ADDR>'],
      verifyCommand: 'cast call --rpc-url https://mainnet.base.org <CORE_ADDR> "token()(address)"',
    },
    {
      order: 5,
      name: 'Deploy RTraderTraderPass & Transfer Ownership to Safe 2-of-3 Multisig',
      contract: 'contracts/gamefi/RTraderTraderPass.sol:RTraderTraderPass',
      constructorArgs: [adminSigner],
      verifyCommand:
        `cast send --rpc-url https://mainnet.base.org <PASS_ADDR> "transferOwnership(address)" ${traderPassOwner} && forge verify-contract --chain base <PASS_ADDR> contracts/gamefi/RTraderTraderPass.sol:RTraderTraderPass --constructor-args $(cast abi-encode "constructor(address)" ${adminSigner}) --watch`,
    },
  ];

  const postDeployChecklist = [
    'Confirm BaseScan source verification passes for all 4 deployed contracts.',
    'Confirm RTraderTraderPass.owner() == Safe 2-of-3 Multisig and BondingCurveLaunchpadCore.treasury() == Safe 2-of-3 Multisig.',
    'Set LAUNCHPAD_CONTRACT_ADDRESS in Vercel Production env and networks.launchpad_contract_address in Neon Production.',
    'Enable "ENABLE_CHAIN_EVENTS_PULSE": "1" in workers/cloudflare-autopilot-cron/wrangler.jsonc and run `bun run cf:deploy:cron`.',
    'Run `bun run verify:live:all` and verify `/api/cron/chain-events-sync` mirrors live Base Mainnet events into `chain_events`.',
  ];

  const atomicForgeScriptCommand =
    `MAINNET_SAFE_TREASURY_ADDRESS=${treasury} MAINNET_SAFE_OWNER_ADDRESS=${traderPassOwner} ADMIN_WALLET_PUBLIC_ADDRESS=${adminSigner} MAINNET_TOKEN_NAME="${tokenName}" MAINNET_TOKEN_SYMBOL="${tokenSymbol}" ` +
    'forge script contracts/script/DeployBaseMainnet.s.sol:DeployBaseMainnet --rpc-url https://mainnet.base.org --chain-id 8453 --account <keystore-or-use---ledger> --broadcast --verify';

  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    network: 'base-mainnet',
    treasuryMultisig: treasury,
    traderPassOwnerMultisig: traderPassOwner,
    adminSigner,
    dexRouter: router,
    dexFactory: factory,
    weth: CANONICAL_BASE_WETH,
    atomicForgeScriptCommand,
    steps,
    postDeployChecklist,
  };
}
