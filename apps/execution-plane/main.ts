// ============================================================================
// RTRADER EXECUTION PLANE — STANDALONE RUNNER & PROCESS LIFECYCLE
// ============================================================================
//
// Invariants:
// 1. Control Plane Isolation: This runner executes outside Vercel/Next.js as a persistent process.
// 2. Zero Auto-Start on Import: Importing this module NEVER runs background loops or listeners.
// 3. Fail-Closed Startup: Missing or invalid vault master key halts startup immediately.
// 4. Idempotent Graceful Shutdown: SIGINT/SIGTERM halts loops safely without failing in-flight intents.
// 5. Database Isolation: Uses dedicated worker connection pool with statement timeouts.
// ============================================================================

import { Pool, PoolClient } from 'pg';
import {
  BinanceOrderWorker,
  ClientFactory,
  RealBinanceSpotClient,
  BinanceExecutionDbAdapter,
} from './workers/binance-order-worker';
import {
  BinanceReconciliationWorker,
  runManualReconciliationSweep,
} from './workers/binance-reconciliation-worker';
import {
  createWorkerDbPool,
  PostgresBinanceExecutionDbAdapter,
} from '../../packages/shared/db-pool';
import { getAppEnvironment } from '../../packages/shared/env-config';

export type ExecutionPlaneMode = 'all' | 'dispatch' | 'reconcile';

export type ShutdownOutcome =
  | 'GRACEFUL_SUCCESS'
  | 'AMBIGUOUS_HTTP_INFLIGHT'
  | 'ACTIVE_DB_TRANSACTION_TIMEOUT'
  | 'LOCK_CONNECTION_LOST';

export const EXECUTION_PLANE_ADVISORY_LOCK_KEY_1 = 482187;
export const EXECUTION_PLANE_ADVISORY_LOCK_KEY_2 = 882001;

export interface ExecutionPlaneHealthReport {
  status: 'STARTING' | 'HEALTHY' | 'DRAINING' | 'STOPPED' | 'DEGRADED';
  uptimeSeconds: number;
  mode: ExecutionPlaneMode;
  isTestnet: boolean;
  advisoryLockHeld: boolean;
  activeProcessingCount: number;
  activeReconcilingCount: number;
  activeDbTransactions: number;
  databaseConnected: boolean;
  lastShutdownOutcome?: ShutdownOutcome;
  timestamp: string;
}

export interface ExecutionPlaneRunnerOptions {
  mode?: ExecutionPlaneMode;
  isTestnet?: boolean;
  masterKeyHex?: string;
  db?: BinanceExecutionDbAdapter;
  pool?: Pool;
  gracePeriodMs?: number;
  dbTransactionTimeoutMs?: number;
  clientFactory?: ClientFactory;
  dryRun?: boolean;
  skipAdvisoryLock?: boolean;
}

/**
 * Validates the Binance Vault Master Key for cryptographic compliance.
 * - Must be defined and non-empty.
 * - Must be exactly 32 bytes (64 hexadecimal characters) for AES-256-GCM.
 * - Rejects trivial all-zero hex keys.
 * - Never prints or leaks the key content in error messages or logs.
 */
export function validateVaultMasterKey(masterKeyHex?: string): string {
  const rawKey = masterKeyHex ?? process.env.BINANCE_VAULT_MASTER_KEY;

  if (!rawKey || typeof rawKey !== 'string' || rawKey.trim().length === 0) {
    throw new Error(
      'STARTUP_ERROR: BINANCE_VAULT_MASTER_KEY is missing. ' +
      'Execution plane cannot start without the credential decryption master key.'
    );
  }

  const trimmed = rawKey.trim();

  // AES-256 requires exactly 32 bytes = 64 hexadecimal characters
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(
      'STARTUP_ERROR: BINANCE_VAULT_MASTER_KEY is invalid. ' +
      `Expected a 32-byte hex string (64 hexadecimal characters), but received length ${trimmed.length}.`
    );
  }

  const buf = Buffer.from(trimmed, 'hex');
  if (buf.length !== 32) {
    throw new Error(
      'STARTUP_ERROR: BINANCE_VAULT_MASTER_KEY byte length mismatch. ' +
      `Expected 32 bytes, resolved ${buf.length} bytes.`
    );
  }

  // Reject trivial all-zero key
  if (trimmed === '0000000000000000000000000000000000000000000000000000000000000000') {
    throw new Error(
      'STARTUP_ERROR: BINANCE_VAULT_MASTER_KEY cannot be a trivial all-zero key.'
    );
  }

  return trimmed.toLowerCase();
}

