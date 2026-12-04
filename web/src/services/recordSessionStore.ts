import { create } from 'zustand';
import type { Expense, RecordListPeriod, TransactionTypeFilter } from '@/models/types';

export interface RecordDrillDownIntent {
  period?: RecordListPeriod;
  categoryId?: string;
  typeFilter?: TransactionTypeFilter;
}

interface RecordSessionState {
  /** Passively mirrored from active Record snapshots — zero extra Firestore reads. */
  recentExpenses: Expense[];
  /** Pending drill-down request from Insights -> Record. */
  pendingDrillDown: RecordDrillDownIntent | null;
  setRecentExpenses: (expenses: Expense[]) => void;
  requestDrillDown: (intent: RecordDrillDownIntent) => void;
  consumeDrillDown: () => RecordDrillDownIntent | null;
  reset: () => void;
}

export const useRecordSessionStore = create<RecordSessionState>()((set, get) => ({
  recentExpenses: [],
  pendingDrillDown: null,
  setRecentExpenses: (expenses) => set({ recentExpenses: expenses.slice(0, 200) }),
  requestDrillDown: (intent) => set({ pendingDrillDown: intent }),
  consumeDrillDown: () => {
    const current = get().pendingDrillDown;
    if (current) set({ pendingDrillDown: null });
    return current;
  },
  reset: () => set({ recentExpenses: [], pendingDrillDown: null }),
}));
