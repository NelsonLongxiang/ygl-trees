/**
 * Shared in-memory PostgreSQL emulator for the #205 S2 suites (moved out of verify-handback.spec.ts so the
 * `verify run --instance` suite can drive the same claim → accept → release path). Not a substitute for real PG.
 */
import type { DataSource } from "typeorm";

/**
 * Transactional in-memory PostgreSQL DataSource emulator supporting exact S2 queries,
 * rollback snapshots (for C5 fault injection), BigInt decimal generations, and clock expiry control.
 */
export function createMockPg(onSql?: (sql: string, state: any) => void, onCommit?: (state: any) => void) {
  let state = {
    meta: new Map<string, string>([
      ["verifier.registry_id", "reg_test000000000001"],
      ["verifier.registry_incarnation", "rinc_test000000000001"],
    ]),
    instances: new Map<string, { id: string; state: string; incarnation: string; binding_rev: number; pack: string; pack_version: string }>([
      ["vi_s2_1", { id: "vi_s2_1", state: "active", incarnation: "inc_1", binding_rev: 1, pack: "ygl-v-pr-gate", pack_version: "1.0.0" }],
      ["vi_s2_2", { id: "vi_s2_2", state: "active", incarnation: "inc_2", binding_rev: 1, pack: "ygl-v-pr-gate", pack_version: "1.0.0" }],
    ]),
    leases: new Map<string, { instance_id: string; generation: string; holder: string | null; attempt_id: string | null; terminal_run_id: string | null; is_live: boolean; updated: string }>([
      ["vi_s2_1", { instance_id: "vi_s2_1", generation: "9007199254740993", holder: "worker-a", attempt_id: "att_1", terminal_run_id: null, is_live: true, updated: "2026-12-06T00:00:00.000000Z" }],
    ]),
    runs: new Map<string, Record<string, any>>(),
    receipts: new Map<string, Record<string, any>>(),
    events: [] as Array<Record<string, any>>,
  };
  let nowTs = "2026-12-06T00:01:00.000000Z";

  const cloneState = () => ({
    meta: new Map(state.meta),
    instances: new Map([...state.instances.entries()].map(([k, v]) => [k, { ...v }])),
    leases: new Map([...state.leases.entries()].map(([k, v]) => [k, { ...v }])),
    runs: new Map([...state.runs.entries()].map(([k, v]) => [k, { ...v }])),
    receipts: new Map([...state.receipts.entries()].map(([k, v]) => [k, { ...v }])),
    events: state.events.map((e) => ({ ...e })),
  });

  async function execQuery(s: typeof state, sql: string, params: any[] = []): Promise<any> {
    const q = sql.trim();
    onSql?.(q, s);
    if (q.startsWith("SELECT generation::text AS generation FROM verifier_leases")) {
      const l = s.leases.get(params[0]);
      return l ? [{ generation: l.generation }] : [];
    }
    if (q.startsWith("SELECT instance_id FROM verifier_leases")) return s.leases.has(params[0]) ? [{ instance_id: params[0] }] : [];
    if (q.includes("INSERT INTO verifier_leases(")) {
      const [instId, holder, attemptId] = params;
      const cur = s.leases.get(instId);
      if (cur && cur.holder !== null && cur.is_live && cur.terminal_run_id === null) return [];
      const row = { instance_id: instId, generation: cur ? (BigInt(cur.generation) + 1n).toString() : "1", holder, attempt_id: attemptId, terminal_run_id: null, is_live: true, updated: nowTs };
      s.leases.set(instId, row);
      return [{ instance_id: instId, generation: row.generation, holder, attempt_id: attemptId, expires_at: "2099-01-01T00:00:00.000000Z", claimed_at: nowTs, updated: nowTs }];
    }
    if (q.includes("UPDATE verifier_leases SET expires_at=")) {
      const [instId, holder, gen] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen) && l.terminal_run_id === null && l.is_live) {
        return [[{ instance_id: instId, generation: l.generation, holder, attempt_id: l.attempt_id, expires_at: "2099-01-01T00:00:00.000000Z", claimed_at: nowTs, updated: nowTs }], 1];
      }
      return [[], 0];
    }
    if (q.startsWith("SELECT id,pack,pack_version FROM verifier_instances")) {
      const i = s.instances.get(params[0]);
      return i ? [{ id: i.id, pack: i.pack, pack_version: i.pack_version }] : [];
    }
    if (q.startsWith("SELECT id FROM verifier_packs")) return [];
    if (q.startsWith("INSERT INTO meta")) {
      if (!s.meta.has(params[0])) s.meta.set(params[0], params[1]);
      return [];
    }
    if (q.startsWith("SELECT key,value FROM meta")) {
      return [...s.meta.entries()].filter(([k]) => k === "verifier.registry_id" || k === "verifier.registry_incarnation").map(([key, value]) => ({ key, value }));
    }
    if (q.startsWith("SELECT op_id,instance_id,kind,actor")) {
      const r = s.receipts.get(params[0]);
      return r ? [{ ...r }] : [];
    }
    if (q.startsWith("SELECT id,state,incarnation")) {
      const i = s.instances.get(params[0]);
      return i ? [{ ...i }] : [];
    }
    if (q.startsWith("SELECT instance_id,generation::text AS generation,holder,attempt_id,terminal_run_id")) {
      const l = s.leases.get(params[0]);
      return l ? [{ ...l }] : [];
    }
    if (q.startsWith("SELECT generation::text AS generation,holder FROM verifier_leases")) {
      const l = s.leases.get(params[0]);
      return l ? [{ generation: l.generation, holder: l.holder }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,tuple_sha256,op_id FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r ? [{ id: r.id, instance_id: r.instance_id, tuple_sha256: r.tuple_sha256, op_id: r.op_id }] : [];
    }
    if (q.startsWith("SELECT id,instance_id,mode,publish_state,evidence_ref FROM verifier_runs")) {
      const r = s.runs.get(params[0]);
      return r && r.instance_id === params[1] ? [{ id: r.id, instance_id: r.instance_id, mode: r.mode, publish_state: r.publish_state, evidence_ref: r.evidence_ref }] : [];
    }
    if (q.includes("UPDATE verifier_leases SET terminal_run_id=$4")) {
      const [instId, holder, gen, runId, attemptId] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen) && l.attempt_id === attemptId && l.terminal_run_id === null && l.is_live) {
        l.terminal_run_id = runId;
        l.updated = nowTs;
        return [[{ generation: l.generation, updated: l.updated }], 1];
      }
      return [[], 0];
    }
    if (q.includes("UPDATE verifier_leases SET generation=generation+1,holder=NULL")) {
      const [instId, holder, gen] = params;
      const l = s.leases.get(instId);
      if (l && l.holder === holder && l.generation === String(gen)) {
        l.generation = (BigInt(l.generation) + 1n).toString();
        l.holder = null;
        l.attempt_id = null;
        l.is_live = false;
        l.updated = nowTs;
        return [[{ generation: l.generation, updated: l.updated }], 1];
      }
      return [[], 0];
    }
    if (q.startsWith("INSERT INTO verifier_runs")) {
      const [id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, lease_generation, attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, tuple_sha256] = params;
      if (s.runs.has(id)) { const err: any = new Error("duplicate run_id"); err.code = "23505"; throw err; }
      s.runs.set(id, { id, instance_id, verdict, judged_at, target_sha, payload_sha256, archive_sha256, executor, engine_version, created, mode: "s2", lease_generation: String(lease_generation), attempt_id, op_id, spec_id, spec_version, spec_sha256, evidence_ref, publish_state: "pending", tuple_sha256 });
      return [];
    }
    if (q.startsWith("UPDATE verifier_runs SET publish_state=$1")) {
      const [nextState, id, instId] = params;
      const r = s.runs.get(id);
      if (r && r.instance_id === instId) r.publish_state = nextState;
      return [];
    }
    if (q.startsWith("INSERT INTO verifier_op_receipts")) {
      const isAccept = q.includes("'accept'");
      const op_id = params[0];
      if (s.receipts.has(op_id)) { const err: any = new Error("duplicate op_id"); err.code = "23505"; throw err; }
      if (isAccept) {
        const [, instance_id, actor, request_sha256, generation, result_json, created] = params;
        s.receipts.set(op_id, { op_id, instance_id, kind: "accept", actor, request_sha256, generation: String(generation), outcome: "accepted", result_json, created });
      } else {
        const [, instance_id, kind, actor, request_sha256, generation, result_json, created] = params;
        s.receipts.set(op_id, { op_id, instance_id, kind, actor, request_sha256, generation: String(generation), outcome: "accepted", result_json, created });
      }
      return [];
    }
    if (q.startsWith("INSERT INTO events")) {
      s.events.push({ sql: q, params: [...params] });
      return [];
    }
    throw new Error(`Unhandled mock PG SQL: ${q}`);
  }

  const ds = {
    options: { type: "postgres" },
    query: (sql: string, params?: any[]) => execQuery(state, sql, params),
    transaction: async <T>(fn: (mgr: any) => Promise<T>): Promise<T> => {
      const snap = cloneState();
      const mgr = {
        connection: { options: { type: "postgres" } },
        query: (sql: string, params?: any[]) => execQuery(snap, sql, params),
        insert: async (_entity: unknown, row: Record<string, any>) => {
          snap.events.push({ ...row });
          return { identifiers: [{ id: row.id }] };
        },
      };
      const out = await fn(mgr);
      state = snap;
      onCommit?.(state);
      return out;
    },
  } as unknown as DataSource;

  return {
    ds,
    get state() { return state; },
    setNow(ts: string) { nowTs = ts; },
  };
}