/**
 * Sanitizes error messages to prevent accidental credential leakage in logs.
 */
function sanitizeErrorMessage(msg: string): string {
  return msg.replace(/[0-9a-fA-F]{32,64}/g, '***REDACTED_HEX***');
}

/**
 * ExecutionPlaneRunner coordinates the lifecycle of BinanceOrderWorker
 * and BinanceReconciliationWorker with dedicated DB resources and signal handling.
 */
export class ExecutionPlaneRunner {
  private readonly mode: ExecutionPlaneMode;
  private readonly isTestnet: boolean;
  private readonly masterKeyHex: string;
  private readonly db: BinanceExecutionDbAdapter;
  private readonly pool?: Pool;
  private readonly gracePeriodMs: number;
  private readonly dbTransactionTimeoutMs: number;
  private readonly clientFactory?: ClientFactory;
  private readonly dryRun: boolean;
  private readonly skipAdvisoryLock: boolean;

  private orderWorker?: BinanceOrderWorker;
  private reconciliationWorker?: BinanceReconciliationWorker;

  private lockClient?: PoolClient;
  private _lockHeld = false;
  private _lockLost = false;
  private readonly _startTime = Date.now();
  private workerPromises: Promise<void>[] = [];

  private _isRunning = false;
  private _isStopping = false;
  private _shutdownPromise?: Promise<void>;
  private _lastShutdownOutcome?: ShutdownOutcome;
  private _shutdownError?: Error;
  private _signalHandlersBound = false;
  private _boundSigintHandler?: () => void;
  private _boundSigtermHandler?: () => void;

  constructor(options: ExecutionPlaneRunnerOptions) {
    this.mode = options.mode ?? 'all';
    this.isTestnet = options.isTestnet ?? (getAppEnvironment() !== 'production');
    if (this.isTestnet === false) {
      const env = getAppEnvironment();
      const rawNodeEnv = process.env.NODE_ENV?.trim()?.toLowerCase();
      if (rawNodeEnv !== 'production' || env !== 'production') {
        throw new Error(
          'SECURITY_MISCONFIGURATION: Live execution (isTestnet=false) requires explicit production runtime (NODE_ENV=production and APP_ENV=production).'
        );
      }
    }
    this.masterKeyHex = validateVaultMasterKey(options.masterKeyHex);
    this.gracePeriodMs = options.gracePeriodMs ?? 15_000;
    this.dbTransactionTimeoutMs = options.dbTransactionTimeoutMs ?? 5_000;
    this.dryRun = options.dryRun ?? false;
    this.skipAdvisoryLock = options.skipAdvisoryLock ?? false;
    this.clientFactory = options.clientFactory;

    if (options.db) {
      this.db = options.db;
      this.pool = options.pool;
    } else {
      // Allocate dedicated worker connection pool with statement timeout
      this.pool = options.pool ?? createWorkerDbPool();
      this.db = new PostgresBinanceExecutionDbAdapter(this.pool);
    }

    // Initialize configured workers
    if (this.mode === 'all' || this.mode === 'dispatch') {
      this.orderWorker = new BinanceOrderWorker(
        this.db,
        this.masterKeyHex,
        this.isTestnet,
        this.clientFactory,
        () => this.isLockLost()
      );
    }

    if (this.mode === 'all' || this.mode === 'reconcile') {
      this.reconciliationWorker = new BinanceReconciliationWorker(
        this.db,
        this.masterKeyHex,
        this.isTestnet,
        this.clientFactory ? (creds, isTestnet) => this.clientFactory!(creds, isTestnet) : undefined
      );
    }
  }

  public getMode(): ExecutionPlaneMode {
    return this.mode;
  }

