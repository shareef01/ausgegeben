import type { ReplaceFaultHooks } from '@/services/backupReplace';

type Kind = 'read' | 'write' | 'delete';
type Budget = Record<Kind, number>;

export function quotaExhausted(kind: Kind) {
  return Object.assign(new Error(`Synthetic ${kind} quota exhausted`), { code: 'resource-exhausted' });
}

/** Charge capacity before IO and make exhaustion sticky until the next window. */
export function restoreQuotaWindow(capacity: Budget) {
  const charged = { read: 0, write: 0, delete: 0 };
  const blocked = new Set<Kind>();
  let delivered = 0;
  let commits = 0;
  const charge = (cost: Partial<Budget>) => {
    const kinds = Object.keys(cost) as Kind[];
    for (const kind of kinds) {
      if (!cost[kind]) continue;
      if (blocked.has(kind) || charged[kind] + cost[kind] > capacity[kind]) {
        blocked.add(kind);
        throw quotaExhausted(kind);
      }
    }
    for (const kind of kinds) charged[kind] += cost[kind]!;
  };
  const faults: ReplaceFaultHooks = {
    beforeIo(kind, _checkpoint, units) {
      if (kind === 'read' && units) charge({ read: units });
    },
    onExpenseRead(documents) { delivered += documents; },
    beforeExpenseCommit({ writes, deletes }) { charge({ write: writes, delete: deletes }); },
    afterExpenseCommit() { commits++; },
  };
  return { faults, charged, blocked, get delivered() { return delivered; }, get commits() { return commits; } };
}
