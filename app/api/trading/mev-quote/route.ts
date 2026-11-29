import { NextRequest, NextResponse } from 'next/server';
import { MevProtectionService } from '@/packages/trading/mev-protection';
import { rateLimiter } from '@packages/auth/rate-limiter';
import { ethers } from 'ethers';

export async function GET(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || '127.0.0.1';
    const rl = await rateLimiter.checkRateLimit(`trading:mev-quote:${ip}`, 60, 60);
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: 'RATE_LIMITED: Too many MEV quote requests' },
        { status: 429 }
      );
    }

    const { searchParams } = new URL(req.url);
    const tokenAddress = searchParams.get('tokenAddress');
    const liquidityEth = searchParams.get('liquidityEth') || '24';
    const chainId = searchParams.get('chainId') ? Number(searchParams.get('chainId')) : 8453;

    if (!tokenAddress || !ethers.isAddress(tokenAddress)) {
      return NextResponse.json(
        { success: false, error: 'INVALID_TOKEN_ADDRESS: Valid token address required' },
        { status: 400 }
      );
    }
    if (!Number.isInteger(chainId) || chainId <= 0) {
      return NextResponse.json(
        { success: false, error: 'INVALID_CHAIN_ID: Valid numeric EVM chainId required' },
        { status: 400 }
      );
    }

    let liquidityWei: bigint;
    try {
      liquidityWei = ethers.parseEther(liquidityEth);
    } catch {
      return NextResponse.json(
        { success: false, error: 'INVALID_LIQUIDITY_ETH: liquidityEth must be a valid decimal ETH amount' },
        { status: 400 }
      );
    }

    const quote = MevProtectionService.evaluateGraduationSlippage(tokenAddress, liquidityWei, chainId);
    const verification = MevProtectionService.verifyMevProtection(quote);

    return NextResponse.json(
      {
        success: true,
        data: {
          ...quote,
          liquidityEth,
          liquidityWei: quote.liquidityWei.toString(),
          isSafe: verification.isSafe,
        },
      },
      { headers: { 'Cache-Control': 'public, s-maxage=15, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error.message || 'MEV_EVALUATION_FAILED' },
      { status: 500 }
    );
  }
}