  public isRunning(): boolean {
    return this._isRunning;
  }

  public isStopping(): boolean {
    return this._isStopping;
  }

  public getOrderWorker(): BinanceOrderWorker | undefined {
    return this.orderWorker;
  }

  public getReconciliationWorker(): BinanceReconciliationWorker | undefined {
    return this.reconciliationWorker;
  }

  public getPool(): Pool | undefined {
    return this.pool;
  }

  /**
   * Binds OS signals (SIGINT, SIGTERM) to trigger graceful shutdown.
   */
  public bindProcessSignals(): void {
    if (this._signalHandlersBound || typeof process === 'undefined') return;

    this._boundSigintHandler = () => {
      console.log('\n[ExecutionPlaneRunner] Received SIGINT signal. Initiating graceful shutdown...');
      this.stop('SIGINT').catch((err) => {
        console.error('[ExecutionPlaneRunner] Error during SIGINT shutdown:', sanitizeErrorMessage(err?.message || String(err)));
      });
    };

    this._boundSigtermHandler = () => {
      console.log('\n[ExecutionPlaneRunner] Received SIGTERM signal. Initiating graceful shutdown...');
      this.stop('SIGTERM').catch((err) => {
        console.error('[ExecutionPlaneRunner] Error during SIGTERM shutdown:', sanitizeErrorMessage(err?.message || String(err)));
      });
    };

    process.on('SIGINT', this._boundSigintHandler);
    process.on('SIGTERM', this._boundSigtermHandler);
    this._signalHandlersBound = true;
  }

  /**
   * Unbinds process signal listeners (useful for testing and teardown).
   */
  public unbindProcessSignals(): void {
    if (!this._signalHandlersBound || typeof process === 'undefined') return;

    if (this._boundSigintHandler) {
      process.removeListener('SIGINT', this._boundSigintHandler);
      this._boundSigintHandler = undefined;
    }
    if (this._boundSigtermHandler) {
      process.removeListener('SIGTERM', this._boundSigtermHandler);
      this._boundSigtermHandler = undefined;
    }
    this._signalHandlersBound = false;
  }

  /**
   * Starts the execution plane worker loops.
   */
  public async start(): Promise<void> {
    if (this._isRunning) {
      console.warn('[ExecutionPlaneRunner] Runner is already running. Ignoring redundant start() call.');
      return;
    }

    if (this._isStopping) {
      throw new Error('RUNNER_STOPPING: Cannot start runner while shutdown is in progress.');
    }

    console.log(
      `[ExecutionPlaneRunner] Initializing Execution Plane ` +
      `(Mode: ${this.mode}, Testnet: ${this.isTestnet}, DryRun: ${this.dryRun})`
    );

    if (this.dryRun) {
      console.log('[ExecutionPlaneRunner] Dry run verified successfully. Zero worker loops started.');
      if (this.pool && typeof this.pool.end === 'function') {
        await this.pool.end();
      }
      return;
    }

    // 1. Single-Instance Guarantee: Acquire PostgreSQL session advisory lock on dedicated client
    if (!this.skipAdvisoryLock && this.pool && typeof (this.pool as any).connect === 'function') {
      try {
        const client = await this.pool.connect();
        const res = await client.query(
          'SELECT pg_try_advisory_lock($1, $2) AS acquired',
          [EXECUTION_PLANE_ADVISORY_LOCK_KEY_1, EXECUTION_PLANE_ADVISORY_LOCK_KEY_2]
        );
        const acquired = Boolean(res.rows[0]?.acquired);
        if (!acquired) {
          try {
            client.release();
          } catch {}
          throw new Error(
            'STARTUP_ERROR: Failed to acquire single-instance advisory lock. Another execution plane runner is currently active.'
          );
        }

        this.lockClient = client;
        this._lockHeld = true;
        console.log('[ExecutionPlaneRunner] Single-instance advisory lock acquired successfully.');

        this.lockClient.on('error', (err: any) => {
          console.error(
            '[ExecutionPlaneRunner] Advisory lock connection error:',
            sanitizeErrorMessage(err?.message || String(err))
          );
          this._lockHeld = false;
          this._lockLost = true;
          this.lockClient = undefined;
          this.stop('LOCK_CONNECTION_ERROR').catch(() => {});
        });

        this.lockClient.on('end', () => {
          if (this._isRunning && !this._isStopping) {
            console.warn('[ExecutionPlaneRunner] Advisory lock connection severed unexpectedly. Initiating fail-closed emergency shutdown.');
            this._lockHeld = false;
            this._lockLost = true;
            this.lockClient = undefined;
            this.stop('LOCK_CONNECTION_LOST').catch(() => {});
          }
        });
      } catch (lockErr: any) {
        if (lockErr?.message?.includes('STARTUP_ERROR')) {
          throw lockErr;
        }
        console.error('[ExecutionPlaneRunner] Advisory lock query error during startup:', sanitizeErrorMessage(lockErr?.message || String(lockErr)));
        throw new Error(`STARTUP_ERROR: Unable to verify single-instance advisory lock: ${lockErr?.message || String(lockErr)}`);
      }
    }

    this._isRunning = true;

    // Start workers according to configured mode in background
    if (this.orderWorker) {
      this.workerPromises.push(
        this.orderWorker.start().catch((err) => {
          console.error(
            '[ExecutionPlaneRunner] Order worker loop failed unexpectedly:',
            sanitizeErrorMessage(err?.message || String(err))
          );
          this.stop('ORDER_WORKER_FAILURE').catch(() => {});
        })
      );
    }

    if (this.reconciliationWorker && this.mode === 'reconcile') {
      // In standalone reconcile mode, run reconciliation sweeps periodically
      this.workerPromises.push(
        this.runReconciliationLoop().catch((err) => {
          console.error(
            '[ExecutionPlaneRunner] Reconciliation loop failed unexpectedly:',
            sanitizeErrorMessage(err?.message || String(err))
          );
          this.stop('RECONCILER_FAILURE').catch(() => {});
        })
      );
    }
  }

