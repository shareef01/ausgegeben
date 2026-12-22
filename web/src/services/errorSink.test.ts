import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyErrorReportingPreference,
  buildPayload,
  createEndpointSink,
  installConfiguredErrorSink,
  installStartupErrorHandling,
} from '@/services/errorSink';
import { writeErrorReportingEnabled } from '@/services/errorReportPreference';
import {
  getRecentErrors,
  reportError,
  resetErrorReporter,
  setErrorSink,
  type AppErrorReport,
} from '@/services/errorReporter';
import { getBackendAppCheckToken } from '@/services/firebase';

vi.mock('@/services/firebase', () => ({
  getBackendAppCheckToken: vi.fn(async () => 'valid-app-check-token'),
}));

const URL_UNDER_TEST = 'https://example.test/report';

function report(overrides: Partial<AppErrorReport> = {}): AppErrorReport {
  return { source: 'render', error: new Error('boom'), at: 1_700_000_000_000, ...overrides };
}

describe('errorSink', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { userAgent: 'test-agent' });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))));
  });

  afterEach(() => {
    writeErrorReportingEnabled(true);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends a fixed classification while omitting unstructured error details', () => {
    const payload = buildPayload(report());
    expect(payload.error).toEqual({ name: 'Error', message: 'Application error' });
    expect(payload.source).toBe('render');
    expect(buildPayload(report({ error: 'synthetic thrown text' })).error).toEqual({
      name: 'NonError', message: 'Unexpected failure',
    });
  });

  it('sends the report to the configured endpoint with App Check', async () => {
    createEndpointSink(URL_UNDER_TEST)(report());

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(URL_UNDER_TEST);
    expect(JSON.parse(String(init?.body)).error.message).toBe('Application error');
    expect(new Headers(init?.headers).get('X-Firebase-AppCheck')).toBe('valid-app-check-token');
  });

  // A crash loop repeats one error endlessly; the endpoint should hear it once.
  it('sends an identical error only once', async () => {
    const sink = createEndpointSink(URL_UNDER_TEST);

    sink(report());
    sink(report());
    sink(report());

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  });

  it('stops after the per-session cap even for distinct errors', async () => {
    const sink = createEndpointSink(URL_UNDER_TEST);

    for (let i = 0; i < 25; i++) sink(report({ context: { line: i + 1 } }));

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(10));
  });

  it('drops the report when App Check cannot produce a token, without burning the retry slot', async () => {
    vi.mocked(getBackendAppCheckToken).mockResolvedValueOnce(null);
    const sink = createEndpointSink(URL_UNDER_TEST);
    sink(report());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).not.toHaveBeenCalled();

    // Once App Check recovers, the same error can still be delivered.
    sink(report());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  });

  it('never throws when delivery fails', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));

    expect(() => createEndpointSink(URL_UNDER_TEST)(report())).not.toThrow();
  });

  it('does not attach the sink when error reporting is opted out', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    vi.stubEnv('VITE_ERROR_REPORT_URL', URL_UNDER_TEST);
    writeErrorReportingEnabled(false);

    expect(installConfiguredErrorSink()).toBe(false);
  });
});

describe('error reporting opt-out (AUS-109)', () => {
  beforeEach(() => {
    resetErrorReporter();
  });

  /**
   * The opt-out used to only clear the sink while reportError kept filling the replay
   * buffer, so every error captured while reporting was off was transmitted the moment
   * the user turned it back on. A privacy opt-out that defers rather than suppresses is
   * not an opt-out.
   */
  it('does not replay errors captured while reporting was disabled', () => {
    const sent: unknown[] = [];
    setErrorSink((r) => sent.push(r));

    applyErrorReportingPreference(false);
    reportError('manual', new Error('while opted out A'));
    reportError('window', new Error('while opted out B'));
    expect(sent).toHaveLength(0);

    // Re-enabling must not resurrect them. installConfiguredErrorSink() is a no-op
    // without VITE_ERROR_REPORT_URL, so attach one directly to observe any replay.
    applyErrorReportingPreference(true);
    setErrorSink((r) => sent.push(r));
    expect(sent).toHaveLength(0);
  });

  it('still replays pre-sink errors when reporting was never disabled', () => {
    reportError('manual', new Error('startup crash'));
    const sent: unknown[] = [];
    setErrorSink((r) => sent.push(r));
    expect(sent).toHaveLength(1);
  });

  it('resumes buffering after the user opts back in', () => {
    applyErrorReportingPreference(false);
    reportError('manual', new Error('dropped'));
    applyErrorReportingPreference(true);
    reportError('manual', new Error('kept'));
    const sent: unknown[] = [];
    setErrorSink((r) => sent.push(r));
    expect(sent).toHaveLength(1);
  });
});

// PRIV-1: buffering defaults to enabled, and the old startup sequence installed the
// global handlers before consulting the persisted preference — so with reporting opted
// out, startup errors still entered the pending replay buffer and were transmitted the
// moment the user later enabled reporting. The persisted preference must gate the
// buffer before anything can be captured.
describe('startup error handling (PRIV-1)', () => {
  let storage: Map<string, string>;

  beforeEach(() => {
    resetErrorReporter();
    storage = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    });
    vi.stubGlobal('navigator', { userAgent: 'test-agent' });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))));
    vi.stubEnv('VITE_ERROR_REPORT_URL', URL_UNDER_TEST);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetErrorReporter();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('never buffers or transmits a startup error captured while a persisted opt-out is active', async () => {
    writeErrorReportingEnabled(false);
    const target = new EventTarget();
    const remove = installStartupErrorHandling(target);

    // A startup error while the user is still opted out.
    target.dispatchEvent(
      Object.assign(new Event('error'), { error: new Error('startup crash while opted out') }),
    );
    expect(getRecentErrors()).toHaveLength(0);

    // The user later enables reporting in Settings (which persists the preference and
    // applies it). Nothing captured before this moment may reach the endpoint.
    writeErrorReportingEnabled(true);
    applyErrorReportingPreference(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetch).not.toHaveBeenCalled();

    // The reporting pipeline itself is live after the opt-in — an error from after it
    // is transmitted, proving the earlier silence is suppression, not breakage.
    reportError('manual', new TypeError('after opting in'));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
    expect(body.error.name).toBe('TypeError');

    remove();
  });

  it('sends nothing at startup when the user never opted in (reporting is off by default)', async () => {
    localStorage.removeItem('ausgegeben-report-errors');
    reportError('manual', new Error('pre-main crash, never opted in'));
    const remove = installStartupErrorHandling(new EventTarget());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetch).not.toHaveBeenCalled();
    remove();
  });

  it('still replays an early pre-sink error when reporting was enabled from startup', async () => {
    // Module-level side effects can report before the startup wiring runs; with
    // reporting already enabled such an error must survive buffering and ship.
    writeErrorReportingEnabled(true);
    reportError('manual', new RangeError('pre-main early crash'));

    installStartupErrorHandling(new EventTarget());

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0]?.[1]?.body));
    expect(body.error.name).toBe('RangeError');
  });
});
