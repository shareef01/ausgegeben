/**
 * Seeds the local Firebase emulators with a verified demo account and realistic
 * sample data, so README screenshots can be captured without publishing anyone's
 * real finances to a public repo.
 *
 * Requires the emulators to be running (JDK 21+):
 *   npx firebase emulators:start --only auth,firestore --project demo-ausgegeben
 *
 * Then:
 *   node scripts/seed-demo-data.mjs
 *
 * Categories mirror DEFAULT_CATEGORIES in src/repositories/expenseRepository.ts,
 * but with fixed ids so the expenses below can reference them. Seeding them here
 * also stops ensureSeeded() generating a second, duplicate set on first sign-in.
 */
import { initializeApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInWithEmailAndPassword,
} from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, getDoc, increment, setDoc, writeBatch } from 'firebase/firestore';

// The emulators partition data per project. The web app reads whatever
// VITE_FIREBASE_PROJECT_ID says, while Android takes its id from
// app/google-services.json — so each has to be seeded under its own project.
//   PROJECT_ID=ausgegeben01 node scripts/seed-demo-data.mjs
const PROJECT_ID = process.env.PROJECT_ID ?? 'demo-ausgegeben';
// Same variables `firebase emulators:exec` exports; defaults match firebase.json.
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const EMAIL = 'demo@ausgegeben.app';
const PASSWORD = 'demo-password-123';

// Signed 32-bit, matching Android's Int colorInt for shared Firestore docs.
const argb = (hex) => hex | 0;

const CATEGORIES = [
  { id: 'cat-groceries', name: 'Groceries', iconName: 'shopping_cart', colorInt: argb(0xffe86b5a), transactionType: 'expense', sortOrder: 0 },
  { id: 'cat-shopping', name: 'Shopping', iconName: 'shopping_bag', colorInt: argb(0xffe8a060), transactionType: 'expense', sortOrder: 1 },
  { id: 'cat-dining', name: 'Dining', iconName: 'restaurant', colorInt: argb(0xffd4849a), transactionType: 'expense', sortOrder: 2 },
  { id: 'cat-transport', name: 'Transport', iconName: 'car', colorInt: argb(0xff6a9fd4), transactionType: 'expense', sortOrder: 3 },
  { id: 'cat-bills', name: 'Bills', iconName: 'bolt', colorInt: argb(0xff9a8fd4), transactionType: 'expense', sortOrder: 4 },
  { id: 'cat-subscriptions', name: 'Subscriptions', iconName: 'subscriptions', colorInt: argb(0xff5ab8aa), transactionType: 'expense', sortOrder: 5 },
  { id: 'cat-salary', name: 'Salary', iconName: 'credit_card', colorInt: argb(0xff5cb88a), transactionType: 'income', sortOrder: 0 },
  { id: 'cat-freelance', name: 'Freelance', iconName: 'work', colorInt: argb(0xff6a9fd4), transactionType: 'income', sortOrder: 1 },
  { id: 'cat-refunds', name: 'Refunds', iconName: 'undo', colorInt: argb(0xffb8a060), transactionType: 'income', sortOrder: 2 },
  { id: 'cat-transfer', name: 'Transfer', iconName: 'swap_horiz', colorInt: argb(0xff8e8e96), transactionType: 'transfer', sortOrder: 0 },
  { id: '0', name: 'Uncategorized', iconName: 'help_outline', colorInt: argb(0xff8e8e96), transactionType: 'expense', sortOrder: 999 },
];

// Three months of synthetic history: two complete months plus the current one up to
// yesterday, so Insights has a real comparison, a cash-flow trend and category budgets
// with progress. Everything is deterministic (no Math.random): rerunning the seed gives
// the same amounts, and the README numbers only move with the calendar. The current
// month keeps the named rows the capture script looks for ("Weekly groceries").
const now = new Date();
const today = now.getDate();
const at = (monthOffset, day, hour = 12, minute = 0) => {
  const first = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return new Date(first.getFullYear(), first.getMonth(), Math.min(day, last), hour, minute, 0).getTime();
};
// Current-month rows never land on a future day: before the 8th they collapse onto
// earlier days, which still exercises the grouped list.
const recent = (daysAgo, hour = 12) => at(0, Math.max(1, today - daysAgo), hour);