  /**
   * Dedicated periodic sweep loop for standalone reconciliation mode.
   */
  private async runReconciliationLoop(): Promise<void> {
    console.log('[ExecutionPlaneRunner] Standalone reconciliation worker loop started.');
    while (this._isRunning && !this._isStopping) {
      try {
        if (this.reconciliationWorker) {
          await this.reconciliationWorker.reconcileStaleIntents();
        }
      } catch (err: any) {
        console.error(
          '[ExecutionPlaneRunner] Reconciliation sweep exception:',
          sanitizeErrorMessage(err?.message || String(err))
        );
      }

      // Wait 30 seconds between sweeps or exit early if shutting down
      for (let i = 0; i < 30; i++) {
        if (!this._isRunning || this._isStopping) break;
        await new Promise((res) => setTimeout(res, 1000));
      }
    }
  }

  /**
   * Returns true if single-instance PostgreSQL advisory lock is actively held.
   */
  public isLockHeld(): boolean {
    return this._lockHeld;
  }

  /**
   * Returns true if single-instance PostgreSQL advisory lock connection was severed.
   */
  public isLockLost(): boolean {
    return this._lockLost;
  }

  public getLastShutdownOutcome(): ShutdownOutcome | undefined {
    return this._lastShutdownOutcome;
  }

  public getShutdownError(): Error | undefined {
    return this._shutdownError;
  }

