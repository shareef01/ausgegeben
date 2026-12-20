import { afterEach, describe, expect, it } from 'vitest';
import { clearStoredDraft, readStoredDraft, writeStoredDraft } from '@/utils/draftStorage';

function installMemorySessionStorage(): Storage {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  return storage;
}

const sampleDraft = {
  amountInput: '18.50',
  note: 'Lunch',
  transactionType: 'expense' as const,
  categoryId: 'cat-dining',
  dateMillis: 1_700_000_000_000,
};

describe('draftStorage', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).sessionStorage;
  });

  it('saves, loads, and clears a UID-scoped draft', () => {
    installMemorySessionStorage();
    writeStoredDraft('uid-1', sampleDraft);
    const loaded = readStoredDraft('uid-1');
    expect(loaded).not.toBeNull();
    expect(loaded?.amountInput).toBe('18.50');
    expect(loaded?.note).toBe('Lunch');
    expect(loaded?.categoryId).toBe('cat-dining');
    expect(readStoredDraft('uid-2')).toBeNull();

    clearStoredDraft('uid-1');
    expect(readStoredDraft('uid-1')).toBeNull();
  });

  it('drops stale drafts older than 24h and malformed payloads', () => {
    const storage = installMemorySessionStorage();
    writeStoredDraft('uid-1', sampleDraft);
    const futureNow = Date.now() + 25 * 60 * 60 * 1000;
    expect(readStoredDraft('uid-1', futureNow)).toBeNull();

    storage.setItem('ausgegeben-txn-draft:uid-1', '{not json');
    expect(readStoredDraft('uid-1')).toBeNull();
  });

  it('never restores a valid prefix of an invalid pasted amount', () => {
    const storage = installMemorySessionStorage();
    const amountInput = '12.50' + ' '.repeat(35) + '!';
    writeStoredDraft('uid-1', { ...sampleDraft, amountInput });
    expect(readStoredDraft('uid-1')).toMatchObject({ amountInput: '', note: 'Lunch' });
    storage.setItem('ausgegeben-txn-draft:uid-1', JSON.stringify({
      ...sampleDraft, amountInput, savedAt: Date.now(),
    }));
    expect(readStoredDraft('uid-1')).toMatchObject({ amountInput: '', note: 'Lunch' });
  });

  it('ignores null/empty uid safely', () => {
    installMemorySessionStorage();
    writeStoredDraft(null, sampleDraft);
    expect(readStoredDraft(null)).toBeNull();
  });
});