const EXPENSES = [];
const add = (id, amount, dateMillis, categoryId, note, transactionType = 'expense') => {
  EXPENSES.push({ id, amount, dateMillis, categoryId, note, transactionType });
};

// Past two months: the same life, with small differences so "vs last month" has movers.
for (const [m, k] of [[-2, 0], [-1, 1]]) {
  add(`m${-m}-salary`, 3000, at(m, 1, 9), 'cat-salary', 'Monthly salary', 'income');
  add(`m${-m}-rent`, 950, at(m, 1, 10), 'cat-bills', 'Rent', 'expense');
  add(`m${-m}-power`, [84.1, 91.35][k], at(m, 4, 17), 'cat-bills', 'Electricity');
  add(`m${-m}-phone`, 19.99, at(m, 12, 9), 'cat-subscriptions', 'Phone plan');
  add(`m${-m}-stream`, 17.99, at(m, 15, 10), 'cat-subscriptions', 'Streaming plan');
  add(`m${-m}-transit`, 49, at(m, 2, 8), 'cat-transport', 'Monthly transit pass');
  add(`m${-m}-save`, 400, at(m, 2, 11), 'cat-transfer', 'To savings account', 'transfer');
  [6, 13, 20, 27].forEach((d, i) => add(`m${-m}-groc-${i}`, [58.2, 71.45, 64.9, 82.3, 66.15, 59.8, 77.4, 69.05][k * 4 + i], at(m, d, 18), 'cat-groceries', 'Weekly groceries'));
  [9, 23].forEach((d, i) => add(`m${-m}-din-${i}`, [42.5, 61.0, 38.9, 88.4][k * 2 + i], at(m, d, 20), 'cat-dining', i ? 'Dinner with friends' : 'Lunch out'));
  add(`m${-m}-shop`, [34.99, 119.0][k], at(m, 17, 14), 'cat-shopping', k ? 'Winter jacket' : 'Books');
  if (k) add('m1-freelance', 650, at(m, 21, 16), 'cat-freelance', 'Website project', 'income');
}

// Current month (all dated yesterday or earlier).
add('exp-salary-month', 3000, at(0, 1, 9), 'cat-salary', 'Monthly salary', 'income');
add('exp-rent', 950, at(0, 1, 10), 'cat-bills', 'Rent');
add('exp-save', 400, at(0, 2, 11), 'cat-transfer', 'To savings account', 'transfer');
add('exp-transport', 49, recent(6, 8), 'cat-transport', 'Monthly transit pass');
add('exp-subscriptions', 17.99, recent(6, 10), 'cat-subscriptions', 'Streaming plan');
add('exp-bills', 89.25, recent(5, 17), 'cat-bills', 'Electricity');
add('exp-shopping', 129.99, recent(4, 14), 'cat-shopping', 'New headphones');
add('exp-refund', 24.99, recent(3, 15), 'cat-refunds', 'Returned cable', 'income');
add('exp-dining', 54.5, recent(2, 20), 'cat-dining', 'Dinner with friends');
add('exp-coffee', 4.2, recent(1, 8), 'cat-dining', 'Coffee');
add('exp-groceries', 62.4, recent(1, 18), 'cat-groceries', 'Weekly groceries');

// Category limits (expense categories only, as the rules require).
const CATEGORY_BUDGETS = [
  { categoryId: 'cat-groceries', monthlyLimit: 300, warningThresholdPercent: 80 },
  { categoryId: 'cat-dining', monthlyLimit: 120, warningThresholdPercent: 80 },
  { categoryId: 'cat-shopping', monthlyLimit: 150, warningThresholdPercent: 75 },
];

