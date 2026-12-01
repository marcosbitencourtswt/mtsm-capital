/**
 * Bens (patrimônio): o que a família tem (carro, imóvel...) e, se ainda está pagando, quanto falta.
 * Bem "em pagamento" = tem dívidas ligadas (title.asset_id). Pago = valor do bem − o que falta nessas dívidas,
 * então a barra anda sozinha a cada pagamento lançado. Sem dívida ligada, vale o "já pago" informado
 * (sem informar, o bem conta como quitado).
 */
import type { Db } from "./db.js";
import { withTx } from "./db.js";
import { AppError, type Entity } from "./service.js";

export type AssetKind = "VEICULO" | "IMOVEL" | "EQUIPAMENTO" | "OUTRO";
export interface AssetInput {
  name?: string; kind?: AssetKind; details?: string | null; valueCents?: number | null; paidCents?: number | null;
  acquiredOn?: string | null; personId?: string | null; notes?: string | null; titleIds?: string[];
}
export interface AssetView {
  id: string; name: string; kind: AssetKind; details: string | null; valueCents: number | null; acquiredOn: string | null;
  personId: string | null; personName: string | null; notes: string | null;
  paidCents: number | null; openCents: number; progressPct: number | null; status: "QUITADO" | "EM_PAGAMENTO";
  nextDueDate: string | null; nextDueCents: number | null;
  titles: { id: string; counterparty: string; amountCents: number; openCents: number; dueDate: string | null }[];
}

/** Regra da barra, isolada para teste. */
export function assetProgress(valueCents: number | null, manualPaid: number | null, linked: number, openCents: number) {
  if (linked > 0) {
    if (valueCents == null) return { paidCents: null, progressPct: null, status: openCents > 0 ? "EM_PAGAMENTO" as const : "QUITADO" as const };
    const paid = Math.max(0, Math.min(valueCents, valueCents - openCents));
    return { paidCents: paid, progressPct: valueCents ? Math.round((paid / valueCents) * 1000) / 10 : 100, status: openCents > 0 ? "EM_PAGAMENTO" as const : "QUITADO" as const };
  }
  if (valueCents == null || manualPaid == null || manualPaid >= valueCents) return { paidCents: valueCents, progressPct: 100, status: "QUITADO" as const };
  return { paidCents: manualPaid, progressPct: valueCents ? Math.round((manualPaid / valueCents) * 1000) / 10 : 100, status: "EM_PAGAMENTO" as const };
}

export async function listAssets(db: Db, e: Entity): Promise<AssetView[]> {
  const assets = (await db.query(`SELECT a.*, a.acquired_on::text AS acq, p.name AS person_name FROM asset a LEFT JOIN person p ON p.id = a.person_id
    WHERE a.entity_code = $1 AND a.deleted_at IS NULL ORDER BY a.created_at`, [e])).rows;
  const titles = (await db.query(`SELECT t.id, t.asset_id, t.counterparty, t.amount_cents, t.due_date::text AS due,
      GREATEST(t.amount_cents - COALESCE((SELECT sum(s.amount_cents) FROM settlement s WHERE s.title_id = t.id AND s.deleted_at IS NULL), 0), 0)::bigint AS open
    FROM title t WHERE t.entity_code = $1 AND t.asset_id IS NOT NULL AND t.deleted_at IS NULL ORDER BY t.due_date NULLS LAST`, [e])).rows;
  return assets.map(a => {
    const mine = titles.filter(t => t.asset_id === a.id).map(t => ({ id: t.id as string, counterparty: t.counterparty as string, amountCents: Number(t.amount_cents), openCents: Number(t.open), dueDate: t.due as string | null }));
    const openCents = mine.reduce((s, t) => s + t.openCents, 0);
    const value = a.value_cents == null ? null : Number(a.value_cents), manual = a.paid_cents == null ? null : Number(a.paid_cents);
    const next = mine.find(t => t.openCents > 0 && t.dueDate) ?? null;
    return {
      id: a.id, name: a.name, kind: a.kind, details: a.details, valueCents: value, acquiredOn: a.acq, personId: a.person_id, personName: a.person_name, notes: a.notes,
      ...assetProgress(value, manual, mine.length, openCents), openCents: mine.length ? openCents : Math.max(0, (value ?? 0) - (manual ?? value ?? 0)),
      nextDueDate: next?.dueDate ?? null, nextDueCents: next?.openCents ?? null, titles: mine,
    };
  });
}

