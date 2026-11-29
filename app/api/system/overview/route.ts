import { NextResponse } from 'next/server';
import { SystemOrchestrator } from '@packages/shared/orchestrator';
import { ModularRpcManager } from '@packages/network-registry/rpc-manager';
import { DaytonaSandboxRunner } from '@packages/agent/daytona-sandbox-runner';
import { FirecrawlScraperService } from '@packages/intelligence/firecrawl-scraper';

import { ApiResponse } from '@packages/shared/contracts/api-contracts';
import { upstashRedis } from '@packages/shared/redis-client';

const SYSTEM_OVERVIEW_CACHE_KEY = 'system:overview:v1';
const SYSTEM_OVERVIEW_CACHE_TTL_SEC = 30;


// Mock DB adapters for read-only system overview query
const mockDb = {
  getEndpointsForNetwork: async () => [],
  getDomainConfig: async () => null,
  updateEndpointHealth: async () => {},
  createAuditLog: async () => {},
  recordSandboxStart: async () => 'sb-1',
  recordSandboxFinish: async () => {},
  deductUserCredits: async () => {},
  recordScrapedDocument: async () => 'doc-1',
  deductCredits: async () => {},
};

const rpcManager = new ModularRpcManager(mockDb);
const sandboxRunner = new DaytonaSandboxRunner('dtn_api_key', mockDb);
const scraperService = new FirecrawlScraperService('fc_api_key', mockDb);

const orchestrator = new SystemOrchestrator(rpcManager, sandboxRunner, scraperService);

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    if (upstashRedis.isConfigured()) {
      try {
        const cached = await upstashRedis.get<string>(SYSTEM_OVERVIEW_CACHE_KEY);
        if (cached) {
          const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
          if (parsed && typeof parsed === 'object') {
            return NextResponse.json(
              {
                success: true,
                cached: true,
                data: parsed,
                timestamp: new Date().toISOString(),
              },
              {
                status: 200,
                headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45' },
              }
            );
          }
        }
      } catch {
        // Non-blocking cache fallback
      }
    }

    const overview = await orchestrator.getSystemOverview();
    if (upstashRedis.isConfigured()) {
      await upstashRedis.set(SYSTEM_OVERVIEW_CACHE_KEY, overview, SYSTEM_OVERVIEW_CACHE_TTL_SEC).catch(() => {});
    }
    const response: ApiResponse<Record<string, unknown>> = {
      success: true,
      data: overview,
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(response, {
      status: 200,
      headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=45' },
    });
  } catch (err) {
    const response: ApiResponse<null> = {
      success: false,
      error: { code: 'SERVER_ERROR', message: (err as Error).message },
      timestamp: new Date().toISOString(),
    };
    return NextResponse.json(response, { status: 500 });
  }
}
