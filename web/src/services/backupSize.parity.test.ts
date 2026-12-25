// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createBackup, createBackupBlob } from './backupFormat';
import { MAX_BACKUP_FILE_BYTES, readAndValidateBackupFile } from './backupRestore';

const fixture = JSON.parse(readFileSync(resolve(process.cwd(), '../testdata/backup-size-parity.json'), 'utf8')) as {
  limitBytes: number; recordCounts: number[]; byteOffsets: number[]; minorUnits: number; notePrefix: string;
  noteFill: string; categoryId: string; templateId: string; occurrenceDate: string; occurrenceExpenseId: string;
};
const exchange = process.env.BACKUP_SIZE_PARITY_DIR;
const dateMillis = 1_767_225_600_000;

for (const count of fixture.recordCounts) {
  for (const offset of fixture.byteOffsets) {
    it(`round-trips the size contract for ${count} Web rows at ${offset} bytes from the limit`, async () => {
      expect(MAX_BACKUP_FILE_BYTES).toBe(fixture.limitBytes);
      const { categoryId, templateId, occurrenceDate, occurrenceExpenseId } = fixture;
      const input: Parameters<typeof createBackup>[0] = {
        appVersion: 'size-fixture',
        preferences: { currency: 'EUR', monthlyBudget: null, locale: 'de' },
        categories: [{ id: categoryId, name: 'Haushalt', iconName: 'home', colorInt: -1, sortOrder: 0, transactionType: 'expense' }],
        expenses: Array.from({ length: count }, (_, index) => ({
          id: `expense-${index}`, amount: fixture.minorUnits / 100, dateMillis,
          categoryId, note: fixture.notePrefix, transactionType: 'expense',
        })),
        recurring: {
          templates: [{ id: templateId, categoryId, amount: 12.34, note: fixture.notePrefix,
            transactionType: 'expense', frequency: 'monthly', interval: 1, startDate: occurrenceDate, endDate: null,
            timeZone: 'UTC', enabled: false, nextIndex: 1, nextDate: '2026-02-01', createdAt: dateMillis, updatedAt: dateMillis }],
          receipts: [{ id: `${templateId}_${occurrenceDate}`, templateId, scheduledDate: occurrenceDate,
            expenseId: occurrenceExpenseId, createdAt: dateMillis }],
        },
      };
      const target = fixture.limitBytes + offset;
      const baseline = createBackup(input);
      const padding = target - createBackupBlob(baseline).size;
      const fillBytes = Buffer.byteLength(fixture.noteFill);
      const backup = {
        ...baseline,
        expenses: baseline.expenses.map((row, index) => {
          const bytes = Math.floor(padding / count) + Number(index < padding % count);
          return { ...row, note: row.note + fixture.noteFill.repeat(Math.floor(bytes / fillBytes)) + 'a'.repeat(bytes % fillBytes) };
        }),
      };
      const before = process.memoryUsage();
      const blob = createBackupBlob(backup);
      expect(blob.size).toBe(target);

      async function verify(file: File) {
        if (offset > 0) {
          await expect(readAndValidateBackupFile(file)).rejects.toThrow('BACKUP_FILE_TOO_LARGE');
        } else {
          const result = await readAndValidateBackupFile(file);
          expect(result.summary.expenseCount).toBe(count);
          expect(result.backup.expenses.reduce((sum, row) => sum + Math.round(row.amount * 100), 0)).toBe(count * fixture.minorUnits);
          expect(result.backup.expenses.every((row, index) =>
            row.id === `expense-${index}` && row.note.startsWith(fixture.notePrefix))).toBe(true);
          expect(result.backup.recurring?.receipts[0].expenseId).toBe(occurrenceExpenseId);
        }
      }

      await verify(new File([blob], 'web.json'));
      if (exchange) {
        const after = process.memoryUsage();
        console.info('Backup size Web', { count, offset, bytes: blob.size,
          heapBefore: before.heapUsed, heapAfter: after.heapUsed, maxRssKiB: process.resourceUsage().maxRSS });
        writeFileSync(resolve(exchange, `web-${count}-${offset}.json`), Buffer.from(await blob.arrayBuffer()));
        if (process.env.BACKUP_SIZE_REQUIRE_PEER === '1') {
          const peerBytes = Uint8Array.from(readFileSync(resolve(exchange, `android-${count}-${offset}.json`)));
          const peer = new File([peerBytes], 'android.json');
          expect(peer.size).toBe(target);
          await verify(peer);
        }
      }
    }, 30_000);
  }
}