  /**
   * Returns a sanitized, secret-free health and operational readiness report.
   */
  public getHealthReport(): ExecutionPlaneHealthReport {
    let status: ExecutionPlaneHealthReport['status'] = 'HEALTHY';
    if (this._isStopping) {
      status = 'DRAINING';
    } else if (!this._isRunning) {
      status = 'STOPPED';
    } else if (!this._lockHeld && !this.skipAdvisoryLock && this.pool) {
      status = 'DEGRADED';
    }

    const activeDbTx =
      typeof (this.db as any).getActiveTransactionCount === 'function'
        ? (this.db as any).getActiveTransactionCount()
        : 0;

    return {
      status,
      uptimeSeconds: Math.floor((Date.now() - this._startTime) / 1000),
      mode: this.mode,
      isTestnet: this.isTestnet,
      advisoryLockHeld: this._lockHeld,
      activeProcessingCount: this.orderWorker ? this.orderWorker.getProcessingCount() : 0,
      activeReconcilingCount: this.reconciliationWorker ? this.reconciliationWorker.getActiveCount() : 0,
      activeDbTransactions: activeDbTx,
      databaseConnected: Boolean(this.pool && !(this.pool as any).ended),
      lastShutdownOutcome: this._lastShutdownOutcome,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Idempotent graceful shutdown.
   * Halts loops, drains in-flight requests, preserves ambiguous intents,
   * closes DB pool, and unbinds signals safely.
   */
  public async stop(reason: string = 'MANUAL_STOP'): Promise<void> {
    if (this._shutdownPromise) {
      return this._shutdownPromise;
    }

    this._isStopping = true;
    this._isRunning = false;

    this._shutdownPromise = this.executeGracefulShutdown(reason);
    return this._shutdownPromise;
  }

  private async executeGracefulShutdown(reason: string): Promise<void> {
    console.log(`[ExecutionPlaneRunner] Graceful shutdown initiated (Reason: ${reason}).`);

    // 1. Halt new dispatcher work
    if (this.orderWorker) {
      this.orderWorker.stop();
    }

    // 2. Halt reconciliation sweep at next safe boundary
    if (this.reconciliationWorker) {
      this.reconciliationWorker.requestShutdown();
    }

    // 3. Drain in-flight orders and reconciliations within grace period
    const drainStartTime = Date.now();
    let httpDrainTimedOut = false;
    while (
      (this.orderWorker && this.orderWorker.getProcessingCount() > 0) ||
      (this.reconciliationWorker && this.reconciliationWorker.getActiveCount() > 0)
    ) {
      const elapsed = Date.now() - drainStartTime;
      if (elapsed >= this.gracePeriodMs) {
        console.warn(
          `[ExecutionPlaneRunner] Grace period (${this.gracePeriodMs}ms) exceeded during drain. ` +
          `Remaining in-flight intents retain EXECUTING status for subsequent reconciliation.`
        );
        httpDrainTimedOut = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 200));
    }

    // 3.5. CRITICAL DATABASE SAFETY:
    // Ensure all active database transactions (CAS claim, recordOrderFill commit)
    // finish committing/rolling back before the connection pool is closed!
    // Never sever active DB transactions mid-write due to drain timeout.
    const dbDrainStartTime = Date.now();
    let dbDrainTimedOut = false;
    while (
      this.db &&
      typeof (this.db as any).getActiveTransactionCount === 'function' &&
      (this.db as any).getActiveTransactionCount() > 0
    ) {
      const elapsedDb = Date.now() - dbDrainStartTime;
      if (elapsedDb >= this.dbTransactionTimeoutMs) {
        console.error('[ExecutionPlaneRunner] CRITICAL: Timeout waiting for active DB transactions to finish.');
        dbDrainTimedOut = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 50));
    }

    // Fail-Closed: If database transactions cannot drain, DO NOT release advisory lock and DO NOT close pool.
    // Retaining the advisory lock guarantees that a second runner CANNOT acquire the lock or perform concurrent dispatches.
    if (dbDrainTimedOut) {
      this._lastShutdownOutcome = 'ACTIVE_DB_TRANSACTION_TIMEOUT';
      const msg =
        `ACTIVE_DB_TRANSACTION_TIMEOUT: Active database transactions remained in-flight after ${this.dbTransactionTimeoutMs}ms safety threshold. ` +
        'Advisory lock retained and pool left open to prevent mid-flight transaction corruption and second-runner contention.';
      this._shutdownError = new Error(msg);
      console.error(`[ExecutionPlaneRunner] CRITICAL SAFETY HALT: ${msg}`);
      this._isStopping = false;
      this.unbindProcessSignals();
      throw this._shutdownError;
    }

    // Classify shutdown outcome for non-DB-timeout terminations
    if (reason === 'LOCK_CONNECTION_LOST' || reason === 'LOCK_CONNECTION_ERROR') {
      this._lastShutdownOutcome = 'LOCK_CONNECTION_LOST';
    } else if (httpDrainTimedOut) {
      this._lastShutdownOutcome = 'AMBIGUOUS_HTTP_INFLIGHT';
    } else {
      this._lastShutdownOutcome = 'GRACEFUL_SUCCESS';
    }

    // 4. Invariant: Retain ambiguous / in-flight intents as EXECUTING (zero auto-fail)
    // Both order worker and reconciler already enforce this invariant.

    // 4.5. Release single-instance advisory lock
    if (this.lockClient) {
      try {
        await this.lockClient.query(
          'SELECT pg_advisory_unlock($1, $2) AS released',
          [EXECUTION_PLANE_ADVISORY_LOCK_KEY_1, EXECUTION_PLANE_ADVISORY_LOCK_KEY_2]
        );
        console.log('[ExecutionPlaneRunner] Single-instance advisory lock released.');
      } catch (unlockErr: any) {
        console.warn(
          '[ExecutionPlaneRunner] Error releasing advisory lock:',
          sanitizeErrorMessage(unlockErr?.message || String(unlockErr))
        );
      } finally {
        try {
          this.lockClient.release();
        } catch {}
        this.lockClient = undefined;
        this._lockHeld = false;
      }
    }

    // 4.6. Wait for background worker loop promises to settle
    if (this.workerPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(this.workerPromises),
        new Promise((res) => setTimeout(res, 300)),
      ]);
      this.workerPromises = [];
    }

    // 5. Close dedicated worker database pool
    if (this.pool && typeof this.pool.end === 'function') {
      try {
        await this.pool.end();
        console.log('[ExecutionPlaneRunner] Dedicated worker database pool closed successfully.');
      } catch (poolErr: any) {
        console.error(
          '[ExecutionPlaneRunner] Error closing worker database pool:',
          sanitizeErrorMessage(poolErr?.message || String(poolErr))
        );
      }
    }

    // 6. Unbind signal handlers
    this.unbindProcessSignals();

    this._isStopping = false;
    console.log('[ExecutionPlaneRunner] Graceful shutdown complete.');
  }
}

