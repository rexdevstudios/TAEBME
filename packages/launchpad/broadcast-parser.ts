/**
 * packages/launchpad/broadcast-parser.ts
 *
 * Pure, Zero-Dependency Foundry Broadcast Artifact Parser & Env Wiring Planner (Phase GG).
 * Reads `contracts/broadcast/<Script>.s.sol/<chainId>/run-latest.json` and extracts:
 *  - launchpadCore (`BondingCurveLaunchpadCore`) address
 *  - deployBlock (decimal integer from receipt blockNumber)
 *  - policyHook, launchpadToken, traderPass addresses
 *  - Ready-to-save env key/value pairs for Vercel & Cloudflare Worker (`ENABLE_CHAIN_EVENTS_PULSE="1"`).
 */

export const PROHIBITED_TREASURY_LOWER = '0x408fca5f7abf0a1c014bf12095fbd3c0e4131621';

export type SupportedDeployNetwork = 'base-sepolia' | 'base-mainnet';

export interface ParsedFoundryDeployment {
  network: SupportedDeployNetwork;
  chainId: number;
  launchpadCore: string;
  deployBlock: number;
  policyHook: string | null;
  launchpadToken: string | null;
  traderPass: string | null;
  envVars: {
    LAUNCHPAD_CONTRACT_ADDRESS: string;
    NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS: string;
    LAUNCHPAD_DEPLOY_BLOCK: string;
    ENABLE_CHAIN_EVENTS_PULSE: '1';
  };
}

function isValidEvmAddr(val: unknown): val is string {
  return typeof val === 'string' && /^0x[a-fA-F0-9]{40}$/.test(val.trim());
}

function parseBlockNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const clean = raw.trim();
    const parsed = clean.startsWith('0x') ? parseInt(clean, 16) : parseInt(clean, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function resolveDefaultBroadcastPath(network: SupportedDeployNetwork): string {
  return network === 'base-mainnet'
    ? 'broadcast/DeployBaseMainnet.s.sol/8453/run-latest.json'
    : 'broadcast/DeployBaseSepolia.s.sol/84532/run-latest.json';
}

/**
 * Parses a Foundry `run-latest.json` broadcast object into verified deployment env vars.
 * Throws a clear error if `BondingCurveLaunchpadCore` or its receipt blockNumber is missing.
 */
export function parseFoundryBroadcastJson(
  rawJson: any,
  network: SupportedDeployNetwork
): ParsedFoundryDeployment {
  const expectedChainId = network === 'base-mainnet' ? 8453 : 84532;
  const txs: any[] = Array.isArray(rawJson?.transactions) ? rawJson.transactions : [];
  const receipts: any[] = Array.isArray(rawJson?.receipts) ? rawJson.receipts : [];

  const findContract = (name: string): { address: string | null; hash: string | null } => {
    const tx = txs.find(
      (t) =>
        String(t?.contractName || '').trim() === name &&
        isValidEvmAddr(t?.contractAddress)
    );
    return {
      address: tx ? String(tx.contractAddress).trim() : null,
      hash: tx && typeof tx.hash === 'string' ? tx.hash.trim().toLowerCase() : null,
    };
  };

  const core = findContract('BondingCurveLaunchpadCore');
  if (!core.address) {
    throw new Error('MISSING_LAUNCHPAD_CORE: BondingCurveLaunchpadCore deployment not found in broadcast JSON.');
  }
  if (core.address.toLowerCase() === PROHIBITED_TREASURY_LOWER) {
    throw new Error('PROHIBITED_ADDRESS: Launchpad core matches prohibited address.');
  }

  let deployBlock: number | null = null;
  if (core.hash) {
    const matchedReceipt = receipts.find(
      (r) => String(r?.transactionHash || '').trim().toLowerCase() === core.hash
    );
    deployBlock = parseBlockNumber(matchedReceipt?.blockNumber);
  }
  if (deployBlock === null) {
    for (const r of receipts) {
      const b = parseBlockNumber(r?.blockNumber);
      if (b !== null) {
        deployBlock = b;
        break;
      }
    }
  }
  if (deployBlock === null) {
    throw new Error('MISSING_DEPLOY_BLOCK: Could not resolve positive integer blockNumber from broadcast receipts.');
  }

  const policyHook = findContract('PolicyHook').address;
  const launchpadToken = findContract('BondingCurveToken').address;
  const traderPass = findContract('RTraderTraderPass').address;

  return {
    network,
    chainId: expectedChainId,
    launchpadCore: core.address,
    deployBlock,
    policyHook,
    launchpadToken,
    traderPass,
    envVars: {
      LAUNCHPAD_CONTRACT_ADDRESS: core.address,
      NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS: core.address,
      LAUNCHPAD_DEPLOY_BLOCK: String(deployBlock),
      ENABLE_CHAIN_EVENTS_PULSE: '1',
    },
  };
}

/**
 * Resolves the trusted Launchpad contract address for a specific networkId from environment variables.
 * - Prevents cross-chain misrouting: when running in Base Sepolia mode (`APP_ENV=testnet` or
 *   `NEXT_PUBLIC_DEFAULT_CHAIN_ID=84532`), `LAUNCHPAD_CONTRACT_ADDRESS` binds to `base-sepolia`
 *   and is NOT returned for `base-mainnet`.
 */
export function resolveTrustedLaunchpadContractForNetwork(
  networkId: string,
  env: Record<string, string | undefined> = process.env
): string | null {
  const isSepoliaMode =
    (env.APP_ENV || '').trim().toLowerCase() === 'testnet' ||
    (env.NEXT_PUBLIC_DEFAULT_CHAIN_ID || '').trim() === '84532';

  const pickValidHex = (...candidates: Array<string | undefined>): string | null => {
    for (const raw of candidates) {
      const cleaned = (raw || '').trim();
      if (/^0x[a-fA-F0-9]{40}$/.test(cleaned)) {
        return cleaned;
      }
    }
    return null;
  };

  if (networkId === 'base-mainnet') {
    if (isSepoliaMode) return null;
    return pickValidHex(env.LAUNCHPAD_CONTRACT_ADDRESS, env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS);
  }
  if (networkId === 'base-sepolia') {
    const dedicated = pickValidHex(
      env.LAUNCHPAD_CONTRACT_ADDRESS_BASE_SEPOLIA,
      env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS_BASE_SEPOLIA
    );
    if (dedicated) return dedicated;
    if (isSepoliaMode) {
      return pickValidHex(env.LAUNCHPAD_CONTRACT_ADDRESS, env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS);
    }
    return null;
  }
  if (networkId === 'robinhood-mainnet') {
    return pickValidHex(
      env.LAUNCHPAD_CONTRACT_ADDRESS_ROBINHOOD,
      env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS_ROBINHOOD
    );
  }
  return null;
}
