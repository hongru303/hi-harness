import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError, type DesktopDiagnosticReport, type RequestContext } from '@hh/contracts';
import { type DesktopDiagnosticReporter, redactDiagnostics } from '@hh/diagnostics';
import {
  listDirectEntries,
  readDirectRegularTextFile,
  removePrivateFile,
  writePrivateTextFile,
} from '@hh/fs';
import { createLogger } from '@hh/observability';

const day = 86_400_000;
const maxBytes = 5 * 1024 ** 2;
const budgetBytes = 50 * 1024 ** 2;
const maxMarkerBytes = 1_048_576;
const maxMarkerEntries = 2_000;
const maxReceipts = 1_000;
const markerFilename = 'damaged-receipts.json';
const receiptFilenamePattern = /^[0-9a-f]{64}\.json$/;
const reportId = z.string().regex(/^(?:[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/);
const kind = z.enum(['runtime_exit', 'native_crash', 'native_incident', 'performance_incident']);
const capturedAt = z.iso.datetime();
const reportSchema = z.strictObject({
  id: reportId,
  kind,
  capturedAt,
  deviceId: z.uuid(),
  formatVersion: z.literal(1),
  encoding: z.literal('json'),
  os: z.strictObject({
    release: z.string().max(200),
    arch: z.string().max(64),
    name: z.string().max(100).optional(),
    version: z.string().max(200).optional(),
  }),
  payload: z.record(z.string(), z.json()),
});
const previousUploadBudget = z.strictObject({
  day: z.number().int().nonnegative(),
  bytes: z.number().int().min(0).max(budgetBytes),
});
const submission = reportSchema.extend({
  delivery: z
    .strictObject({
      file: z.literal('delivered').optional(),
      notification: z.literal('attempted').optional(),
      previousUploadBudget: previousUploadBudget.optional(),
    })
    .optional(),
});
const contextSchema = z.object({
  scope: z.object({ tenantId: z.string(), accountId: z.string(), agentId: z.string() }),
  principalId: z.string(),
  requestId: z.string(),
  traceId: z.string(),
});
const receiptSchema = z.object({
  id: reportId,
  kind,
  capturedAt,
  deviceId: z.uuid(),
  context: contextSchema,
  detailed: z.boolean(),
  pendingBytes: z.number().int().nonnegative(),
  report: reportSchema.optional(),
  file: z.enum(['pending', 'delivered']),
  notification: z.enum(['pending', 'attempted', 'sent', 'failed', 'skipped']),
  attempts: z.number().int().nonnegative(),
  nextAttempt: z.number().nonnegative(),
  previousUploadBudget: previousUploadBudget.optional(),
  uploadDay: z.number().int(),
  uploadedBytes: z.number().int().nonnegative(),
});
type Receipt = z.infer<typeof receiptSchema>;

const damagedMarkerEntrySchema = z.strictObject({
  observedAt: z.number().finite().nonnegative(),
  observedDay: z.number().int().nonnegative(),
});
const damagedMarkerSchema = z.strictObject({
  version: z.literal(1),
  overflowed: z.literal(true).optional(),
  entries: z.record(z.string().regex(/^[0-9a-f]{64}$/), damagedMarkerEntrySchema),
});
type DamagedEntry = z.infer<typeof damagedMarkerEntrySchema>;

export interface DesktopDiagnosticReportsOptions {
  /** Clock source override for deterministic testing. */
  now?: () => number;
  /** Internal test hook invoked before reading a receipt entry during scan. */
  onBeforeReadEntry?: (key: string) => Promise<void> | void;
}

function keyOf({ context, deviceId, id }: Pick<Receipt, 'context' | 'deviceId' | 'id'>) {
  const { tenantId, accountId, agentId } = context.scope;
  return createHash('sha256')
    .update(JSON.stringify([tenantId, accountId, agentId, context.principalId, deviceId, id]))
    .digest('hex');
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : 'Unknown';
}

function isPermanentFileInvalidity(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!(error instanceof Error)) return false;
  if ('code' in error && (error as NodeJS.ErrnoException).code) return false;
  return (
    error.message === 'Configuration must be a regular file within size limit' ||
    error.message === 'Configuration exceeds size limit'
  );
}

function mergeDamagedEntry(
  existing: DamagedEntry | undefined,
  incoming: DamagedEntry,
): DamagedEntry {
  if (!existing) return incoming;
  return {
    observedAt: Math.min(existing.observedAt, incoming.observedAt),
    observedDay: Math.max(existing.observedDay, incoming.observedDay),
  };
}

function carriesTodayBudget(entry: Receipt, currentDay: number): boolean {
  return entry.uploadDay === currentDay || entry.previousUploadBudget?.day === currentDay;
}

export async function createDesktopDiagnosticReports(
  directory: string,
  reporter: DesktopDiagnosticReporter,
  options: DesktopDiagnosticReportsOptions = {},
) {
  const entries = new Map<string, Receipt>();
  let damaged = new Map<string, DamagedEntry>();
  let stickyDamaged = new Map<string, DamagedEntry>();
  const log = createLogger('desktop-diagnostic-reports');
  const now = options.now ?? (() => Date.now());
  const path = (key: string) => join(directory, key + '.json');
  const markerPath = join(directory, markerFilename);
  const today = () => Math.floor(now() / day);

  /**
   * Retention rules aligned with deliver() and accept() (7d idempotency window):
   * keep receipts for 7 days and never expire entries carrying today's upload budget.
   */
  const expired = (entry: Receipt) => {
    const currentNow = now();
    const currentDay = Math.floor(currentNow / day);
    if (carriesTodayBudget(entry, currentDay)) return false;
    return Date.parse(entry.capturedAt) < currentNow - 7 * day;
  };

  const hasIndeterminateTodayBudget = (currentDay = today()) => {
    for (const entry of damaged.values()) {
      if (entry.observedDay >= currentDay) return true;
    }
    for (const entry of stickyDamaged.values()) {
      if (entry.observedDay >= currentDay) return true;
    }
    return false;
  };

  let stopped = false;
  let loadState: 'loading' | 'ready' | 'failed' = 'loading';
  let loadingPromise: Promise<void> | undefined;
  let writing = Promise.resolve();
  const activeAccepts = new Set<Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let loadRetryAttempts = 0;

  function serialized<T>(operation: () => Promise<T>) {
    const next = writing.then(operation);
    writing = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async function save(key: string, entry: Receipt) {
    if (entry.file === 'delivered' && entry.notification !== 'pending') {
      delete entry.report;
      entry.pendingBytes = 0;
    }
    await writePrivateTextFile(path(key), JSON.stringify(entry));
    entries.set(key, entry);
  }
  function update(key: string, change: (entry: Receipt) => void) {
    return serialized(async () => {
      const previous = entries.get(key);
      if (!previous) return;
      const entry = { ...previous };
      change(entry);
      await save(key, entry);
    });
  }

  async function deliverFile(key: string, entry: Receipt, report: DesktopDiagnosticReport) {
    if (entry.file !== 'pending' || entry.nextAttempt > now()) return;
    const bytes = entry.pendingBytes;
    const uploadDay = today();
    if (hasIndeterminateTodayBudget(uploadDay)) {
      log.warn('diagnostics.upload_budget_indeterminate');
      return;
    }
    let used = 0;
    let previousBytes = 0;
    for (const receipt of entries.values()) {
      if (receipt.deviceId !== entry.deviceId) continue;
      if (receipt.uploadDay === uploadDay) used += receipt.uploadedBytes;
      // 同一个旧日预算可能随多个报告或重交到达，每台设备只取一次最大值。
      if (receipt.previousUploadBudget?.day === uploadDay)
        previousBytes = Math.max(previousBytes, receipt.previousUploadBudget.bytes);
    }
    if (previousBytes + used + bytes > budgetBytes) return;
    try {
      await reporter.upload(entry.context, report);
    } catch {
      // 文件 hook 采用固定的幂等对象键，退避后可以重复写入同一版本。
      log.warn('diagnostics.file_delivery_deferred');
      await update(key, (current) => {
        if (current.detailed !== entry.detailed) return;
        current.attempts++;
        current.nextAttempt =
          now() +
          Math.min(1_800_000, 30_000 * 2 ** Math.min(current.attempts, 6)) +
          Math.floor(Math.random() * 5000);
      });
      return;
    }
    await update(key, (current) => {
      current.uploadedBytes = (current.uploadDay === today() ? current.uploadedBytes : 0) + bytes;
      current.uploadDay = today();
      if (current.detailed === entry.detailed) current.file = 'delivered';
    });
  }
  async function deliverNotification(key: string, entry: Receipt, report: DesktopDiagnosticReport) {
    if (entry.notification !== 'pending' || !reporter.prepareNotification) return;
    let send: (() => Promise<boolean>) | null | undefined;
    try {
      send = await reporter.prepareNotification(entry.context, report);
    } catch {
      log.warn('diagnostics.notification_identity_unavailable');
    }
    if (send === null) {
      await update(key, (current) => {
        if (current.notification === 'pending') current.notification = 'skipped';
      });
      return;
    }
    if (!send) return;
    const claimed = await serialized(async () => {
      const current = entries.get(key);
      if (!current || current.notification !== 'pending') return false;
      await save(key, { ...current, notification: 'attempted' });
      return true;
    });
    if (!claimed) return;
    let sent = false;
    try {
      sent = await send();
    } catch {
      log.warn('diagnostics.notification_delivery_failed');
    }
    await update(key, (current) => {
      current.notification = sent ? 'sent' : 'failed';
    });
  }
  async function deliver(send: typeof deliverFile) {
    for (const [key] of entries) {
      if (stopped) return;
      const entry = entries.get(key);
      if (!entry) continue;
      if (entry.report && Date.parse(entry.capturedAt) >= now() - 7 * day)
        await send(key, entry, entry.report);
    }
  }

  // 文件写入与通知各自串行；上传阻塞、退避和当日配额不阻塞其他报告的通知。
  const lanes = [deliverFile, deliverNotification].map((send) => {
    let running: Promise<void> | undefined;
    return {
      pump() {
        if (stopped || running) return;
        running = deliver(send)
          .catch(() => log.warn('diagnostics.delivery_deferred'))
          .finally(() => {
            running = undefined;
          });
      },
      drain: () => running,
    };
  });
  const pump = () => {
    for (const lane of lanes) lane.pump();
  };

  function clearRetryTimer() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function startLoad(): Promise<void> {
    clearRetryTimer();
    loadState = 'loading';
    const promise = loadExisting();
    loadingPromise = promise;
    return promise;
  }

  function scheduleLoadRetry() {
    if (stopped || loadState !== 'failed' || retryTimer !== undefined) return;
    const delay = Math.min(300_000, 30_000 * 2 ** Math.min(loadRetryAttempts, 4));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped || loadState !== 'failed') return;
      loadRetryAttempts = Math.min(loadRetryAttempts + 1, 4);
      void startLoad().catch(() => {});
    }, delay);
    retryTimer.unref();
  }

  async function loadExisting(): Promise<void> {
    clearRetryTimer();
    loadState = 'loading';
    if (stopped) {
      loadState = 'failed';
      return;
    }
    try {
      const nextEntries = new Map<string, Receipt>();
      const stagedExpired = new Map<string, Receipt>();
      const nextDamaged = new Map<string, DamagedEntry>(stickyDamaged);
      const persisted = new Map<string, DamagedEntry>();
      const observedOnDisk = new Set<string>();
      const validOnDisk = new Set<string>();

      // Step A: Load durable damaged/vanished receipt marker.
      let markerResult: Awaited<ReturnType<typeof readDirectRegularTextFile>>;
      try {
        markerResult = await readDirectRegularTextFile(markerPath, { maxBytes: maxMarkerBytes });
      } catch (error) {
        if (isPermanentFileInvalidity(error)) {
          log.warn('diagnostics.damaged_marker_corrupt');
        } else {
          log.warn('diagnostics.receipt_read_unavailable', { errorType: errorType(error) });
        }
        loadState = 'failed';
        return;
      }
      if (markerResult.status === 'not_regular') {
        log.warn('diagnostics.damaged_marker_corrupt');
        loadState = 'failed';
        return;
      }
      if (markerResult.status === 'ok') {
        let parsed: z.infer<typeof damagedMarkerSchema>;
        try {
          parsed = damagedMarkerSchema.parse(JSON.parse(markerResult.text));
        } catch {
          log.warn('diagnostics.damaged_marker_corrupt');
          loadState = 'failed';
          return;
        }
        if (parsed.overflowed) {
          log.warn('diagnostics.damaged_marker_capacity_exceeded', {
            count: Object.keys(parsed.entries).length,
          });
          loadState = 'failed';
          return;
        }
        for (const [key, entry] of Object.entries(parsed.entries)) {
          persisted.set(key, entry);
          const merged = mergeDamagedEntry(nextDamaged.get(key), entry);
          nextDamaged.set(key, merged);
          stickyDamaged.set(key, mergeDamagedEntry(stickyDamaged.get(key), merged));
        }
      }

      // Step B: List all direct entries (preserving symlinks/directories/FIFOs for classification).
      let directEntries: string[];
      try {
        directEntries = await listDirectEntries(directory);
      } catch (error) {
        log.warn('diagnostics.receipt_directory_unavailable', { errorType: errorType(error) });
        loadState = 'failed';
        return;
      }
      const matchingFiles = directEntries.filter((name) => receiptFilenamePattern.test(name));

      // Step C: Process receipts via bounded 16-worker pool and converge before flushing marker.
      const workerCount = Math.min(16, matchingFiles.length);
      let nextIndex = 0;
      let transientError = false;

      const recordDamaged = (key: string) => {
        const existing = nextDamaged.get(key) ?? stickyDamaged.get(key);
        if (existing) {
          nextDamaged.set(key, existing);
          stickyDamaged.set(key, existing);
        } else {
          const observed: DamagedEntry = { observedAt: now(), observedDay: today() };
          nextDamaged.set(key, observed);
          stickyDamaged.set(key, observed);
        }
        log.warn('diagnostics.receipt_unreadable');
      };

      const workers = Array.from({ length: workerCount }, async () => {
        while (!stopped && !transientError && nextIndex < matchingFiles.length) {
          const name = matchingFiles[nextIndex++]!;
          const key = name.slice(0, -5);
          try {
            await options.onBeforeReadEntry?.(key);
          } catch (error) {
            transientError = true;
            log.warn('diagnostics.receipt_read_unavailable', { errorType: errorType(error) });
            return;
          }
          let direct: Awaited<ReturnType<typeof readDirectRegularTextFile>>;
          try {
            direct = await readDirectRegularTextFile(path(key), { maxBytes: maxBytes + 16_384 });
          } catch (error) {
            if (isPermanentFileInvalidity(error)) {
              observedOnDisk.add(key);
              recordDamaged(key);
              continue;
            }
            transientError = true;
            log.warn('diagnostics.receipt_read_unavailable', { errorType: errorType(error) });
            return;
          }
          if (direct.status === 'missing') {
            recordDamaged(key);
            continue;
          }
          if (direct.status === 'not_regular') {
            observedOnDisk.add(key);
            recordDamaged(key);
            continue;
          }
          try {
            const entry = receiptSchema.parse(JSON.parse(direct.text));
            if (
              keyOf(entry) !== key ||
              (entry.report &&
                (entry.report.id !== entry.id ||
                  entry.report.deviceId !== entry.deviceId ||
                  entry.report.kind !== entry.kind ||
                  entry.report.capturedAt !== entry.capturedAt))
            ) {
              throw new Error('invalid_diagnostic_receipt');
            }
            validOnDisk.add(key);
            if (expired(entry)) stagedExpired.set(key, entry);
            else nextEntries.set(key, entry);
          } catch {
            // 保留受损回执以便处理，避免因无法判断已发送状态而重复交付。
            observedOnDisk.add(key);
            recordDamaged(key);
          }
        }
      });

      await Promise.all(workers);

      // Step D: Compute activeDamaged and flush marker once after all workers converge.
      const currentDay = today();
      const currentNow = now();
      const shouldKeepMarker = (key: string, entry: DamagedEntry) => {
        if (transientError || stopped) return true;
        if (validOnDisk.has(key)) return false;
        return (
          observedOnDisk.has(key) ||
          entry.observedDay >= currentDay ||
          entry.observedAt >= currentNow - 7 * day
        );
      };

      const activeDamaged = new Map<string, DamagedEntry>();
      for (const [key, entry] of nextDamaged) {
        if (shouldKeepMarker(key, entry)) {
          activeDamaged.set(key, entry);
        }
      }

      const flushMarkerIfNeeded = async (): Promise<'ok' | 'overflowed' | 'write_failed'> => {
        if (activeDamaged.size > maxMarkerEntries) {
          log.warn('diagnostics.damaged_marker_capacity_exceeded', { count: activeDamaged.size });
          // Narrowed OS boundary: if the directory is unwritable when overflow occurs and the
          // process crashes before the 45-byte sentinel can be written, stickyDamaged keeps all
          // in-process retries failed until remediated; cross-restart durability starts once written.
          try {
            await writePrivateTextFile(
              markerPath,
              JSON.stringify({ version: 1, overflowed: true, entries: {} }),
            );
          } catch (error) {
            log.warn('diagnostics.damaged_marker_write_failed', { errorType: errorType(error) });
          }
          return 'overflowed';
        }
        const needsFlush =
          activeDamaged.size !== persisted.size ||
          [...activeDamaged.entries()].some(([key, entry]) => {
            const stored = persisted.get(key);
            return (
              !stored ||
              stored.observedDay !== entry.observedDay ||
              stored.observedAt !== entry.observedAt
            );
          });
        if (!needsFlush) return 'ok';
        try {
          if (activeDamaged.size === 0) {
            await removePrivateFile(markerPath);
          } else {
            await writePrivateTextFile(
              markerPath,
              JSON.stringify({
                version: 1,
                entries: Object.fromEntries(activeDamaged),
              }),
            );
          }
          return 'ok';
        } catch (error) {
          log.warn('diagnostics.damaged_marker_write_failed', { errorType: errorType(error) });
          return 'write_failed';
        }
      };

      const flushStatus = await flushMarkerIfNeeded();
      if (transientError || stopped || flushStatus !== 'ok') {
        loadState = 'failed';
        return;
      }

      // Step E: Unlink expired regular receipts (never damaged files) and commit ready state atomically.
      for (const [key, entry] of stagedExpired) {
        if (stopped) {
          loadState = 'failed';
          return;
        }
        try {
          await removePrivateFile(path(key));
        } catch (error) {
          log.warn('diagnostics.cleanup_deferred', { errorType: errorType(error) });
          nextEntries.set(key, entry);
        }
      }
      if (stopped) {
        loadState = 'failed';
        return;
      }

      stickyDamaged = new Map(activeDamaged);
      damaged = new Map(activeDamaged);
      entries.clear();
      for (const [key, entry] of nextEntries) {
        entries.set(key, entry);
      }
      loadRetryAttempts = 0;
      loadState = 'ready';

      if (!stopped) {
        timer = setInterval(() => {
          void serialized(async () => {
            if (stopped) return;
            for (const [key, entry] of entries) {
              if (expired(entry)) {
                try {
                  await removePrivateFile(path(key));
                  entries.delete(key);
                } catch (error) {
                  log.warn('diagnostics.cleanup_deferred', { errorType: errorType(error) });
                }
              }
            }
          }).catch(() => log.warn('diagnostics.cleanup_deferred'));
          pump();
        }, 30_000);
        timer.unref();
        pump();
      }
    } catch (error) {
      log.warn('diagnostics.receipt_load_failed', { errorType: errorType(error) });
      loadState = 'failed';
    } finally {
      if (loadState === 'failed' && !stopped) {
        scheduleLoadRetry();
      }
    }
  }

  async function ensureLoaded(): Promise<void> {
    if (stopped) throw new ApplicationError('unavailable', 'Diagnostic service closed');
    if (loadState === 'ready') return;
    if (loadState === 'loading') {
      await loadingPromise;
    } else if (loadState === 'failed' && !stopped) {
      await startLoad();
    }
    if (stopped) throw new ApplicationError('unavailable', 'Diagnostic service closed');
    if ((loadState as 'loading' | 'ready' | 'failed') !== 'ready')
      throw new ApplicationError('unavailable', 'Diagnostic receipt store unavailable');
  }

  void startLoad().catch(() => {});

  return {
    async accept(context: RequestContext, input: unknown) {
      const parsed = submission.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid desktop diagnostic report');
      const { delivery, ...report } = parsed.data;
      const at = Date.parse(report.capturedAt);
      if (at < now() - 7 * day || at > now() + 60_000)
        throw new ApplicationError('invalid_request', 'Diagnostic date outside retention period');
      if (
        report.kind === 'native_incident' &&
        delivery?.file !== 'delivered' &&
        !['renderer_crash', 'web_content_process_terminated'].includes(String(report.payload.code))
      )
        throw new ApplicationError('invalid_request', 'Invalid native incident');
      report.payload = redactDiagnostics(report.payload) as typeof report.payload;
      const bytes = Buffer.byteLength(JSON.stringify(report));
      if (bytes > maxBytes) throw new ApplicationError('too_large', 'Diagnostic report too large');
      const key = keyOf({ ...report, context });
      const detailed = Boolean(report.payload.nodeReport || report.payload.crash);
      if (stopped) throw new ApplicationError('unavailable', 'Diagnostic service closed');

      const run = (async () => {
        await ensureLoaded();
        if (stopped) throw new ApplicationError('unavailable', 'Diagnostic service closed');
        await serialized(async () => {
          if (stopped) throw new ApplicationError('unavailable', 'Diagnostic service closed');
          if (damaged.has(key))
            throw new ApplicationError('unavailable', 'Diagnostic receipt unavailable');
          const old = entries.get(key);
          if (old && (old.kind !== report.kind || old.capturedAt !== report.capturedAt))
            throw new ApplicationError('conflict', 'Diagnostic identity changed');
          const upgrade = Boolean(old && !old.detailed && detailed);
          const notification =
            delivery?.notification === 'attempted' && old?.notification === 'pending'
              ? 'attempted'
              : (old?.notification ??
                delivery?.notification ??
                (reporter.prepareNotification ? 'pending' : 'skipped'));
          const budget = delivery?.previousUploadBudget;
          const oldBudget = old?.previousUploadBudget;
          const currentDay = today();
          const baseline =
            budget?.day === currentDay &&
            (!oldBudget || oldBudget.day !== budget.day || oldBudget.bytes < budget.bytes)
              ? budget
              : oldBudget;
          if (old && !upgrade) {
            const file =
              delivery?.file === 'delivered' && detailed === old.detailed ? 'delivered' : old.file;
            if (file !== old.file || notification !== old.notification || baseline !== oldBudget)
              await save(key, { ...old, file, notification, previousUploadBudget: baseline });
            return;
          }
          const sweepExpired = async () => {
            for (const [id, item] of entries) {
              if (!expired(item)) continue;
              try {
                await removePrivateFile(path(id));
                entries.delete(id);
              } catch (error) {
                log.warn('diagnostics.cleanup_deferred', { errorType: errorType(error) });
              }
            }
          };
          if (!old && entries.size >= maxReceipts) {
            await sweepExpired();
            if (entries.size >= maxReceipts)
              throw new ApplicationError('rate_limited', 'Diagnostic receipt capacity reached');
          }
          const file = delivery?.file ?? 'pending';
          let pendingBytes = bytes;
          for (const [id, item] of entries) if (id !== key) pendingBytes += item.pendingBytes;
          if (pendingBytes > budgetBytes && !old) {
            await sweepExpired();
            pendingBytes = bytes;
            for (const [id, item] of entries) if (id !== key) pendingBytes += item.pendingBytes;
          }
          if (pendingBytes > budgetBytes)
            throw new ApplicationError('rate_limited', 'Diagnostic queue capacity reached');
          await save(key, {
            id: report.id,
            deviceId: report.deviceId,
            kind: report.kind,
            capturedAt: report.capturedAt,
            context,
            detailed,
            file,
            notification,
            report,
            pendingBytes: bytes,
            attempts: 0,
            nextAttempt: 0,
            uploadedBytes: old?.uploadedBytes ?? 0,
            previousUploadBudget: baseline,
            uploadDay: old?.uploadDay ?? -1,
          });
        });
        if (!stopped) setImmediate(pump);
        return { reportId: report.id };
      })();

      activeAccepts.add(run);
      try {
        return await run;
      } finally {
        activeAccepts.delete(run);
      }
    },
    async close() {
      stopped = true;
      clearRetryTimer();
      clearInterval(timer);
      await loadingPromise?.catch(() => {});
      await Promise.allSettled([...activeAccepts]);
      await Promise.all(lanes.map((lane) => lane.drain()));
      await writing;
    },
  };
}
