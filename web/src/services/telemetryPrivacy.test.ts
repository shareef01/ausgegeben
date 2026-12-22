import { afterEach, describe, expect, it } from 'vitest';
import { buildPayload } from '@/services/errorSink';
import { resetErrorReporter, type AppErrorReport } from '@/services/errorReporter';

const SINK: AppErrorReport = { source: 'manual', error: null, at: 1_700_000_000_000 };

function payloadFor(error: unknown, context?: Record<string, unknown>) {
  return buildPayload({ ...SINK, error, context: context as never });
}

describe('telemetry data minimisation', () => {
  afterEach(() => resetErrorReporter());

  it('drops financial and account fields from the diagnostic context', () => {
    const payload = payloadFor(new Error('boom'), {
      during: 'reloadWithoutCache',
      route: '/settings',
      // Everything below is not in DiagnosticContext and must never reach the endpoint.
      amount: 1234.56,
      note: 'Therapy session',
      categoryName: 'Divorce lawyer',
      categoryId: 'cat-1',
      uid: 'user-abc',
      email: 'someone@example.com',
      token: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.',
      backup: '{"expenses":[]}',
    });

    expect(payload.context).toEqual({ during: 'reloadWithoutCache' });
    const serialized = JSON.stringify(payload);
    for (const secret of ['1234.56', 'Therapy', 'Divorce', 'cat-1', 'user-abc', 'someone@example.com']) {
      expect(serialized, secret).not.toContain(secret);
    }
  });

  it('drops unknown labels and keeps numeric source positions', () => {
    const payload = payloadFor(new Error('failed'), {
      during: 'synthetic-unknown-tag',
      operation: 'synthetic-private-operation',
      line: 29,
      column: 7,
    });
    expect(payload.context).toEqual({ line: 29, column: 7 });
  });

  it('omits synthetic financial text from arbitrary errors and contexts', () => {
    const payload = payloadFor(new Error('amount 1234.56 and note synthetic-merchant'), {
      during: 'bootstrapTheme',
      componentStack: 'synthetic-merchant',
      filename: 'https://example.test/record/synthetic-merchant',
    });
    expect(JSON.stringify(payload)).not.toContain('synthetic-merchant');
    expect(JSON.stringify(payload)).not.toContain('1234.56');
    expect(payload.context).toEqual({ during: 'bootstrapTheme' });
  });

  it('classifies a supported Firebase error without sending its raw message', () => {
    const error = Object.assign(new Error('synthetic private input'), { name: 'FirebaseError', code: 'unavailable' });
    expect(payloadFor(error).error).toEqual({ name: 'FirebaseError', message: 'unavailable' });
  });
});
