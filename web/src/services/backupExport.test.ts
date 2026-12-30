import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from 'firebase/auth';
import type { Category, Expense } from '@/models/types';
import { expenseRepository } from '@/repositories/expenseRepository';
import { useAuthStore } from '@/services/authStore';
import { recordBackupExported } from '@/services/backupReminder';
import { MAX_BACKUP_FILE_BYTES } from '@/services/backupRestore';
import { categoryBudgetRepository, type CategoryBudget } from '@/services/categoryBudgets';
import { usePreferencesStore } from '@/services/preferencesStore';
import type { OccurrenceReceipt } from '@/services/recurringBackupSection';
import { recurringRepository } from '@/services/recurringRepository';
import { downloadBlob } from '@/utils/downloadBlob';
import { exportAccountBackup, saveBackupFile } from './backupExport';
import { createBackup, validateBackup } from './backupFormat';

vi.mock('@/utils/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('@/services/backupReminder', () => ({ recordBackupExported: vi.fn() }));

const UID = 'account-a';
const category: Category = {
  id: 'cat-1', name: 'Groceries', iconName: 'shopping_cart', colorInt: -16776961,
  transactionType: 'expense', sortOrder: 0, updatedAt: 1000,
};
const expense: Expense = {
  id: 'exp-1', amount: 15.5, dateMillis: 1_700_000_000_000, categoryId: 'cat-1',
  note: 'Supermarket', transactionType: 'expense', updatedAt: 1000,
};
const budget: CategoryBudget = { categoryId: 'cat-1', monthlyLimit: 200, warningThresholdPercent: 80, updatedAt: 1000 };
const receipt: OccurrenceReceipt = {
  id: '550e8400-e29b-41d4-a716-446655440000_2024-01-31',
  templateId: '550e8400-e29b-41d4-a716-446655440000',
  scheduledDate: '2024-01-31',
  expenseId: '15634124eab0e61b1e96e3bcc40968a8bfdce35bd2ee44f76fabdc3ab77e78f4',
  createdAt: 1,
};

const reads = {
  expenses: vi.spyOn(expenseRepository, 'getAllExpensesForBackup'),
  categories: vi.spyOn(expenseRepository, 'getAllCategoriesFromServer'),
  'category budgets': vi.spyOn(categoryBudgetRepository, 'getAll'),
  'recurring templates': vi.spyOn(recurringRepository, 'getAll'),
  'recurring receipts': vi.spyOn(recurringRepository, 'getAllReceipts'),
};
const readNames = Object.keys(reads) as (keyof typeof reads)[];

const signIn = (uid: string | null) => useAuthStore.setState({ user: uid ? ({ uid } as User) : null });
const sampleBackup = () => createBackup({
  preferences: { currency: 'EUR', monthlyBudget: null }, categories: [category], expenses: [expense], appVersion: '1.0.0',
});

function expectNothingSaved() {
  expect(downloadBlob).not.toHaveBeenCalled();
  expect(recordBackupExported).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-29T12:00:00Z'), toFake: ['Date'] });
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(recordBackupExported).mockReset();
  reads.expenses.mockReset().mockResolvedValue([expense]);
  reads.categories.mockReset().mockResolvedValue([category]);
  reads['category budgets'].mockReset().mockResolvedValue([budget]);
  reads['recurring templates'].mockReset().mockResolvedValue([]);
  reads['recurring receipts'].mockReset().mockResolvedValue([receipt]);
  usePreferencesStore.setState({ currency: 'EUR', monthlyBudget: 1500, themeMode: 'dark', preferencesUpdatedAt: 1000 });
  signIn(UID);
});

afterEach(() => {
  vi.useRealTimers();
  signIn(null);
});

describe('exportAccountBackup', () => {
  it('downloads one complete file and records it for the signed-in account', async () => {
    await expect(exportAccountBackup()).resolves.toBe('settingsExportBackupOk');

    expect(downloadBlob).toHaveBeenCalledOnce();
    const [blob, filename] = vi.mocked(downloadBlob).mock.calls[0]!;
    expect(filename).toBe('ausgegeben-backup-2026-12-29.json');
    const file = JSON.parse(await blob.text());
    expect(validateBackup(file).valid).toBe(true);
    expect(file).toMatchObject({
      preferences: { currency: 'EUR', monthlyBudget: 1500, locale: 'en', themeMode: 'dark', preferencesUpdatedAt: 1000 },
      categories: [category],
      expenses: [expense],
      categoryBudgets: [budget],
      recurring: { templates: [], receipts: [receipt] },
    });
    expect(vi.mocked(recordBackupExported).mock.calls).toEqual([[UID]]);
  });

  it.each(readNames)('saves nothing when reading the %s fails', async (name) => {
    reads[name].mockReset().mockRejectedValue(new Error('unavailable'));

    await expect(exportAccountBackup()).resolves.toBe('settingsExportFailed');
    expect(reads[name]).toHaveBeenCalledOnce();
    expectNothingSaved();
  });

  it.each([['another account signs in', 'account-b'], ['the account signs out', null]])(
    'saves nothing when %s during the export',
    async (_name, nextUid) => {
      reads['recurring receipts'].mockReset().mockImplementation(async () => {
        signIn(nextUid);
        return [receipt];
      });

      await expect(exportAccountBackup()).resolves.toBe('settingsExportFailed');
      expect(reads['recurring receipts']).toHaveBeenCalledOnce();
      expectNothingSaved();
    },
  );

  it('saves nothing when the data would not pass the restore check', async () => {
    reads.expenses.mockReset().mockResolvedValue([{ ...expense, categoryId: 'missing' }]);

    await expect(exportAccountBackup()).resolves.toBe('settingsExportFailed');
    expect(reads['recurring receipts']).toHaveBeenCalledOnce();
    expectNothingSaved();
  });

  it('does nothing when signed out', async () => {
    signIn(null);

    await expect(exportAccountBackup()).resolves.toBeNull();
    for (const name of readNames) expect(reads[name]).not.toHaveBeenCalled();
    expectNothingSaved();
  });
});

describe('saveBackupFile', () => {
  it('downloads a shortened file without counting it as a backup', () => {
    expect(saveBackupFile(UID, sampleBackup(), true)).toBe('settingsExportBackupTruncated');
    expect(downloadBlob).toHaveBeenCalledOnce();
    expect(recordBackupExported).not.toHaveBeenCalled();
  });

  // The file is complete; only the automatic restore refuses it.
  it('counts a complete file that is too large to restore automatically', () => {
    const size = vi.spyOn(Blob.prototype, 'size', 'get').mockReturnValue(MAX_BACKUP_FILE_BYTES + 1);
    try {
      expect(saveBackupFile(UID, sampleBackup(), false)).toBe('settingsExportBackupOversize');
    } finally {
      size.mockRestore();
    }
    expect(downloadBlob).toHaveBeenCalledOnce();
    expect(vi.mocked(recordBackupExported).mock.calls).toEqual([[UID]]);
  });
});
