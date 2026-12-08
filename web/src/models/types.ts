export type TransactionType = 'expense' | 'income' | 'transfer';
export type TransactionTypeFilter = 'all' | 'expense' | 'income' | 'transfer';
export type RecordListPeriod = string;
export type ThemeMode = 'light' | 'dark' | 'system' | 'amoled' | 'midnight' | 'ocean' | 'forest' | 'sunset' | 'lavender' | 'soft_light';

export interface Category {
  id: string; // SECURE: String UUID
  name: string;
  iconName: string;
  colorInt: number;
  transactionType: string;
  sortOrder: number;
  updatedAt?: number;
  migrationState?: 'migrating';
  pendingTransactionType?: TransactionType;
  deletionState?: 'deleting';
}

export interface Expense {
  id: string; // SECURE: String UUID
  amount: number;
  dateMillis: number;
  categoryId: string;
  note: string;
  transactionType: TransactionType;
  updatedAt?: number;
  idempotencyKey?: string;
  deleted?: boolean;
  cloudId?: string;
  categoryCloudId?: string | number | null;
  receiptImagePath?: string | null;
  /** Client-only Firestore snapshot metadata: true while this row has unacknowledged local writes. */
  hasPendingWrites?: boolean;
}

export interface AnalyticsPeriodOption {
  label: string;
  storageKey: string;
  rangeMillis: [number, number] | null;
}

export interface CashFlowPoint {
  label: string;
  income: number;
  expense: number;
}

export type TransactionSortOrder = 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc';

export interface RecordUiState {
  /** Search/type-filtered rows for the transaction list. */
  expenses: Expense[];
  /** Period-scoped expenses for the summary card: soft-deletes excluded, and rows dated after today left out while the period includes today. */
  summaryExpenses: Expense[];
  categories: Category[];
  searchQuery: string;
  typeFilter: TransactionTypeFilter;
  categoryIdFilter: string | null;
  categoryIdsFilter: string[];
  minAmountFilter: number | null;
  maxAmountFilter: number | null;
  sortOrder: TransactionSortOrder;
  activeFilterCount: number;
  listPeriod: RecordListPeriod;
  /** Calendar-month top expense category name (Android Record chip parity). */
  topExpenseCategoryName: string | null;
  monthlyBudget: number | null;
  /** Current calendar month up to today (soft-deletes and rows dated after today excluded): budget bar and top category. */
  monthExpenses: Expense[];
  /** Current-month expenses dated tomorrow or later, in currency units: committed spending shown separately. */
  monthUpcoming: number;
  /** Day-key → [income, expense] from the full period (not search/type-filtered). */
  dayTotalsByLabel: Record<string, [number, number]>;
  loading: boolean;
  loadError?: boolean;
  /** True while the Records snapshot is from cache and coverage is unconfirmed. */
  dataTruncated?: boolean;
}

export interface PeriodComparison {
  hasPriorData: boolean;
  priorExpenses: number;
  priorIncome: number;
  expenseDelta: number; // current - prior
  expensePercentageDelta: number | null; // null if prior === 0
  incomeDelta: number; // current - prior
  incomePercentageDelta: number | null;
  netDelta: number; // (currentNet) - (priorNet)
}

export interface SpendingPace {
  daysElapsed: number;
  daysInMonth: number;
  dailyAverage: number;
  projectedTotal: number;
  budget: number | null;
  projectedOverBudget: number | null;
  /** Actual expense spending used for the projection (before future-dated rows). */
  actualExpenses: number;
  /** True when actual spending is already over the month's budget. */
  actualOverBudget: boolean;
  /** Recurring bills counted once in an active month's projection (0 otherwise). */
  fixedExpenses: number;
}

export interface CategoryMover {
  categoryId: string;
  categoryName: string;
  iconName: string;
  colorInt: number;
  currentAmount: number;
  priorAmount: number;
  delta: number;
  percentageDelta: number | null;
}

export interface AllTimeAverages {
  monthsCount: number;
  averageMonthlyExpenses: number;
  averageMonthlyIncome: number;
  averageMonthlyNet: number;
}

export interface InsightsUiState {
  periodKey: string;
  periodLabel: string;
  totalExpenses: number;
  totalIncome: number;
  totalTransfers: number;
  expensesByCategory: Map<string, number>;
  incomeByCategory: Map<string, number>;
  transfersByCategory: Map<string, number>;
  cashFlowTrend: CashFlowPoint[];
  comparison?: PeriodComparison | null;
  /** True when the month is still in progress and the prior period is cut to the same days. */
  comparisonToDate?: boolean;
  pace?: SpendingPace | null;
  categoryMovers?: CategoryMover[];
  allTimeAverages?: AllTimeAverages | null;
  loading: boolean;
  loadError?: boolean;
  /** True when all-time analytics used a capped expense fetch. */
  dataTruncated?: boolean;
}

export interface AppPreferences {
  currency: string;
  locale: 'en' | 'de';
  themeMode: ThemeMode;
  onboardingComplete: boolean;
  dailyReminder: boolean;
  reminderHour: number;
  reminderMinute: number;
  analyticsPeriod: string;
  monthlyBudget: number | null;
  preferencesUpdatedAt: number;
}

export interface SyncedPreferences {
  currency: string;
  locale: 'en' | 'de';
  themeMode: ThemeMode;
  onboardingComplete: boolean;
  dailyReminder: boolean;
  reminderHour: number;
  reminderMinute: number;
  analyticsPeriod: string;
  monthlyBudget: number | null;
  updatedAt: number;
}
