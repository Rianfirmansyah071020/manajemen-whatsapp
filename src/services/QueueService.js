const { Queue, Worker, UnrecoverableError, DelayedError } = require('bullmq');
const db = require('../config/db');
const { isRedisAvailable, createBullMQConnection } = require('../config/redis');
const MessageComposer = require('./MessageComposerService');
const WebhookService = require('./WebhookService');
const RealtimeBus = require('./RealtimeBus');
const mediaStore = require('../utils/mediaStore');
const { appendFileLog } = require('../utils/logger');
const { redactDriverConfig } = require('./drivers/WaTransportAdapter');

const BATCH_INDIVIDUAL_EMIT_LIMIT = 20;

const INACTIVE_SESSION_STATUSES = new Set(['stopped', 'logged_out', 'auth_failed', 'error', 'hibernated']);

function randomBetween(min, max) {
  const low = Math.max(0, Math.floor(min));
  const high = Math.max(low, Math.floor(max));
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function createSleepController() {
  let timer = null;
  let resolveFn = null;
  let cancelled = false;
  return {
    wait(ms) {
      if (cancelled || ms <= 0) return Promise.resolve(!cancelled);
      return new Promise((resolve) => {
        resolveFn = resolve;
        timer = setTimeout(() => {
          timer = null;
          resolveFn = null;
          resolve(!cancelled);
        }, ms);
      });
    },
    cancel() {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (resolveFn) {
        const resolve = resolveFn;
        resolveFn = null;
        resolve(false);
      }
    },
    isCancelled: () => cancelled,
  };
}

class QueueService {
  constructor() {
    this.io = null;
    this.sender = null;
    this.bullQueues = new Map();
    this.bullWorkers = new Map();
    this.bullSharedQueueConnection = null;
    this.activeBullControllers = new Map();
    this.quietResumeTimers = new Map();
    this.autoPauseReasons = new Map();
    this.manualPaused = new Set();
    this.memoryQueues = new Map();
    this.bullPaused = new Set();
    this.lastSentAt = new Map();
    this.sessionSentBatchCount = new Map();
    this.statsEmitTimers = new Map();
    this.pinnedMode = null;
    this.memorySeq = 0;
    this.enqueueOnly = false;
  }

  setEnqueueOnly(enabled = false) {
    this.enqueueOnly = Boolean(enabled);
  }

  setSocketIO(io) {
    this.io = io;
  }

  setSender(senderFn) {
    this.sender = senderFn;
  }

  getMode() {
    if (this.pinnedMode) return this.pinnedMode;
    return isRedisAvailable() ? 'bullmq' : 'memory';
  }

  _pinMode(mode) {
    if (!this.pinnedMode && mode) {
      this.pinnedMode = mode;
    }
  }

  _scheduleStatsEmit(sessionId, waitMs = 80) {
    if (!sessionId || !this.io) return;
    if (this.statsEmitTimers.has(sessionId)) return;
    const timer = setTimeout(async () => {
      this.statsEmitTimers.delete(sessionId);
      try {
        const stats = await this.getStats(sessionId);
        this.emitEvent('queue:updated', stats);
      } catch {
        // Ignore teardown stats errors
      }
    }, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.statsEmitTimers.set(sessionId, timer);
  }

  _clearQuietResumeTimer(sessionId) {
    const timer = this.quietResumeTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.quietResumeTimers.delete(sessionId);
    }
  }

  _scheduleQuietHoursAutoResume(sessionId, delayMs, { minWaitMs = 60_000 } = {}) {
    this._clearQuietResumeTimer(sessionId);
    const waitMs = Math.max(minWaitMs, Number(delayMs) || minWaitMs);
    const timer = setTimeout(() => {
      this.quietResumeTimers.delete(sessionId);
      if (!this.manualPaused.has(sessionId)) {
        this.resumeSessionQueue(sessionId).catch(() => {});
      }
    }, waitMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.quietResumeTimers.set(sessionId, timer);
  }

  getDelayBounds(override = {}, sessionId = null) {
    const dbMin = db.getGatewaySetting('queue_min_delay_ms', null);
    const dbMax = db.getGatewaySetting('queue_max_delay_ms', null);
    let sessMin = null;
    let sessMax = null;
    if (sessionId && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
      const sess = typeof db.getSessionById === 'function' ? db.getSessionById(sessionId) : null;
      if (sess) {
        if (sess.queue_min_delay_ms !== null && sess.queue_min_delay_ms !== undefined) {
          sessMin = Number(sess.queue_min_delay_ms);
        }
        if (sess.queue_max_delay_ms !== null && sess.queue_max_delay_ms !== undefined) {
          sessMax = Number(sess.queue_max_delay_ms);
        }
      }
    }
    const min = Number(override.minDelayMs ?? sessMin ?? dbMin ?? process.env.QUEUE_MIN_DELAY_MS ?? 2500);
    const max = Number(override.maxDelayMs ?? sessMax ?? dbMax ?? process.env.QUEUE_MAX_DELAY_MS ?? 5500);
    return {
      minDelayMs: Number.isFinite(min) && min >= 0 ? min : 2500,
      maxDelayMs: Number.isFinite(max) && max >= min ? max : Math.max(min, 5500),
    };
  }

  emitEvent(eventName, payload, opts = {}) {
    let out = payload;
    if (
      (eventName === 'message:status' || eventName === 'message:received') &&
      out &&
      typeof out === 'object' &&
      !Array.isArray(out)
    ) {
      try {
        out = mediaStore.annotateMediaAvailability(out);
      } catch {}
    }
    if (this.io) {
      this.io.emit(eventName, out, opts);
      return;
    }
    RealtimeBus.emitRealtime(eventName, out, opts);
  }

  emitSessionUpdated(sessionRow) {
    if (!sessionRow) return;
    const safeSession = RealtimeBus.buildSafeSessionPayload(sessionRow);
    this.emitEvent('session:updated', safeSession, {
      scope: 'session',
      sessionId: safeSession?.session_id || undefined,
    });
  }

  emitLog(sessionId, level, message, extra = {}) {
    if (level === 'error' || level === 'warn') {
      appendFileLog(level, `[Queue:${sessionId}] ${message}`);
    }
    this.emitEvent('session:log', {
      session_id: sessionId,
      level,
      message,
      timestamp: new Date().toISOString(),
      ...extra,
    });
  }

  ensureSessionQueue(sessionId) {
    if (this.getMode() === 'bullmq') {
      return this._ensureBullQueue(sessionId);
    }
    return this._ensureMemoryQueue(sessionId);
  }

  _ensureBullQueue(sessionId, { attachWorker = !this.enqueueOnly } = {}) {
    this._pinMode('bullmq');
    if (this.bullQueues.has(sessionId) && (!attachWorker || this.bullWorkers.has(sessionId))) {
      return {
        queue: this.bullQueues.get(sessionId),
        worker: this.bullWorkers.get(sessionId) || null,
      };
    }

    const queueName = `wa-session-${sessionId}`;
    if (!this.bullSharedQueueConnection) {
      this.bullSharedQueueConnection = createBullMQConnection(
        (err) => {
          this.emitLog('system', 'warn', `BullMQ queue connection error: ${err.message}`);
        },
        { commandClient: true }
      );
    }

    const queue =
      this.bullQueues.get(sessionId) ||
      new Queue(queueName, {
        connection: this.bullSharedQueueConnection,
        defaultJobOptions: {
          attempts: Number(process.env.QUEUE_JOB_ATTEMPTS || 3),
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: 100,
          removeOnFail: 200,
        },
      });
    if (!this.bullQueues.has(sessionId)) {
      queue.on('error', (err) => {
        this.emitLog(sessionId, 'warn', `Queue error: ${err.message}`);
      });
      this.bullQueues.set(sessionId, queue);
    }

    if (typeof db.isDbOpen === 'function' && db.isDbOpen() && typeof db.getSessionById === 'function') {
      const sRow = db.getSessionById(sessionId);
      if (sRow?.queue_manual_paused) {
        this.manualPaused.add(sessionId);
        this.bullPaused.add(sessionId);
        queue.pause().catch(() => {});
      } else if (sRow?.status && INACTIVE_SESSION_STATUSES.has(sRow.status)) {
        this.autoPauseReasons.set(sessionId, 'session_inactive');
        this.bullPaused.add(sessionId);
        queue.pause().catch(() => {});
      }
    }

    if (!attachWorker) {
      return { queue, worker: this.bullWorkers.get(sessionId) || null };
    }

    const workerConnection = createBullMQConnection((err) => {
      this.emitLog(sessionId, 'warn', `Worker connection error: ${err.message}`);
    });

    // Concurrency=1 per session enforces anti-ban delay per account without blocking other accounts.
    const worker = new Worker(
      queueName,
      async (job, token) => {
        const jobId = String(job.id);
        const sleepController = createSleepController();
        const ctrl = {
          sessionId,
          jobId,
          payload: job.data || {},
          sleepController,
          sendingStarted: false,
          cancelRequested: false,
          pauseRequested: false,
          pausedError: false,
        };
        this.activeBullControllers.set(`${sessionId}:${jobId}`, ctrl);
        try {
          const result = await this._executeJob(sessionId, job.data, jobId, {
            sleepController,
            isPaused: () => Boolean(ctrl.pauseRequested || this.bullPaused.has(sessionId)),
            isCancelled: () => Boolean(ctrl.cancelRequested),
            onSendingStart: () => {
              ctrl.sendingStarted = true;
            },
          });
          if (result?.deferredUntilQuietEnd || result?.deferredByHourlyCap || result?.paused) {
            ctrl.pausedError = true;
            const targetDelay = Number(result?.delayMs || 15000);
            if (result?.deferredUntilQuietEnd) {
              // Defer only quiet-hours-respecting jobs individually so urgent bypassQuietHours jobs send immediately.
              this.emitLog(
                sessionId,
                'info',
                `Pesan ke ${job.data?.to || '-'} ditunda hingga Jam Tenang berakhir (${result.quietEnd} WIB)`
              );
            } else if (result?.deferredByHourlyCap) {
              this.bullPaused.add(sessionId);
              this.autoPauseReasons.set(sessionId, 'hourly_cap');
              await queue.pause().catch(() => {});
              this._scheduleQuietHoursAutoResume(sessionId, targetDelay, { minWaitMs: 5000 });
              this.emitLog(
                sessionId,
                'warn',
                `Batas warmup/kirim per jam (${result.hourlyLimit}/jam) tercapai, menunda antrean sementara`
              );
            }
            if (typeof job.moveToDelayed === 'function' && token) {
              await job.moveToDelayed(Date.now() + targetDelay, token).catch(() => {});
              throw new DelayedError();
            }
            return { deferred: true };
          }
          return result;
        } catch (err) {
          if (err?.nonRetryable) {
            throw new UnrecoverableError(err.message);
          }
          throw err;
        } finally {
          this.activeBullControllers.delete(`${sessionId}:${jobId}`);
        }
      },
      {
        connection: workerConnection,
        concurrency: 1,
        lockDuration: Math.max(
          Number(process.env.BULLMQ_LOCK_DURATION_MS || 120000),
          (Number(process.env.SESSION_OUTBOUND_SEND_TIMEOUT_MS ?? 90000) || 90000) + 30000
        ),
      }
    );

    worker.on('error', (err) => {
      this.emitLog(sessionId, 'warn', `Worker error: ${err.message}`);
    });

    worker.on('completed', () => {
      this._scheduleStatsEmit(sessionId);
    });

    worker.on('failed', (job, err) => {
      if (!job) return;
      this._scheduleStatsEmit(sessionId);
      const isFinalAttempt =
        err instanceof UnrecoverableError ||
        err?.name === 'UnrecoverableError' ||
        job.attemptsMade >= (job.opts?.attempts || 1);
      if (isFinalAttempt && job.data?.logId && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
        try {
          const updated = db.updateMessageLogStatus(job.data.logId, {
            status: 'failed',
            error_message: err.message,
          });
          this.emitEvent('message:status', updated);
        } catch {
          // Ignore late DB write errors during teardown.
        }
      }
      if (isFinalAttempt) {
        this.emitLog(sessionId, 'error', `Gagal kirim ke ${job.data.to}: ${err.message}`);
        if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
          const sRow = db.getSessionById(sessionId);
          if (sRow) {
            WebhookService.dispatch(sRow, 'message.failed', {
              logId: job.data?.logId || null,
              to: job.data?.to || null,
              error: err.message,
              campaignId: job.data?.campaignId || null,
            }).catch(() => {});
          }
        }
      }
    });

    this.bullWorkers.set(sessionId, { worker, connection: workerConnection });
    return { queue, worker };
  }

  _ensureMemoryQueue(sessionId) {
    this._pinMode('memory');
    if (!this.memoryQueues.has(sessionId)) {
      const dbReady = typeof db.isDbOpen !== 'function' || db.isDbOpen();
      const sRow = dbReady && typeof db.getSessionById === 'function' ? db.getSessionById(sessionId) : null;
      const persistedManualPaused = Boolean(sRow?.queue_manual_paused);
      if (persistedManualPaused) {
        this.manualPaused.add(sessionId);
      } else if (sRow?.status && ['stopped', 'logged_out', 'auth_failed', 'error', 'hibernated'].includes(sRow.status)) {
        this.autoPauseReasons.set(sessionId, 'session_inactive');
      }
      const isInactive =
        !persistedManualPaused &&
        Boolean(sRow?.status && ['stopped', 'logged_out', 'auth_failed', 'error', 'hibernated'].includes(sRow.status));
      this.memoryQueues.set(sessionId, {
        items: [],
        delayedItems: [],
        delayedTimer: null,
        activeJob: null,
        completed: 0,
        failed: 0,
        running: false,
        paused: persistedManualPaused || this.manualPaused.has(sessionId) || isInactive,
        stopped: false,
        drainGeneration: 0,
        sleepController: null,
      });
    }
    return this.memoryQueues.get(sessionId);
  }

  _scheduleMemoryDelayedPump(sessionId, memQueue) {
    if (!memQueue || memQueue.stopped || !Array.isArray(memQueue.delayedItems) || memQueue.delayedItems.length === 0) {
      return;
    }
    if (memQueue.delayedTimer) {
      clearTimeout(memQueue.delayedTimer);
      memQueue.delayedTimer = null;
    }
    const nextReadyAt = memQueue.delayedItems.reduce(
      (min, entry) => Math.min(min, Number(entry.readyAt || Infinity)),
      Infinity
    );
    const waitMs = Math.max(1000, Number.isFinite(nextReadyAt) ? nextReadyAt - Date.now() : 60_000);
    const timer = setTimeout(() => {
      memQueue.delayedTimer = null;
      if (memQueue.stopped) return;
      const now = Date.now();
      const stillDelayed = [];
      for (const entry of memQueue.delayedItems) {
        if ((entry.job.drainGeneration || 0) !== (memQueue.drainGeneration || 0)) continue;
        if (entry.readyAt <= now + 500) {
          memQueue.items.push(entry.job);
        } else {
          stillDelayed.push(entry);
        }
      }
      memQueue.delayedItems = stillDelayed;
      if (stillDelayed.length > 0) {
        this._scheduleMemoryDelayedPump(sessionId, memQueue);
      }
      this._pumpMemoryQueue(sessionId);
    }, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    memQueue.delayedTimer = timer;
  }

  _maybeTriggerHibernatedWake(sessionId) {
    try {
      if (this.enqueueOnly) return;
      if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return;
      const sRow = typeof db.getSessionById === 'function' ? db.getSessionById(sessionId) : null;
      if (sRow && (sRow.status === 'hibernated' || sRow.is_hibernated) && (sRow.driver_type || 'wwebjs') !== 'cloud_api') {
        const SessionManager = require('./SessionManager');
        if (typeof SessionManager?.wakeSessionIfHibernated === 'function') {
          SessionManager.wakeSessionIfHibernated(sessionId).catch(() => {});
        }
      }
    } catch {
      // Ignore lazy wake errors during enqueue.
    }
  }

  async enqueue(sessionId, payload, options = {}) {
    this._maybeTriggerHibernatedWake(sessionId);
    if (this.getMode() === 'bullmq') {
      const { queue } = this._ensureBullQueue(sessionId);
      const job = await queue.add('send-message', payload, {
        attempts: options.attempts || Number(process.env.QUEUE_JOB_ATTEMPTS || 3),
      });
      if (payload.logId) {
        db.updateMessageLogStatus(payload.logId, { job_id: String(job.id) });
      }
      this.emitEvent('queue:updated', await this.getStats(sessionId));
      return { jobId: String(job.id), mode: 'bullmq' };
    }

    const memQueue = this._ensureMemoryQueue(sessionId);
    memQueue.stopped = false;
    this.memorySeq += 1;
    const jobId = `mem_${sessionId}_${Date.now()}_${this.memorySeq}`;

    if (payload.logId) {
      db.updateMessageLogStatus(payload.logId, { job_id: jobId });
    }

    memQueue.items.push({
      id: jobId,
      data: payload,
      attemptsMade: 0,
      maxAttempts: Number(options.attempts || process.env.QUEUE_JOB_ATTEMPTS || 3),
      drainGeneration: memQueue.drainGeneration || 0,
    });

    this._pumpMemoryQueue(sessionId);
    this._scheduleStatsEmit(sessionId, 40);
    return { jobId, mode: 'memory' };
  }

  async enqueueBulk(sessionId, payloads = [], options = {}) {
    if (!Array.isArray(payloads) || payloads.length === 0) return [];
    this._maybeTriggerHibernatedWake(sessionId);
    const attempts = Number(options.attempts || process.env.QUEUE_JOB_ATTEMPTS || 3);

    if (this.getMode() === 'bullmq') {
      const { queue } = this._ensureBullQueue(sessionId);
      const jobs = await queue.addBulk(
        payloads.map((payload) => ({
          name: 'send-message',
          data: payload,
          opts: { attempts: Number(payload.attempts || attempts) },
        }))
      );
      const jobUpdates = [];
      const results = payloads.map((payload, idx) => {
        const jobId = String(jobs[idx]?.id || '');
        if (payload.logId && jobId) {
          jobUpdates.push({ id: payload.logId, job_id: jobId });
        }
        return { jobId, mode: 'bullmq', to: payload.to, logId: payload.logId };
      });
      if (jobUpdates.length > 0) {
        db.updateMessageLogJobIdsBulk(jobUpdates);
      }
      this.emitEvent('queue:updated', await this.getStats(sessionId));
      return results;
    }

    const memQueue = this._ensureMemoryQueue(sessionId);
    memQueue.stopped = false;
    const baseTs = Date.now();
    const jobUpdates = [];
    const results = [];

    for (const payload of payloads) {
      this.memorySeq += 1;
      const jobId = `mem_${sessionId}_${baseTs}_${this.memorySeq}`;
      if (payload.logId) {
        jobUpdates.push({ id: payload.logId, job_id: jobId });
      }
      memQueue.items.push({
        id: jobId,
        data: payload,
        attemptsMade: 0,
        maxAttempts: Number(payload.attempts || attempts),
        drainGeneration: memQueue.drainGeneration || 0,
      });
      results.push({ jobId, mode: 'memory', to: payload.to, logId: payload.logId });
    }

    if (jobUpdates.length > 0 && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
      db.updateMessageLogJobIdsBulk(jobUpdates);
    }
    this._pumpMemoryQueue(sessionId);
    this._scheduleStatsEmit(sessionId, 40);
    return results;
  }

  _pumpMemoryQueue(sessionId) {
    const memQueue = this.memoryQueues.get(sessionId);
    if (!memQueue || memQueue.running || memQueue.stopped || memQueue.paused) return;

    memQueue.running = true;

    (async () => {
      try {
        while (memQueue.items.length > 0 && !memQueue.stopped && !memQueue.paused) {
          const job = memQueue.items.shift();
          if (!job || (job.drainGeneration || 0) !== (memQueue.drainGeneration || 0)) {
            continue;
          }

          memQueue.activeJob = job;
          job.sendingStarted = false;
          this._scheduleStatsEmit(sessionId, 50);

          let sent = false;
          let requeuedOnPause = false;

          while (!sent && !memQueue.stopped && !memQueue.paused) {
            if ((job.drainGeneration || 0) !== (memQueue.drainGeneration || 0)) {
              break;
            }
            const sleepController = createSleepController();
            memQueue.sleepController = sleepController;
            job.sendingStarted = false;
            job.attemptsMade += 1;

            try {
              const result = await this._executeJob(sessionId, job.data, job.id, {
                sleepController,
                isPaused: () => Boolean(memQueue.paused),
                isCancelled: () =>
                  Boolean(memQueue.stopped) ||
                  (job.drainGeneration || 0) !== (memQueue.drainGeneration || 0),
                onSendingStart: () => {
                  job.sendingStarted = true;
                },
              });

              if (result?.deferredUntilQuietEnd) {
                job.attemptsMade = Math.max(0, job.attemptsMade - 1);
                if (!memQueue.stopped && (job.drainGeneration || 0) === (memQueue.drainGeneration || 0)) {
                  const deferWaitMs = Math.max(5000, Number(result.delayMs || 60_000));
                  memQueue.delayedItems = Array.isArray(memQueue.delayedItems) ? memQueue.delayedItems : [];
                  memQueue.delayedItems.push({ job, readyAt: Date.now() + deferWaitMs });
                  this._scheduleMemoryDelayedPump(sessionId, memQueue);
                  this.emitLog(
                    sessionId,
                    'info',
                    `Pesan ke ${job.data?.to || '-'} ditunda hingga Jam Tenang berakhir (${result.quietEnd} WIB)`
                  );
                }
                break;
              }

              if (result?.deferredByHourlyCap) {
                job.attemptsMade = Math.max(0, job.attemptsMade - 1);
                if (!memQueue.stopped && (job.drainGeneration || 0) === (memQueue.drainGeneration || 0)) {
                  memQueue.items.unshift(job);
                  memQueue.paused = true;
                  requeuedOnPause = true;
                  this.autoPauseReasons.set(sessionId, 'hourly_cap');
                  this._scheduleQuietHoursAutoResume(sessionId, result.delayMs, { minWaitMs: 5000 });
                  this.emitLog(
                    sessionId,
                    'warn',
                    `Batas warmup/kirim per jam (${result.hourlyLimit}/jam) tercapai, menunda antrean sementara`
                  );
                }
                break;
              }

              if (result?.paused || (memQueue.paused && !job.sendingStarted)) {
                job.attemptsMade = Math.max(0, job.attemptsMade - 1);
                if (!memQueue.stopped && (job.drainGeneration || 0) === (memQueue.drainGeneration || 0)) {
                  memQueue.items.unshift(job);
                  requeuedOnPause = true;
                }
                break;
              }

              memQueue.completed += 1;
              sent = true;
            } catch (err) {
              if (memQueue.stopped || (job.drainGeneration || 0) !== (memQueue.drainGeneration || 0)) {
                break;
              }
              const nonRetryable = Boolean(err.nonRetryable);
              if (!nonRetryable && job.attemptsMade < job.maxAttempts && !memQueue.paused) {
                const retryWait = 1200 * job.attemptsMade;
                this.emitLog(
                  sessionId,
                  'warn',
                  `Percobaan ${job.attemptsMade}/${job.maxAttempts} gagal (${err.message}). Coba ulang dalam ${retryWait}ms`
                );
                job.sendingStarted = false;
                const retryController = createSleepController();
                memQueue.sleepController = retryController;
                const completedSleep = await retryController.wait(retryWait);
                if (!completedSleep) {
                  if (memQueue.paused && !memQueue.stopped && (job.drainGeneration || 0) === (memQueue.drainGeneration || 0)) {
                    job.attemptsMade = Math.max(0, job.attemptsMade - 1);
                    memQueue.items.unshift(job);
                    requeuedOnPause = true;
                  }
                  break;
                }
              } else {
                memQueue.failed += 1;
                if (job.data?.logId && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
                  try {
                    const updated = db.updateMessageLogStatus(job.data.logId, {
                      status: 'failed',
                      error_message: err.message,
                    });
                    this.emitEvent('message:status', updated);
                  } catch {
                    // Ignore late DB write errors during teardown.
                  }
                }
                this.emitLog(sessionId, 'error', `Gagal kirim ke ${job.data.to}: ${err.message}`);
                if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
                  const sRow = db.getSessionById(sessionId);
                  if (sRow) {
                    WebhookService.dispatch(sRow, 'message.failed', {
                      logId: job.data?.logId || null,
                      to: job.data?.to || null,
                      error: err.message,
                      campaignId: job.data?.campaignId || null,
                    }).catch(() => {});
                  }
                }
                break;
              }
            } finally {
              if (memQueue.sleepController === sleepController) {
                memQueue.sleepController = null;
              }
            }
          }

          memQueue.activeJob = null;
          memQueue.sleepController = null;
          this._scheduleStatsEmit(sessionId, 50);
          if (requeuedOnPause) break;
        }
      } finally {
        memQueue.running = false;
        memQueue.activeJob = null;
        memQueue.sleepController = null;
      }
    })();
  }

  async _applyAntiBanSpacing(sessionId, payload, sleepController = null) {
    const lastAt = this.lastSentAt.get(sessionId) || 0;
    if (lastAt === 0) return true;

    const sleeper = sleepController || createSleepController();
    const bounds = this.getDelayBounds(payload, sessionId);
    const targetDelay =
      typeof payload.delayMs === 'number' && payload.delayMs >= 0
        ? payload.delayMs
        : randomBetween(bounds.minDelayMs, bounds.maxDelayMs);

    const elapsed = Date.now() - lastAt;
    const waitMs = Math.max(0, targetDelay - elapsed);
    if (waitMs > 0) {
      this.emitLog(sessionId, 'info', `Jeda anti-ban ${waitMs}ms sebelum mengirim ke ${payload.to}`);
      const ok = await sleeper.wait(waitMs);
      if (!ok) return false;
    }

    const batchEvery = Number(db.getGatewaySetting('batch_cooldown_every', '0')) || 0;
    const batchCooldownMs = Number(db.getGatewaySetting('batch_cooldown_ms', '30000')) || 30000;
    const sentCount = this.sessionSentBatchCount.get(sessionId) || 0;
    if (
      typeof payload.delayMs !== 'number' &&
      batchEvery > 0 &&
      batchCooldownMs > 0 &&
      sentCount > 0 &&
      sentCount % batchEvery === 0
    ) {
      this.emitLog(
        sessionId,
        'info',
        `Istirahat batch ${batchCooldownMs}ms setelah ${sentCount} pesan berturut-turut`
      );
      const ok = await sleeper.wait(batchCooldownMs);
      if (!ok) return false;
    }

    return true;
  }

  async _executeJob(sessionId, payload, jobId, execOptions = {}) {
    if (typeof this.sender !== 'function') {
      const err = new Error('Message sender is not configured');
      err.nonRetryable = true;
      throw err;
    }

    const dbReady = typeof db.isDbOpen !== 'function' || db.isDbOpen();
    if (execOptions.isCancelled?.()) {
      const err = new Error('Dibatalkan dari antrean');
      err.nonRetryable = true;
      throw err;
    }

    const sessionRow = dbReady && typeof db.getSessionById === 'function' ? db.getSessionById(sessionId) : null;
    const sessionQuietOverride = sessionRow?.quiet_hours_respect_override;
    const respectQuiet =
      sessionQuietOverride !== null && sessionQuietOverride !== undefined
        ? Boolean(sessionQuietOverride)
        : payload.respectQuietHours === true;

    if (dbReady && respectQuiet && !payload.bypassQuietHours) {
      const quietEnabled = db.getGatewaySetting('quiet_hours_enabled', 'false') === 'true';
      if (quietEnabled) {
        const quietStart = db.getGatewaySetting('quiet_hours_start', '21:00');
        const quietEnd = db.getGatewaySetting('quiet_hours_end', '07:00');
        if (MessageComposer.isWithinQuietHours(quietStart, quietEnd)) {
          const delayMs = MessageComposer.getQuietHoursResumeDelayMs(quietStart, quietEnd);
          return { deferredUntilQuietEnd: true, quietStart, quietEnd, delayMs };
        }
      }
    }

    const hourlyLimit = Number(sessionRow?.hourly_limit || 0);
    if (
      dbReady &&
      hourlyLimit > 0 &&
      !payload.bypassHourlyLimit &&
      typeof db.countThisHourOutboundMessages === 'function'
    ) {
      const { count: usedHour, oldestCreatedAt } = db.countThisHourOutboundMessages(sessionId, {
        excludeLogId: payload.logId,
      });
      if (usedHour >= hourlyLimit) {
        let waitMs = 60_000;
        if (oldestCreatedAt) {
          const oldestMs = Date.parse(`${String(oldestCreatedAt).replace(' ', 'T')}Z`);
          if (Number.isFinite(oldestMs)) {
            waitMs = Math.max(5000, Math.min(3600_000, oldestMs + 3602_000 - Date.now()));
          }
        }
        return { deferredByHourlyCap: true, hourlyLimit, delayMs: waitMs };
      }
    }

    if (sessionRow?.queue_manual_paused || execOptions.isPaused?.()) {
      if (sessionRow?.queue_manual_paused) {
        this.manualPaused.add(sessionId);
      }
      return { paused: true };
    }

    const spacingCompleted = await this._applyAntiBanSpacing(
      sessionId,
      payload,
      execOptions.sleepController || null
    );
    if (!spacingCompleted) {
      if (execOptions.isPaused?.() && !execOptions.isCancelled?.()) {
        return { paused: true };
      }
      const err = new Error('Dibatalkan dari antrean');
      err.nonRetryable = true;
      throw err;
    }

    if (execOptions.isCancelled?.()) {
      const err = new Error('Dibatalkan dari antrean');
      err.nonRetryable = true;
      throw err;
    }
    if (execOptions.isPaused?.()) {
      return { paused: true };
    }

    if (dbReady && payload.logId) {
      const existing = typeof db.getMessageLogById === 'function' ? db.getMessageLogById(payload.logId) : null;
      if (existing && existing.status === 'failed') {
        const err = new Error(existing.error_message || 'Dibatalkan dari antrean');
        err.nonRetryable = true;
        throw err;
      }
      const processingLog = db.updateMessageLogStatus(payload.logId, {
        status: 'processing',
        job_id: jobId,
      });
      this.emitEvent('message:status', processingLog);
    }

    if (typeof execOptions.onSendingStart === 'function') {
      execOptions.onSendingStart();
    }

    if (
      sessionRow &&
      (sessionRow.status === 'hibernated' || sessionRow.is_hibernated) &&
      (sessionRow.driver_type || 'wwebjs') !== 'cloud_api'
    ) {
      const SessionManager = require('./SessionManager');
      if (typeof SessionManager?.wakeSessionIfHibernated === 'function') {
        await SessionManager.wakeSessionIfHibernated(sessionId);
      }
    }

    const sendTimeoutMs = Number(process.env.SESSION_OUTBOUND_SEND_TIMEOUT_MS ?? 90000);
    const sendAbort = typeof AbortController === 'function' ? new AbortController() : null;
    const senderPromise = this.sender(sessionId, {
      ...payload,
      _sessionRecord: sessionRow || undefined,
      _skipSessionTouch: true,
      ...(sendAbort ? { _abortSignal: sendAbort.signal } : {}),
    });
    let sendTimeoutTimer = null;
    const result =
      Number.isFinite(sendTimeoutMs) && sendTimeoutMs > 0
        ? await Promise.race([
            senderPromise,
            new Promise((_, reject) => {
              sendTimeoutTimer = setTimeout(() => {
                if (sendAbort) sendAbort.abort();
                reject(new Error(`Batas waktu pengiriman pesan melebihi ${Math.round(sendTimeoutMs / 1000)} detik`));
              }, sendTimeoutMs);
              if (typeof sendTimeoutTimer.unref === 'function') sendTimeoutTimer.unref();
            }),
          ]).finally(() => {
            if (sendTimeoutTimer) clearTimeout(sendTimeoutTimer);
          })
        : await senderPromise;
    this.lastSentAt.set(sessionId, Date.now());
    this.sessionSentBatchCount.set(sessionId, (this.sessionSentBatchCount.get(sessionId) || 0) + 1);

    const dbStillOpen = typeof db.isDbOpen !== 'function' || db.isDbOpen();
    if (dbStillOpen && payload.logId) {
      const sentLog = db.updateMessageLogStatus(payload.logId, {
        status: 'sent',
        error_message: null,
        wa_message_id: result?.waMessageId || null,
        ...(Array.isArray(result?.waMessageIds) ? { media_ids: result.waMessageIds } : {}),
      });
      this.emitEvent('message:status', sentLog);
    }

    if (dbStillOpen) {
      const updatedSession = db.incrementMessagesSent(sessionId);
      if (updatedSession) {
        this.emitSessionUpdated(updatedSession);
      }
      const hookSession = updatedSession || sessionRow;
      if (hookSession) {
        WebhookService.dispatch(hookSession, 'message.sent', {
          logId: payload.logId || null,
          to: result?.to || payload.to,
          waMessageId: result?.waMessageId || null,
          waMessageIds: result?.waMessageIds || [],
          campaignId: payload.campaignId || null,
        }).catch(() => {});
      }
    }

    this.emitLog(sessionId, 'success', `Pesan terkirim ke ${result?.to || payload.to}`);
    return result;
  }

  async pauseSessionQueue(sessionId, { auto = false, reason = null } = {}) {
    if (!auto) {
      this.manualPaused.add(sessionId);
      this.autoPauseReasons.delete(sessionId);
      if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
        db.setSessionManualPaused?.(sessionId, true);
      }
    } else {
      this.autoPauseReasons.set(sessionId, reason || 'disconnect');
    }
    this._clearQuietResumeTimer(sessionId);
    if (this.getMode() === 'bullmq') {
      const { queue } = this._ensureBullQueue(sessionId);
      await queue.pause();
      this.bullPaused.add(sessionId);
      for (const ctrl of this.activeBullControllers.values()) {
        if (ctrl.sessionId === sessionId && !ctrl.sendingStarted) {
          ctrl.pauseRequested = true;
          ctrl.sleepController.cancel();
        }
      }
    } else {
      const mq = this._ensureMemoryQueue(sessionId);
      mq.paused = true;
      if (mq.activeJob && !mq.activeJob.sendingStarted && mq.sleepController) {
        mq.sleepController.cancel();
      }
    }
    this.emitLog(sessionId, 'warn', auto ? 'Antrean sesi dijeda otomatis' : 'Antrean pengiriman sesi dijeda');
    const stats = await this.getStats(sessionId);
    this.emitEvent('queue:updated', stats);
    return stats;
  }

  async resumeSessionQueue(sessionId, { onlyIfAutoPaused = false } = {}) {
    if (onlyIfAutoPaused) {
      const persistedPaused =
        (typeof db.isDbOpen !== 'function' || db.isDbOpen()) &&
        typeof db.getSessionById === 'function' &&
        Boolean(db.getSessionById(sessionId)?.queue_manual_paused);
      const autoReason = this.autoPauseReasons.get(sessionId);
      if (
        this.manualPaused.has(sessionId) ||
        persistedPaused ||
        autoReason === 'quiet_hours' ||
        autoReason === 'hourly_cap'
      ) {
        if (persistedPaused) this.manualPaused.add(sessionId);
        return this.getStats(sessionId);
      }
    }
    this.autoPauseReasons.delete(sessionId);
    this.manualPaused.delete(sessionId);
    if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
      db.setSessionManualPaused?.(sessionId, false);
    }
    this._clearQuietResumeTimer(sessionId);
    if (this.getMode() === 'bullmq') {
      const { queue } = this._ensureBullQueue(sessionId);
      await queue.resume();
      this.bullPaused.delete(sessionId);
    } else {
      const mq = this._ensureMemoryQueue(sessionId);
      mq.paused = false;
      this._pumpMemoryQueue(sessionId);
    }
    this.emitLog(sessionId, 'info', 'Antrean pengiriman sesi dilanjutkan');
    const stats = await this.getStats(sessionId);
    this.emitEvent('queue:updated', stats);
    return stats;
  }

  async drainSessionQueue(sessionId) {
    let clearedCount = 0;
    this._clearQuietResumeTimer(sessionId);
    if (this.getMode() === 'bullmq') {
      const { queue } = this._ensureBullQueue(sessionId);
      const pendingJobs = await queue.getJobs(['waiting', 'delayed', 'paused']);
      clearedCount = pendingJobs.length;
      for (const ctrl of this.activeBullControllers.values()) {
        if (ctrl.sessionId === sessionId && !ctrl.sendingStarted) {
          ctrl.cancelRequested = true;
          ctrl.sleepController.cancel();
          clearedCount += 1;
        }
      }
      await queue.drain(true);
    } else {
      const mq = this._ensureMemoryQueue(sessionId);
      clearedCount = mq.items.length + (mq.delayedItems?.length || 0);
      mq.drainGeneration = (mq.drainGeneration || 0) + 1;
      if (mq.delayedTimer) {
        clearTimeout(mq.delayedTimer);
        mq.delayedTimer = null;
      }
      if (mq.activeJob && !mq.activeJob.sendingStarted) {
        clearedCount += 1;
        if (mq.sleepController) {
          mq.sleepController.cancel();
        }
      }
      mq.items = [];
      mq.delayedItems = [];
    }

    let affectedIds = [];
    if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
      try {
        const queuedRows = db
          .getDb()
          .prepare("SELECT id FROM message_logs WHERE session_id = ? AND status IN ('queued', 'processing')")
          .all(sessionId);
        affectedIds = queuedRows.map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
      } catch {}
    }
    const dbCleared = db.markSessionQueuedLogsFailed(sessionId, 'Dibatalkan dari antrean');
    if (affectedIds.length > 0 && dbCleared > 0) {
      if (affectedIds.length <= BATCH_INDIVIDUAL_EMIT_LIMIT && typeof db.getMessageLogsByIds === 'function') {
        const rows = db.getMessageLogsByIds(affectedIds);
        for (const r of rows) {
          this.emitEvent('message:status', r, { scope: 'session', sessionId });
        }
      } else {
        this.emitEvent(
          'message:batch_failed',
          {
            session_id: sessionId,
            count: dbCleared,
            logIds: affectedIds.slice(0, 50),
            status: 'failed',
            error_message: 'Dibatalkan dari antrean',
          },
          { scope: 'session', sessionId }
        );
      }
    }
    this.emitEvent('queue:drained', {
      session_id: sessionId,
      clearedCount: Math.max(clearedCount, dbCleared),
    });
    this.emitLog(
      sessionId,
      'warn',
      `Antrean dikosongkan (${Math.max(clearedCount, dbCleared)} pesan dibatalkan)`
    );
    const stats = await this.getStats(sessionId);
    this.emitEvent('queue:updated', stats);
    return { clearedCount: Math.max(clearedCount, dbCleared), stats };
  }

  async cancelQueuedJob(sessionId, logId, reason = 'Dibatalkan dari antrean') {
    const cleanLogId = Number(logId);
    if (!sessionId || !Number.isInteger(cleanLogId) || cleanLogId <= 0) {
      return { cancelled: false };
    }
    let removed = false;
    if (this.getMode() === 'bullmq') {
      const queue = this.bullQueues.get(sessionId);
      if (queue) {
        const logRow = typeof db.getMessageLogById === 'function' ? db.getMessageLogById(cleanLogId) : null;
        for (const ctrl of this.activeBullControllers.values()) {
          if (ctrl.sessionId === sessionId && !ctrl.sendingStarted) {
            if (logRow && String(logRow.job_id) === String(ctrl.jobId)) {
              ctrl.cancelRequested = true;
              ctrl.sleepController.cancel();
              removed = true;
            }
          }
        }
        if (!removed && logRow?.job_id && typeof queue.getJob === 'function') {
          const directJob = await queue.getJob(logRow.job_id).catch(() => null);
          if (directJob) {
            await directJob.remove().catch(() => {});
            removed = true;
          }
        }
        if (!removed) {
          const jobs = await queue.getJobs(['waiting', 'delayed', 'paused']);
          for (const j of jobs) {
            if (Number(j?.data?.logId) === cleanLogId) {
              await j.remove().catch(() => {});
              removed = true;
            }
          }
        }
      }
    } else {
      const mq = this.memoryQueues.get(sessionId);
      if (mq) {
        const before = mq.items.length + (mq.delayedItems?.length || 0);
        mq.items = mq.items.filter((it) => Number(it?.data?.logId) !== cleanLogId);
        if (Array.isArray(mq.delayedItems)) {
          mq.delayedItems = mq.delayedItems.filter((entry) => Number(entry?.job?.data?.logId) !== cleanLogId);
        }
        const after = mq.items.length + (mq.delayedItems?.length || 0);
        if (after < before) removed = true;
        if (
          mq.activeJob &&
          Number(mq.activeJob?.data?.logId) === cleanLogId &&
          !mq.activeJob.sendingStarted &&
          mq.sleepController
        ) {
          mq.activeJob.drainGeneration = -1;
          mq.sleepController.cancel();
          removed = true;
        }
      }
    }
    const dbUpdated = db.markLogListFailed([cleanLogId], reason);
    if (dbUpdated > 0 && typeof db.getMessageLogById === 'function') {
      const updatedRow = db.getMessageLogById(cleanLogId);
      if (updatedRow) {
        this.emitEvent('message:status', updatedRow, { scope: 'session', sessionId });
      }
    }
    const stats = await this.getStats(sessionId);
    this.emitEvent('queue:updated', stats);
    return { cancelled: removed || dbUpdated > 0, stats };
  }

  async cancelJobsForCampaign(sessionId, campaignId, reason = 'Campaign dihentikan operator') {
    const cleanId = Number(campaignId);
    if (!sessionId || !Number.isInteger(cleanId) || cleanId <= 0) return 0;
    const prefix = `campaign:${cleanId}`;
    let count = 0;

    if (this.getMode() === 'bullmq') {
      const queue = this.bullQueues.get(sessionId);
      if (queue) {
        for (const ctrl of this.activeBullControllers.values()) {
          if (
            ctrl.sessionId === sessionId &&
            !ctrl.sendingStarted &&
            Number(ctrl.payload?.campaignId) === cleanId
          ) {
            ctrl.cancelRequested = true;
            ctrl.sleepController.cancel();
            count += 1;
          }
        }
        const jobs = await queue.getJobs(['waiting', 'delayed', 'paused']);
        for (const j of jobs) {
          if (Number(j?.data?.campaignId) === cleanId) {
            await j.remove().catch(() => {});
            count += 1;
          }
        }
      }
    } else {
      const mq = this.memoryQueues.get(sessionId);
      if (mq) {
        const before = mq.items.length + (mq.delayedItems?.length || 0);
        mq.items = mq.items.filter((it) => Number(it?.data?.campaignId) !== cleanId);
        if (Array.isArray(mq.delayedItems)) {
          mq.delayedItems = mq.delayedItems.filter((entry) => Number(entry?.job?.data?.campaignId) !== cleanId);
        }
        count += before - (mq.items.length + (mq.delayedItems?.length || 0));
        if (
          mq.activeJob &&
          Number(mq.activeJob?.data?.campaignId) === cleanId &&
          !mq.activeJob.sendingStarted &&
          mq.sleepController
        ) {
          mq.activeJob.drainGeneration = -1;
          mq.sleepController.cancel();
          count += 1;
        }
      }
    }

    if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
      const conn = db.getDb();
      const rows = conn
        .prepare(
          `SELECT id FROM message_logs
           WHERE session_id = ? AND status IN ('queued', 'processing')
             AND (triggered_by = ? OR triggered_by LIKE ?)`
        )
        .all(sessionId, prefix, `${prefix}:%`);
      if (rows.length > 0) {
        const ids = rows.map((r) => r.id);
        db.markLogListFailed(ids, reason);
        count = Math.max(count, ids.length);
        if (ids.length <= BATCH_INDIVIDUAL_EMIT_LIMIT && typeof db.getMessageLogsByIds === 'function') {
          const failedRows = db.getMessageLogsByIds(ids);
          for (const fr of failedRows) {
            this.emitEvent('message:status', fr, { scope: 'session', sessionId });
          }
        } else {
          this.emitEvent(
            'message:batch_failed',
            {
              session_id: sessionId,
              count: ids.length,
              logIds: ids.slice(0, 50),
              status: 'failed',
              error_message: reason,
            },
            { scope: 'session', sessionId }
          );
        }
      }
    }

    const stats = await this.getStats(sessionId);
    this.emitEvent('queue:updated', stats);
    return count;
  }

  async removeSessionQueue(sessionId, { obliterate = false, reconcileMemoryReason = null } = {}) {
    this.lastSentAt.delete(sessionId);
    this.sessionSentBatchCount.delete(sessionId);
    this.bullPaused.delete(sessionId);
    this.manualPaused.delete(sessionId);
    this.autoPauseReasons.delete(sessionId);
    this._clearQuietResumeTimer(sessionId);
    for (const ctrl of this.activeBullControllers.values()) {
      if (ctrl.sessionId === sessionId) {
        ctrl.cancelRequested = true;
        ctrl.sleepController.cancel();
      }
    }

    const memQueue = this.memoryQueues.get(sessionId);
    if (memQueue) {
      const pendingLogIds = [];
      if (reconcileMemoryReason) {
        if (memQueue.activeJob?.data?.logId && !memQueue.activeJob.sendingStarted) {
          pendingLogIds.push(memQueue.activeJob.data.logId);
        }
        for (const item of memQueue.items || []) {
          if (item?.data?.logId) pendingLogIds.push(item.data.logId);
        }
        for (const entry of memQueue.delayedItems || []) {
          if (entry?.job?.data?.logId) pendingLogIds.push(entry.job.data.logId);
        }
      }
      memQueue.drainGeneration = (memQueue.drainGeneration || 0) + 1;
      memQueue.stopped = true;
      if (memQueue.delayedTimer) {
        clearTimeout(memQueue.delayedTimer);
        memQueue.delayedTimer = null;
      }
      if (memQueue.sleepController) {
        memQueue.sleepController.cancel();
        memQueue.sleepController = null;
      }
      memQueue.items = [];
      memQueue.delayedItems = [];
      this.memoryQueues.delete(sessionId);

      if (pendingLogIds.length > 0 && typeof db.isDbOpen === 'function' && db.isDbOpen()) {
        try {
          db.markLogListFailed(pendingLogIds, reconcileMemoryReason);
        } catch {
          // Ignore DB reconciliation errors during late teardown.
        }
      }
    }

    const workerBundle = this.bullWorkers.get(sessionId);
    if (workerBundle) {
      try {
        await workerBundle.worker.close();
      } catch {
        // Ignore teardown errors when Redis is already gone.
      }
      try {
        await workerBundle.connection.quit();
      } catch {
        workerBundle.connection.disconnect();
      }
      this.bullWorkers.delete(sessionId);
    }

    const queue = this.bullQueues.get(sessionId);
    if (queue) {
      if (obliterate && typeof queue.obliterate === 'function') {
        try {
          await queue.obliterate({ force: true });
        } catch {
          // Ignore obliterate errors when Redis is unreachable.
        }
      }
      try {
        await queue.close();
      } catch {
        // Ignore teardown errors.
      }
      this.bullQueues.delete(sessionId);
    }
  }

  async restoreKnownQueues(sessionIds = [], { pauseAutoForIds = [] } = {}) {
    if (this.getMode() !== 'bullmq') return;
    const pauseSet = new Set(pauseAutoForIds || []);
    for (const sid of sessionIds || []) {
      if (!sid) continue;
      const { queue } = this._ensureBullQueue(sid, { attachWorker: false });
      if (pauseSet.has(sid) || this.manualPaused.has(sid)) {
        await queue.pause().catch(() => {});
        this.bullPaused.add(sid);
      }
      this._ensureBullQueue(sid, { attachWorker: true });
    }
  }

  async getStats(targetSessionId = null) {
    const mode = this.getMode();
    const queues = {};
    const totals = { waiting: 0, active: 0, completed: 0, failed: 0, paused: 0 };

    if (mode === 'bullmq') {
      const entries = targetSessionId
        ? [[targetSessionId, this.bullQueues.get(targetSessionId)]].filter(([, q]) => Boolean(q))
        : Array.from(this.bullQueues.entries());

      for (const [sid, q] of entries) {
        try {
          const [counts, redisPaused] = await Promise.all([
            q.getJobCounts('waiting', 'paused', 'active', 'completed', 'failed', 'delayed'),
            typeof q.isPaused === 'function' ? q.isPaused().catch(() => this.bullPaused.has(sid)) : this.bullPaused.has(sid),
          ]);
          const paused = Boolean(redisPaused);
          if (paused) this.bullPaused.add(sid);
          else this.bullPaused.delete(sid);

          const waiting = (counts.waiting || 0) + (counts.paused || 0) + (counts.delayed || 0);
          const active = counts.active || 0;
          const completed = counts.completed || 0;
          const failed = counts.failed || 0;
          const pausedJobs = paused ? Math.max(counts.paused || 0, waiting) : counts.paused || 0;
          queues[sid] = {
            waiting,
            active,
            completed,
            failed,
            isProcessing: active > 0,
            paused,
          };
          totals.waiting += waiting;
          totals.active += active;
          totals.completed += completed;
          totals.failed += failed;
          totals.paused += pausedJobs;
        } catch {
          queues[sid] = { waiting: 0, active: 0, completed: 0, failed: 0, isProcessing: false };
        }
      }
    } else {
      const entries = targetSessionId
        ? [[targetSessionId, this.memoryQueues.get(targetSessionId)]].filter(([, q]) => Boolean(q))
        : Array.from(this.memoryQueues.entries());

      for (const [sid, mq] of entries) {
        const delayedCount = Array.isArray(mq.delayedItems) ? mq.delayedItems.length : 0;
        const waiting = mq.items.length + delayedCount;
        const active = mq.activeJob ? 1 : 0;
        const isPaused = Boolean(mq.paused);
        queues[sid] = {
          waiting,
          delayed: delayedCount,
          active,
          completed: mq.completed,
          failed: mq.failed,
          isProcessing: mq.running,
          paused: isPaused,
        };
        totals.waiting += waiting;
        totals.active += active;
        totals.completed += mq.completed;
        totals.failed += mq.failed;
        totals.paused += isPaused ? waiting : 0;
      }
    }

    return { mode, queues, totals };
  }

  async shutdown() {
    for (const sid of Array.from(this.memoryQueues.keys())) {
      await this.removeSessionQueue(sid, {
        reconcileMemoryReason: 'Antrean memori dihentikan saat server shutdown',
      });
    }
    // Gracefully close BullMQ workers without setting ctrl.cancelRequested=true so Redis jobs are preserved cleanly.
    for (const ctrl of this.activeBullControllers.values()) {
      if (!ctrl.sendingStarted) {
        ctrl.pauseRequested = true;
        ctrl.sleepController.cancel();
      }
    }
    for (const [sid, workerBundle] of Array.from(this.bullWorkers.entries())) {
      try {
        await Promise.race([
          workerBundle.worker.close(),
          new Promise((resolve) => setTimeout(resolve, 8000)),
        ]);
      } catch {}
      try {
        await Promise.race([
          workerBundle.connection.quit(),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch {
        workerBundle.connection.disconnect();
      }
      this.bullWorkers.delete(sid);
    }
    for (const [sid, queue] of Array.from(this.bullQueues.entries())) {
      try {
        await queue.close();
      } catch {}
      this.bullQueues.delete(sid);
    }
    for (const timer of this.quietResumeTimers.values()) {
      clearTimeout(timer);
    }
    this.quietResumeTimers.clear();
    for (const timer of this.statsEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.statsEmitTimers.clear();
    this.pinnedMode = null;
    this.activeBullControllers.clear();
    this.manualPaused.clear();
    this.sessionSentBatchCount.clear();
    this.lastSentAt.clear();

    if (this.bullSharedQueueConnection) {
      try {
        await this.bullSharedQueueConnection.quit();
      } catch {
        this.bullSharedQueueConnection.disconnect();
      }
      this.bullSharedQueueConnection = null;
    }
  }
}

module.exports = new QueueService();
module.exports.QueueService = QueueService;
module.exports.randomBetween = randomBetween;
