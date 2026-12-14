import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import { connectFirestoreEmulator, getFirestore, collection, getDocs, doc, getDoc, deleteDoc, updateDoc, disableNetwork, enableNetwork } from 'firebase/firestore';
import { emulatorFirestore, resetHarness, signInTestUser, startHarness, stopHarness, TEST_UID, PROJECT_ID } from './harness';
vi.mock('@/services/firebase', async(importOriginal)=>({...await importOriginal<typeof import('@/services/firebase')>(),getFirebaseFirestore:()=>emulatorFirestore()}));
const { recurringRepository:a,createRecurringRepository }=await import('@/services/recurringRepository');
const {expenseRepository}=await import('@/repositories/expenseRepository');
import type { RecurringTemplate } from '@/services/recurrence';
import {useAuthStore} from '@/services/authStore';
let second:FirebaseApp;let b:ReturnType<typeof createRecurringRepository>;let categoryId:string;
const now=Date.parse('2024-04-10T12:00:00Z');
const template=():RecurringTemplate=>({id:'550e8400-e29b-41d4-a716-446655440000',amount:15,categoryId,note:'Rent',transactionType:'expense',frequency:'monthly',interval:1,startDate:'2024-01-31',endDate:null,timeZone:'Europe/Berlin',enabled:true,nextIndex:0,nextDate:'2024-01-31',createdAt:1,updatedAt:1});
const expenses=()=>getDocs(collection(emulatorFirestore(),'users',TEST_UID,'expenses'));
const latest=async()=> (await a.getAll(TEST_UID))[0];
describe('SDK-backed recurring integrity',()=>{
 beforeAll(async()=>{await startHarness();second=initializeApp({projectId:PROJECT_ID,apiKey:'emulator',appId:'emulator'},'recurring-device-b');const db=getFirestore(second);const port=process.env.FIRESTORE_EMULATOR_HOST?Number(process.env.FIRESTORE_EMULATOR_HOST.split(':')[1]):8088;connectFirestoreEmulator(db,'127.0.0.1',port);b=createRecurringRepository(db);});
 afterAll(async()=>{await deleteApp(second);await stopHarness();});
 beforeEach(async()=>{await resetHarness();signInTestUser();categoryId=await expenseRepository.insertCategory({name:'Rent',iconName:'home',colorInt:1,transactionType:'expense',sortOrder:0});});
 it('two independent SDK clients race one due occurrence without duplicates',async()=>{const t={...template(),endDate:'2024-01-31'};await a.save(TEST_UID,t,null,now);await Promise.all([a.materialize(TEST_UID,t.id,now),b.materialize(TEST_UID,t.id,now)]);expect((await expenses()).size).toBe(1);expect((await getDocs(collection(emulatorFirestore(),'users',TEST_UID,'recurringOccurrences'))).size).toBe(1);});
 it('server commit followed by lost acknowledgement remains replay safe',async()=>{const t={...template(),endDate:'2024-01-31'};await a.save(TEST_UID,t,null,now);await expect((async()=>{await a.materialize(TEST_UID,t.id,now);throw new Error('lost acknowledgement');})()).rejects.toThrow('lost acknowledgement');await b.reconcile(TEST_UID,now);expect((await expenses()).size).toBe(1);});
 it('catches up exact dates and replay does not change count',async()=>{await a.save(TEST_UID,template(),null,now);expect(await a.reconcile(TEST_UID,now)).toBe(3);expect(await b.reconcile(TEST_UID,now)).toBe(0);expect((await expenses()).docs.map(d=>new Date(d.data().dateMillis).toISOString())).toEqual(expect.arrayContaining(['2024-01-30T23:00:00.000Z','2024-02-28T23:00:00.000Z','2024-03-30T23:00:00.000Z']));});
 // AUS-202: a backlog larger than one pass's budget is reported as incomplete, so the
 // caller runs another pass instead of leaving the rest until the next online/visible event.
 it('reports a backlog past the per-pass budget, and the catch-up loop finishes it',async()=>{
  const daily={...template(),frequency:'daily' as const,startDate:'2024-03-17',nextDate:'2024-03-17'};
  await a.save(TEST_UID,daily,null,now);
  expect(await a.reconcile(TEST_UID,now)).toBe(20);
  expect(a.catchUpIncomplete(TEST_UID)).toBe(true);
  expect(await a.reconcile(TEST_UID,now)).toBe(5);
  expect(a.catchUpIncomplete(TEST_UID)).toBe(false);
  expect((await expenses()).size).toBe(25);
  // The same backlog through the loop syncRecurring uses: one trigger finishes it.
  await resetHarness();signInTestUser();categoryId=await expenseRepository.insertCategory({name:'Rent',iconName:'home',colorInt:1,transactionType:'expense',sortOrder:0});
  await a.save(TEST_UID,{...daily,categoryId},null,now);
  const {runCatchUp}=await import('@/services/catchUpLoop');
  const passes=await runCatchUp(async()=>{await a.reconcile(TEST_UID,now);return a.catchUpIncomplete(TEST_UID);},()=>true,()=>Promise.resolve());
  expect(passes).toBe(2);
  expect((await expenses()).size).toBe(25);
  expect(await b.reconcile(TEST_UID,now)).toBe(0);
 });
 it('a pass that only re-quarantines makes no progress and does not ask for another',async()=>{
  await a.save(TEST_UID,template(),null,now);
  expect(await a.reconcile(TEST_UID,now)).toBe(3);
  expect(a.catchUpIncomplete(TEST_UID)).toBe(false);
 });
 it('pause blocks generation and resume skips paused and earlier ungenerated days',async()=>{await a.save(TEST_UID,template(),null,now);let t=await latest();await a.save(TEST_UID,{...t,enabled:false},t.updatedAt,now);expect(await a.reconcile(TEST_UID,now)).toBe(0);t=await latest();await b.save(TEST_UID,{...t,enabled:true},t.updatedAt,now+1);expect((await latest()).nextDate).toBe('2024-04-30');expect(await a.reconcile(TEST_UID,now)).toBe(0);});
 it('edits only future transactions and moves category counters atomically',async()=>{await a.save(TEST_UID,template(),null,now);await a.materialize(TEST_UID,template().id,now);const original=(await expenses()).docs[0].data();const other=await expenseRepository.insertCategory({name:'Other',iconName:'home',colorInt:1,transactionType:'expense',sortOrder:1});let t=await latest();await a.save(TEST_UID,{...t,amount:17,note:'New',categoryId:other,startDate:'2024-01-05'},t.updatedAt,now);expect((await expenses()).docs[0].data()).toEqual(original);expect((await latest()).nextDate).toBe('2024-05-05');expect((await getDoc(doc(emulatorFirestore(),'users',TEST_UID,'categories',categoryId))).data()?.recurringTemplateCount).toBe(0);await b.reconcile(TEST_UID,Date.parse('2024-05-10'));expect((await expenses()).docs.some(d=>d.data().amount===17&&d.data().categoryId===other)).toBe(true);});
 it('delete retains generated history and receipts stop deleted transaction resurrection',async()=>{await a.save(TEST_UID,template(),null,now);await a.materialize(TEST_UID,template().id,now);const expense=(await expenses()).docs[0];await deleteDoc(expense.ref);await updateDoc(doc(emulatorFirestore(),'users',TEST_UID,'recurringTransactions',template().id),{nextIndex:0,nextDate:'2024-01-31'});await a.materialize(TEST_UID,template().id,now);expect((await expenses()).size).toBe(0);await a.reconcile(TEST_UID,now);const count=(await expenses()).size,t=await latest();await a.remove(TEST_UID,t.id,t.updatedAt);expect(await b.reconcile(TEST_UID,now)).toBe(0);expect((await expenses()).size).toBe(count);});
 it('ordinary month totals include generated recurring expenses',async()=>{await a.save(TEST_UID,template(),null,now);await a.reconcile(TEST_UID,now);expect(await expenseRepository.sumMonthExpenses(Date.parse('2024-03-01T00:00:00Z'),Date.parse('2024-04-01T00:00:00Z'))).toBe(15);});
 it('generated records remain independently editable',async()=>{await a.save(TEST_UID,template(),null,now);await a.materialize(TEST_UID,template().id,now);const original=(await expenses()).docs[0];await expenseRepository.updateExpense({...original.data(),id:original.id,amount:17,note:'Edited instance'} as import('@/models/types').Expense);expect((await getDoc(original.ref)).data()?.amount).toBe(17);expect((await latest()).amount).toBe(15);await b.reconcile(TEST_UID,now);expect((await getDoc(original.ref)).data()?.note).toBe('Edited instance');});
 it('offline reconciliation creates nothing until authoritative connection returns',async()=>{await a.save(TEST_UID,template(),null,now);const db=emulatorFirestore();await disableNetwork(db);try{await expect(a.reconcile(TEST_UID,now)).rejects.toThrow();}finally{await enableNetwork(db);}expect((await expenses()).size).toBe(0);expect(await a.reconcile(TEST_UID,now)).toBe(3);});
 it('gates direct materialization while the SDK is offline and retains the due occurrence', async () => {
  const due = { ...template(), endDate: '2024-01-31' };
  await a.save(TEST_UID, due, null, now);
  const db = emulatorFirestore();
  await disableNetwork(db);
  try {
   await expect(a.materialize(TEST_UID, due.id, now)).rejects.toMatchObject({ code: 'unavailable' });
  } finally {
   await enableNetwork(db);
  }
  expect((await expenses()).size).toBe(0);
  expect((await latest()).nextDate).toBe(due.nextDate);
  await a.materialize(TEST_UID, due.id, now);
  expect((await expenses()).size).toBe(1);
 });
 it('account switch rejects old-owner work and removes listener',async()=>{await a.save(TEST_UID,template(),null,now);let calls=0;const stop=a.observe(TEST_UID,()=>calls++);stop();useAuthStore.setState({user:{uid:'other',email:null,displayName:null,emailVerified:true}});await expect(a.reconcile(TEST_UID,now)).rejects.toThrow('AUTH_ACCOUNT_CHANGED');expect(calls).toBe(0);expect((await expenses()).size).toBe(0);});
 it('account deletion removes templates, receipts and generated history',async()=>{await a.save(TEST_UID,template(),null,now);await a.reconcile(TEST_UID,now);await expenseRepository.deleteAllUserData();expect((await a.getAll(TEST_UID)).length).toBe(0);expect((await getDocs(collection(emulatorFirestore(),'users',TEST_UID,'recurringOccurrences'))).size).toBe(0);expect((await expenses()).size).toBe(0);});
 it('category deletion blocks both active and paused templates',async()=>{await a.save(TEST_UID,template(),null,now);await expect(expenseRepository.deleteCategory(categoryId)).rejects.toThrow('CATEGORY_HAS_RECURRING');const t=await latest();await a.save(TEST_UID,{...t,enabled:false},t.updatedAt,now);await expect(expenseRepository.deleteCategory(categoryId)).rejects.toThrow('CATEGORY_HAS_RECURRING');});
});
