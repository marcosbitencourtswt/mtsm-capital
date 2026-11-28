/**
 * "Para onde vai o dinheiro": custo do mês por categoria, fixo × variável, comparação com o mês passado
 * e com a média dos 3 meses anteriores, e onde dá para cortar.
 * Conta o que foi PAGO no mês + contas de consumo (EXPENSE) do mês ainda em aberto — assim o custo
 * da casa aparece inteiro mesmo antes de pagar. Dívida e fatura de cartão NÃO entram (pagar dívida não é gasto;
 * as compras no cartão já entram quando lançadas).
 */
import type { Db } from "./db.js";
import type { Entity } from "./service.js";
import { addMonths, todaySP } from "./domain/finance.js";

/** Categorias que normalmente são contas fixas (não dá para cortar no dia a dia). */
export const FIXED_CATS = ["MORADIA", "AGUA", "LUZ", "INTERNET", "FIXO", "ASSINATURAS", "EDUCACAO", "MESADA", "IMPOSTOS"];

async function byCategory(db: Db, e: Entity, month: string) {
  const start = `${month}-01`, end = addMonths(month, 1).slice(0, 10);
  const rows = (await db.query(`
    SELECT category, sum(v)::bigint AS v, bool_or(rec) AS rec FROM (
      SELECT t.category, s.amount_cents AS v, t.recurrence_id IS NOT NULL AS rec
        FROM settlement s JOIN title t ON t.id = s.title_id
       WHERE t.entity_code = $1 AND t.kind = 'PAYABLE' AND t.nature = 'EXPENSE' AND s.method <> 'DISCOUNT'
         AND s.deleted_at IS NULL AND t.deleted_at IS NULL AND s.paid_on >= $2::date AND s.paid_on < $3::date
      UNION ALL
      SELECT t.category, GREATEST(t.amount_cents - COALESCE((SELECT sum(x.amount_cents) FROM settlement x WHERE x.title_id = t.id AND x.deleted_at IS NULL), 0), 0),
             t.recurrence_id IS NOT NULL
        FROM title t
       WHERE t.entity_code = $1 AND t.kind = 'PAYABLE' AND t.nature = 'EXPENSE' AND t.deleted_at IS NULL AND t.card_bill_id IS NULL
         AND COALESCE(t.competence_month, t.due_date) >= $2::date AND COALESCE(t.competence_month, t.due_date) < $3::date
    ) x GROUP BY category`, [e, start, end])).rows;
  return new Map(rows.map(r => [r.category as string, { cents: Number(r.v), recurring: !!r.rec }]));
}

export async function spending(db: Db, e: Entity, month = todaySP().slice(0, 7)) {
  const m = month.slice(0, 7);
  const prevs = [1, 2, 3].map(k => addMonths(m, -k).slice(0, 7));
  const [cur, ...past] = await Promise.all([byCategory(db, e, m), ...prevs.map(p => byCategory(db, e, p))]);
  const cats = new Set([...cur.keys(), ...past.flatMap(p => [...p.keys()])]);
  const items = [...cats].map(c => {
    const now = cur.get(c)?.cents ?? 0, last = past[0]!.get(c)?.cents ?? 0;
    const avg3 = Math.round(past.reduce((s, p) => s + (p.get(c)?.cents ?? 0), 0) / 3);
    const fixed = FIXED_CATS.includes(c) || !!cur.get(c)?.recurring;
    return { category: c, cents: now, lastMonthCents: last, avg3Cents: avg3, fixed };
  }).filter(i => i.cents > 0 || i.lastMonthCents > 0).sort((a, b) => b.cents - a.cents);
  const total = items.reduce((s, i) => s + i.cents, 0), fixedCents = items.filter(i => i.fixed).reduce((s, i) => s + i.cents, 0);
  const lastTotal = items.reduce((s, i) => s + i.lastMonthCents, 0);
  // Onde cortar: só variáveis, as que mais pesam e as que subiram em relação à média.
  const cut = items.filter(i => !i.fixed && i.cents > 0)
    .map(i => ({ ...i, aboveAvgCents: i.avg3Cents ? i.cents - i.avg3Cents : 0 }))
    .sort((a, b) => (b.aboveAvgCents - a.aboveAvgCents) || (b.cents - a.cents)).slice(0, 3);
  return { month: m, totalCents: total, fixedCents, variableCents: total - fixedCents, lastMonthTotalCents: lastTotal, items, cut };
}