/**
 * Factory helper to bootstrap ExecutionPlaneRunner with verified configuration.
 */
export async function bootstrapExecutionPlane(
  overrides?: Partial<ExecutionPlaneRunnerOptions>
): Promise<ExecutionPlaneRunner> {
  const runner = new ExecutionPlaneRunner({
    ...overrides,
  });
  return runner;
}

// ============================================================================
// CLI ENTRYPOINT (Direct invocation only — NEVER on module import)
// ============================================================================
if (
  (typeof process !== 'undefined' &&
    process.argv &&
    process.argv[1] &&
    (process.argv[1].endsWith('main.ts') || process.argv[1].endsWith('main.js'))) ||
  (typeof import.meta !== 'undefined' && (import.meta as any).main)
) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const isTestnet = !args.includes('--production');

  if (args.includes('--preflight')) {
    import('./testnet-preflight')
      .then(async ({ runExecutionPlanePreflight }) => {
        const summary = await runExecutionPlanePreflight({
          testnetApiKey: process.env.BINANCE_TESTNET_API_KEY,
          testnetSecretKey: process.env.BINANCE_TESTNET_SECRET_KEY,
        });
        console.log('[ExecutionPlane Preflight Summary]:', JSON.stringify(summary, null, 2));
        process.exit(summary.CONFIGURATION_VALID ? 0 : 1);
      })
      .catch((err) => {
        console.error('[ExecutionPlane Preflight Fatal Error]:', sanitizeErrorMessage(err?.message || String(err)));
        process.exit(1);
      });
  } else {
    let mode: ExecutionPlaneMode = 'all';
    if (args.includes('--mode=dispatch')) mode = 'dispatch';
    if (args.includes('--mode=reconcile')) mode = 'reconcile';

    bootstrapExecutionPlane({
      mode,
      dryRun,
      isTestnet,
    })
      .then(async (runner) => {
        runner.bindProcessSignals();
        await runner.start();
      })
      .catch((err) => {
        console.error('[ExecutionPlaneRunner Fatal Startup Error]:', sanitizeErrorMessage(err?.message || String(err)));
        process.exit(1);
      });
  }
}