// Recurring templates that start next month, so the seed never materialises rows by
// itself (catch-up would otherwise add real transactions on first sign-in) and the
// Record "upcoming" card and the recurring manager have something to show.
const nextMonth = (day) => {
  const d = new Date(now.getFullYear(), now.getMonth() + 1, day);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const RECURRING = [
  { id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b01', amount: 950, categoryId: 'cat-bills', note: 'Rent', transactionType: 'expense', frequency: 'monthly', startDate: nextMonth(1) },
  { id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b02', amount: 3000, categoryId: 'cat-salary', note: 'Monthly salary', transactionType: 'income', frequency: 'monthly', startDate: nextMonth(1) },
  { id: '6f1c2a10-5b7e-4c1d-9a2b-1d3e5f7a9b03', amount: 17.99, categoryId: 'cat-subscriptions', note: 'Streaming plan', transactionType: 'expense', frequency: 'monthly', startDate: nextMonth(15) },
];

const PREFERENCES = {
  currency: 'EUR',
  locale: 'en',
  themeMode: 'system',
  onboardingComplete: true,
  dailyReminder: true,
  reminderHour: 19,
  reminderMinute: 0,
  analyticsPeriod: 'this_month',
  monthlyBudget: 2000,
  updatedAt: Date.now(),
};

/**
 * Firestore rules gate every write on the token's email_verified claim, so the
 * account has to be verified before it can seed anything. The Auth emulator
 * exposes this through its privileged REST surface (Bearer owner).
 */
async function markEmailVerified(uid) {
  const res = await fetch(
    `http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/accounts:update?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
      body: JSON.stringify({ localId: uid, emailVerified: true }),
    },
  );
  if (!res.ok) throw new Error(`Failed to verify email: ${res.status} ${await res.text()}`);
}

async function main() {
  const app = initializeApp({
    apiKey: 'fake-api-key',
    authDomain: 'localhost',
    projectId: PROJECT_ID,
    appId: '1:0:web:0',
  });
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_HOST}`, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, FIRESTORE_HOST.split(':')[0], Number(FIRESTORE_HOST.split(':')[1]));

  let cred;
  try {
    cred = await createUserWithEmailAndPassword(auth, EMAIL, PASSWORD);
  } catch (e) {
    if (e.code !== 'auth/email-already-in-use') throw e;
    cred = await signInWithEmailAndPassword(auth, EMAIL, PASSWORD);
  }

  await markEmailVerified(cred.user.uid);
  // reload() alone keeps the cached token, whose email_verified claim the rules
  // read — sign in again so the seeding writes below are actually accepted.
  const fresh = await signInWithEmailAndPassword(auth, EMAIL, PASSWORD);
  await fresh.user.getIdToken(true);
  const uid = fresh.user.uid;

  const now = Date.now();
  for (const c of CATEGORIES) {
    // merge: a rerun must keep recurringTemplateCount, which only template writes may change.
    await setDoc(doc(db, 'users', uid, 'categories', c.id), { ...c, updatedAt: now }, { merge: true });
  }
  for (const e of EXPENSES) {
    await setDoc(doc(db, 'users', uid, 'expenses', e.id), { ...e, updatedAt: now });
  }
  await setDoc(doc(db, 'users', uid, 'settings', 'preferences'), PREFERENCES);
  for (const b of CATEGORY_BUDGETS) {
    await setDoc(doc(db, 'users', uid, 'categoryBudgets', b.categoryId), {
      monthlyLimit: b.monthlyLimit, warningThresholdPercent: b.warningThresholdPercent, updatedAt: now,
    });
  }
  // A template and its category's reference count change together, as the rules require
  // (categories in use by a template cannot be deleted or change type).
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const r of RECURRING) {
    // Rerunnable: an existing template already holds its category reference.
    if ((await getDoc(doc(db, 'users', uid, 'recurringTransactions', r.id))).exists()) continue;
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', uid, 'recurringTransactions', r.id), {
      amount: r.amount, categoryId: r.categoryId, note: r.note, transactionType: r.transactionType,
      frequency: r.frequency, interval: 1, startDate: r.startDate, endDate: null, timeZone,
      enabled: true, nextIndex: 0, nextDate: r.startDate, createdAt: now, updatedAt: now,
    });
    batch.update(doc(db, 'users', uid, 'categories', r.categoryId), {
      recurringTemplateCount: increment(1), recurringMutationId: r.id, updatedAt: now + 1,
    });
    await batch.commit();
  }

  console.log(`Seeded ${CATEGORIES.length} categories, ${EXPENSES.length} transactions, ${CATEGORY_BUDGETS.length} budgets, ${RECURRING.length} recurring templates`);
  console.log(`uid=${uid}  email=${EMAIL}  password=${PASSWORD}`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
