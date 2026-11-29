// ============================================================================
// GITCOIN PASSPORT SCORER CLIENT — Phase 3B (B-04)
// Real REST Client for Gitcoin Passport Scorer v2 API
// ============================================================================

export interface GitcoinScorerResponse {
  address: string;
  score: number;
  status: 'DONE' | 'PROCESSING' | 'ERROR';
  error?: string | null;
  lastScoreTimestamp?: string;
  evidence?: Record<string, unknown>;
}

export interface GitcoinScorerClient {
  getScore(address: string): Promise<GitcoinScorerResponse>;
}

export class RealGitcoinScorerClient implements GitcoinScorerClient {
  private static readonly BASE_URL = 'https://api.scorer.gitcoin.co/registry/score';

  private apiKey: string;
  private communityId: string;

  constructor(apiKey?: string, communityId?: string) {
    this.apiKey = apiKey || process.env.GITCOIN_SCORER_API_KEY || '';
    this.communityId = communityId || process.env.GITCOIN_COMMUNITY_ID || '';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.communityId);
  }

  async getScore(address: string): Promise<GitcoinScorerResponse> {
    if (!this.isConfigured()) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('GITCOIN_SCORER_UNCONFIGURED: Missing GITCOIN_SCORER_API_KEY or GITCOIN_COMMUNITY_ID in production');
      }
      throw new Error('GITCOIN_SCORER_UNCONFIGURED: Gitcoin Scorer API key or community ID not configured');
    }

    const endpoint = `${RealGitcoinScorerClient.BASE_URL}/${this.communityId}/${address}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s fail-closed timeout

    try {
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'X-API-Key': this.apiKey,
          'Accept': 'application/json',
        },
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`GITCOIN_API_ERROR: HTTP ${res.status} from Gitcoin Scorer API`);
      }

      const data = (await res.json()) as any;
      const numericScore = typeof data.score === 'number'
        ? data.score
        : parseFloat(data.score || '0');

      return {
        address: data.address || address,
        score: isNaN(numericScore) ? 0 : Number(numericScore.toFixed(2)),
        status: data.status || 'DONE',
        error: data.error || null,
        lastScoreTimestamp: data.last_score_timestamp,
        evidence: data.evidence,
      };
    } catch (err: any) {
      if (err.name === 'AbortError') {
        throw new Error('GITCOIN_TIMEOUT: Gitcoin Scorer API request timed out');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Mock Gitcoin Scorer Client for deterministic testing and simulation.
 */
export class MockGitcoinScorerClient implements GitcoinScorerClient {
  constructor(
    private mockScore: number = 25.0,
    private mockStatus: 'DONE' | 'PROCESSING' | 'ERROR' = 'DONE',
    private shouldThrow: boolean = false,
    private errorMessage: string = 'Network failure to Gitcoin Scorer'
  ) {}

  async getScore(address: string): Promise<GitcoinScorerResponse> {
    if (this.shouldThrow) {
      throw new Error(this.errorMessage);
    }
    return {
      address,
      score: this.mockScore,
      status: this.mockStatus,
      lastScoreTimestamp: new Date().toISOString(),
    };
  }
}
