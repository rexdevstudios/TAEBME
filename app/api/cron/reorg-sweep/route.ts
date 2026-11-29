/**
 * app/api/cron/reorg-sweep/route.ts
 *
 * Vercel-Native Post-Publication Reorg Sweeper Cron Endpoint.
 * - Strictly authorized via Authorization: Bearer <CRON_SECRET> (min 16 chars, fail-closed).
 * - 100% read-only on-chain verification (ZERO private keys, ZERO while(true) loops).
 * - Audits PUBLISHED snapshots in PostgreSQL SSOT against on-chain bountyMerkleRoots(tokenAddress).
 */

import { NextRequest, NextResponse } from 'next/server';
import { ethers } from 'ethers';
import {
  defaultBountyMerkleSnapshotDbAdapter,
  defaultRpcManager,
} from '@packages/shared/db-pool';
import { PublishedSnapshotReorgSweeper } from '@packages/launchpad/reorg-sweeper';
import { getEvmPublicClient } from '@packages/launchpad/evm-verifier';
import { isCronAuthorized } from '@packages/auth/cron-auth';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const startMs = performance.now();

  if (!isCronAuthorized(req)) {
    return NextResponse.json(
      {
        success: false,
        error: 'UNAUTHORIZED: Valid Authorization: Bearer <CRON_SECRET> header is required',
        timestamp: new Date().toISOString(),
      },
      { status: 401 }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const networkId = searchParams.get('networkId')?.trim() || undefined;

    const sweeper = new PublishedSnapshotReorgSweeper(
      defaultBountyMerkleSnapshotDbAdapter,
      async (netId) => {
        const multiRpcClient = getEvmPublicClient(netId);
        if (multiRpcClient) {
          return {
            getNetwork: async () => {
              const chainId = await multiRpcClient.getChainId();
              return { chainId: BigInt(chainId) };
            },
            call: async (tx) => {
              const res = await multiRpcClient.call({
                to: tx.to as `0x${string}`,
                data: tx.data as `0x${string}`,
              });
              return res.data || '0x';
            },
          };
        }
        const rpcUrl = await defaultRpcManager.getActiveHttpRpc(netId, 'LAUNCHPAD');
        const provider = new ethers.JsonRpcProvider(rpcUrl);
        return {
          getNetwork: async () => {
            const net = await provider.getNetwork();
            return { chainId: net.chainId };
          },
          call: async (tx) => provider.call(tx),
        };
      }
    );

    const report = await sweeper.sweepOnce(networkId);
    const elapsedMs = Math.round(performance.now() - startMs);

    return NextResponse.json(
      {
        success: true,
        data: {
          ...report,
          networkId: networkId ?? 'all',
          elapsedMs,
        },
        timestamp: new Date().toISOString(),
      },
      { status: 200 }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('DATABASE_UNAVAILABLE') ? 503 : 500;
    return NextResponse.json(
      {
        success: false,
        error: msg || 'REORG_SWEEP_FAILED',
        timestamp: new Date().toISOString(),
      },
      { status }
    );
  }
}
