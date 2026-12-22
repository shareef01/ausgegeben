/**
 * Ships buffered error reports to an endpoint you own.
 *
 * No third-party SDK and no vendor: the transport is a plain POST, so the receiver
 * can be a Cloud Function, a log collector, or anything else that accepts JSON.
 * The endpoint stays opt-in via VITE_ERROR_REPORT_URL and outside Firebase's
 * billing/storage failure domain. With the
 * variable unset (the default, including every local build) nothing is sent and
 * errors remain console-only.
 *
 * If the endpoint lives on another origin, add it to `connect-src` in the
 * firebase.json CSP — the default policy allows same-origin only.
 */
import {
  installGlobalErrorHandlers,
  reportError,
  setErrorBuffering,
  setErrorSink,
  type AppErrorReport,
  type DiagnosticContext,
} from '@/services/errorReporter';
import { readErrorReportingEnabled } from '@/services/errorReportPreference';
import { getBackendAppCheckToken } from '@/services/firebase';

/**
 * A crash loop can fire the same error hundreds of times a second. Cap both total
 * sends and repeats of an identical error so a broken render cannot turn into a
 * self-inflicted flood against the endpoint.
 */
const MAX_SENDS_PER_SESSION = 10;

const ERROR_NAMES = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'URIError', 'AggregateError', 'AbortError', 'FirebaseError',
]);
const DIAGNOSTIC_STAGES = new Set(['bootstrapTheme', 'reloadWithoutCache', 'installConfiguredErrorSink']);
const CLOUD_FAILURE_CODES = new Set([
  'aborted', 'cancelled', 'deadline-exceeded', 'failed-precondition', 'internal',
  'permission-denied', 'resource-exhausted', 'unauthenticated', 'unavailable',
]);

function sanitizeContext(raw?: DiagnosticContext): DiagnosticContext | undefined {
  const out: DiagnosticContext = {};
  if (raw?.during && DIAGNOSTIC_STAGES.has(raw.during)) out.during = raw.during;
  for (const key of ['line', 'column'] as const) {
    const value = raw?.[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function classifyError(error: unknown): ErrorSinkPayload['error'] {
  if (!(error instanceof Error)) return { name: 'NonError', message: 'Unexpected failure' };
  const name = ERROR_NAMES.has(error.name) ? error.name : 'Error';
  const code = name === 'FirebaseError' ? (error as Error & { code?: string }).code : undefined;
  return { name, message: typeof code === 'string' && CLOUD_FAILURE_CODES.has(code) ? code : 'Application error' };
}

export interface ErrorSinkPayload {
  source: AppErrorReport['source'];
  at: number;
  error: { name: string; message: string };
  context?: DiagnosticContext;
  release: string;
}

export function buildPayload(report: AppErrorReport): ErrorSinkPayload {
  // Exception messages, stacks and URLs may contain financial data or other identifiers.
  return {
    source: report.source,
    at: report.at,
    error: classifyError(report.error),
    context: sanitizeContext(report.context),
    release: import.meta.env.MODE,
  };
}

/** Authenticated delivery. sendBeacon cannot attach App Check, so keepalive fetch is used. */
async function post(url: string, payload: ErrorSinkPayload): Promise<boolean> {
  try {
    const token = await getBackendAppCheckToken();
    if (!token) return false;
    await fetch(url, {
      method: 'POST',
      body: JSON.stringify(payload),
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        'X-Firebase-AppCheck': token,
      },
    });
    return true;
  } catch {
    // Never let delivery problems surface as new errors.
    return false;
  }
}

export function createEndpointSink(url: string): (report: AppErrorReport) => void {
  let sent = 0;
  const seen = new Set<string>();

  return (report) => {
    if (sent >= MAX_SENDS_PER_SESSION) return;
    const payload = buildPayload(report);
    const fingerprint = JSON.stringify([payload.source, payload.error, payload.context]);
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    sent += 1;
    void post(url, payload).then((delivered) => {
      // Do not permanently burn the deduplication slot or session cap when App Check
      // transiently returned no token before initialization finished.
      if (!delivered) {
        seen.delete(fingerprint);
        sent = Math.max(0, sent - 1);
      }
    });
  };
}

/**
 * Attaches the endpoint sink when one is configured. Returns whether it did, so
 * callers (and tests) can tell "no endpoint" from "endpoint attached".
 */
export function installConfiguredErrorSink(): boolean {
  const url = import.meta.env.VITE_ERROR_REPORT_URL?.trim();
  if (!url || !readErrorReportingEnabled()) return false;
  try {
    setErrorSink(createEndpointSink(url));
    return true;
  } catch (error) {
    reportError('manual', error, { during: 'installConfiguredErrorSink' });
    return false;
  }
}

/** Apply the local opt-out toggle and attach or detach the endpoint sink. */
export function applyErrorReportingPreference(enabled: boolean): void {
  // Order matters on disable: drop the sink first so nothing in flight can emit, then
  // clear the replay buffer. Leaving the buffer intact turned the opt-out into a delay —
  // every error captured while it was off shipped the moment it was switched back on.
  setErrorBuffering(enabled);
  if (!enabled) {
    setErrorSink(null);
    return;
  }
  installConfiguredErrorSink();
}

/**
 * Startup wiring (PRIV-1): apply the persisted reporting preference BEFORE anything can
 * enter the replay buffer, then install the global handlers, then attach the configured
 * sink. Buffering defaults to enabled, so a user with a persisted opt-out used to
 * accumulate startup errors in the pending buffer until they enabled reporting — at
 * which point those pre-enable errors were replayed to the endpoint. An opt-out that
 * defers transmission rather than suppressing it is not an opt-out.
 *
 * Returns the handlers' uninstall function so tests (or a future re-bootstrap) can
 * detach them again.
 */
export function installStartupErrorHandling(target?: EventTarget): () => void {
  applyErrorReportingPreference(readErrorReportingEnabled());
  // Branch rather than pass `target` through: an explicit undefined would evaluate the
  // `window` default parameter, which does not exist in the node test environment.
  return target ? installGlobalErrorHandlers(target) : installGlobalErrorHandlers();
}
