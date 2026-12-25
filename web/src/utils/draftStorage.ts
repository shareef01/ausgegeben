import type { TransactionType } from '@/models/types';

export interface StoredTransactionDraft {
  amountInput: string;
  transactionType: TransactionType;
  categoryId: string | null;
  note: string;
  dateMillis: number;
  savedAt: number;
}

const DRAFT_PREFIX = 'ausgegeben-txn-draft:';
const MAX_DRAFT_AMOUNT_LENGTH = 40;
const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function keyFor(uid: string): string {
  return `${DRAFT_PREFIX}${uid}`;
}

export function readStoredDraft(uid: string | null | undefined, now = Date.now()): StoredTransactionDraft | null {
  if (!uid) return null;
  try {
    const raw = sessionStorage.getItem(keyFor(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredTransactionDraft>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > DRAFT_MAX_AGE_MS) {
      sessionStorage.removeItem(keyFor(uid));
      return null;
    }
    const type = parsed.transactionType;
    if (type !== 'expense' && type !== 'income' && type !== 'transfer') return null;
    if (typeof parsed.amountInput !== 'string' || typeof parsed.note !== 'string') return null;
    if (typeof parsed.dateMillis !== 'number' || !Number.isFinite(parsed.dateMillis)) return null;
    return {
      amountInput: parsed.amountInput.length <= MAX_DRAFT_AMOUNT_LENGTH ? parsed.amountInput : '',
      transactionType: type,
      categoryId: typeof parsed.categoryId === 'string' ? parsed.categoryId : null,
      note: parsed.note.slice(0, 2000),
      dateMillis: parsed.dateMillis,
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

export function writeStoredDraft(uid: string | null | undefined, draft: Omit<StoredTransactionDraft, 'savedAt'>): void {
  if (!uid) return;
  try {
    const payload: StoredTransactionDraft = {
      ...draft,
      amountInput: draft.amountInput.length <= MAX_DRAFT_AMOUNT_LENGTH ? draft.amountInput : '',
      note: draft.note.slice(0, 2000),
      savedAt: Date.now(),
    };
    sessionStorage.setItem(keyFor(uid), JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private mode failures
  }
}

export function clearStoredDraft(uid: string | null | undefined): boolean {
  if (!uid || typeof sessionStorage === 'undefined') return true;
  try {
    sessionStorage.removeItem(keyFor(uid));
    return true;
  } catch {
    return false;
  }
}