async function linkTitles(c: { query: Db["query"] }, e: Entity, assetId: string, ids: string[]) {
  const uniq = [...new Set(ids)];
  if (uniq.length) {
    const ok = (await c.query(`SELECT id FROM title WHERE entity_code = $1 AND kind = 'PAYABLE' AND deleted_at IS NULL AND id = ANY($2::uuid[])`, [e, uniq])).rows.length;
    if (ok !== uniq.length) throw new AppError(422, "TITLES", "Alguma dívida escolhida não existe ou não é conta a pagar.");
  }
  await c.query(`UPDATE title SET asset_id = NULL WHERE entity_code = $1 AND asset_id = $2 AND NOT (id = ANY($3::uuid[]))`, [e, assetId, uniq]);
  if (uniq.length) await c.query(`UPDATE title SET asset_id = $2 WHERE entity_code = $1 AND id = ANY($3::uuid[])`, [e, assetId, uniq]);
}

const clean = (v: string | null | undefined) => (v == null ? null : v.trim() || null);
const COLS: Record<string, string> = { name: "name", kind: "kind", details: "details", valueCents: "value_cents", paidCents: "paid_cents", acquiredOn: "acquired_on", personId: "person_id", notes: "notes" };

export async function createAsset(db: Db, e: Entity, i: AssetInput) {
  if (!i.name?.trim()) throw new AppError(422, "NAME_REQUIRED", "Informe o nome do bem.");
  return withTx(db, async c => {
    const r = await c.query(`INSERT INTO asset (entity_code, name, kind, details, value_cents, paid_cents, acquired_on, person_id, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [e, i.name!.trim(), i.kind ?? "OUTRO", clean(i.details), i.valueCents ?? null, i.paidCents ?? null, i.acquiredOn ?? null, i.personId ?? null, clean(i.notes)]);
    const id = r.rows[0].id as string;
    if (i.titleIds) await linkTitles(c, e, id, i.titleIds);
    return { id };
  });
}

export async function updateAsset(db: Db, e: Entity, id: string, p: AssetInput) {
  return withTx(db, async c => {
    const sets: string[] = [], vals: unknown[] = [id, e];
    for (const [k, col] of Object.entries(COLS)) if (k in p) {
      const v = p[k as keyof AssetInput];
      vals.push(k === "name" ? (v as string).trim() : typeof v === "string" ? clean(v) : v ?? null); sets.push(`${col} = $${vals.length}`);
    }
    const r = sets.length
      ? await c.query(`UPDATE asset SET ${sets.join(", ")} WHERE id = $1 AND entity_code = $2 AND deleted_at IS NULL`, vals)
      : await c.query(`SELECT 1 FROM asset WHERE id = $1 AND entity_code = $2 AND deleted_at IS NULL`, [id, e]);
    if (!r.rowCount) throw new AppError(404, "NOT_FOUND", "Bem não encontrado.");
    if (p.titleIds) await linkTitles(c, e, id, p.titleIds);
    return { id };
  });
}

export async function deleteAsset(db: Db, e: Entity, id: string) {
  return withTx(db, async c => {
    const r = await c.query(`UPDATE asset SET deleted_at = now() WHERE id = $1 AND entity_code = $2 AND deleted_at IS NULL`, [id, e]);
    if (!r.rowCount) throw new AppError(404, "NOT_FOUND", "Bem não encontrado.");
    await c.query(`UPDATE title SET asset_id = NULL WHERE entity_code = $1 AND asset_id = $2`, [e, id]);
  });
}
