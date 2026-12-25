import { afterEach, expect, it, vi } from 'vitest';
import { downloadBlob } from './downloadBlob';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('revokes the financial export URL when the download cannot start', () => {
  const click = vi.fn(() => { throw new Error('synthetic download interruption'); });
  const link = { href: '', download: '', click };
  vi.stubGlobal('document', { createElement: () => link });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

  expect(() => downloadBlob(new Blob(['synthetic']), 'export.csv')).toThrow('synthetic download interruption');
  expect(link.download).toBe('export.csv');
  expect(revoke).toHaveBeenCalledExactlyOnceWith(link.href);
});
