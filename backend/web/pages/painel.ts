/** Painel: para onde vai o dinheiro, o que vence e as dívidas. Lançar fica no botão "+" (lancar.ts). */
import { type Title, getEntity, api } from "../api.js";
import { type Pending, pendingCard } from "./combinados.js";
import { type DebtSummary, debtBoard } from "./bancos.js";
import { st, isGuardian, isRoot, catLabel } from "../core.js";
import { type Budget } from "./orcamento.js";
import { type PReq } from "./pedidos.js";
import { esc, money, today, br, daysLeft, monthLabel } from "../fmt.js";
import { pjCards } from "./pj.js";

/* ===================== Painel ===================== */
export interface Dashboard {
  payableOpenCents: number; receivableOpenCents: number; projectedBalanceCents: number; debtOpenCents: number; debtInterestCents: number;
  overdue: Title[]; missingValue: Title[]; nextDue: Title[];
  debtPriority: { id: string; counterparty: string; rateBp: number; openCents: number; dueDate: string | null }[];
  thisMonth: { incomeCents: number; expenseCents: number; resultCents: number; cashBalanceCents: number } | null;
  cashCents: number; hasCashAccounts: boolean; cashPending: number; payableMonthCents: number; debtTotalCents: number;
}
export interface Spending { month: string; totalCents: number; fixedCents: number; variableCents: number; lastMonthTotalCents: number;
  items: { category: string; cents: number; lastMonthCents: number; avg3Cents: number; fixed: boolean }[];
  cut: { category: string; cents: number; avg3Cents: number; aboveAvgCents: number }[]; }
export async function painel() {
  const personal = getEntity() === "personal";
  const [d, sp, pays, bud] = await Promise.all([api<Dashboard>("/dashboard"), api<Spending>("/spending").catch(() => null),
    api<Title[]>("/titles?kind=PAYABLE&status=open").catch(() => [] as Title[]), api<Budget>("/budget").catch(() => null)]);
  st.budgetCache = bud;
  const ds = personal ? await api<DebtSummary>("/debts/summary").catch(() => null) : null;
  st.pendingCache = personal && isGuardian() ? await api<Pending[]>("/conduct/pending").catch(() => []) : [];
  const waitingReq = personal && isGuardian() ? (await api<PReq[]>("/requests").catch(() => [] as PReq[])).filter(r => r.status === "PENDING" && r.requestedBy !== st.me?.id) : [];
  // Contas de consumo sem dono fixo na categoria "Outros": muitas vezes são empréstimos cadastrados como conta.
  const suspects = pays.filter(t => t.nature === "EXPENSE" && t.category === "OUTROS" && !t.recurrenceId);
  const kpi = (l: string, v: string, sub = "", cls = "", hero = false) =>
    `<div class="card kpi${hero ? " hero" : ""}"><div class="l">${l}</div><div class="v ${cls}">${v}</div>${sub ? `<div class="muted">${sub}</div>` : ""}</div>`;
  const delta = sp && sp.lastMonthTotalCents ? sp.totalCents - sp.lastMonthTotalCents : null;
  const limit = new Map((bud?.items ?? []).map(i => [i.category, i.limitCents]));
  const maxCat = Math.max(1, ...(sp?.items ?? []).map(i => i.cents));
  const due = d.nextDue.filter(t => t.kind === "PAYABLE"), dueTotal = due.reduce((s, t) => s + t.openCents, 0);
  return `
  ${d.overdue.length ? `<div class="alert danger"><b>${d.overdue.length} conta(s) vencida(s):</b> ${d.overdue.slice(0, 4).map(t => `${esc(t.counterparty)} ${money(t.openCents)}`).join(" · ")}${d.overdue.length > 4 ? " …" : ""}
    <button class="sm" data-goto="pagar">Ver</button></div>` : ""}
  ${d.missingValue.length ? `<div class="alert"><b>Sem valor:</b> ${d.missingValue.map(t => `<button class="ghost sm" data-edit="${t.id}">${esc(t.counterparty)}</button>`).join(" ")} <span class="muted">toque para informar</span></div>` : ""}
  ${personal && suspects.length ? `<div class="alert"><b>${suspects.length} conta(s) em "Outros" podem ser empréstimos</b> (ex.: dinheiro de uma pessoa). Se forem, converta: o pagamento deixa de contar como gasto e passa a abater a dívida.
    <button class="sm" data-convert>Revisar</button></div>` : ""}
  ${waitingReq.length ? `<div class="alert"><b>${waitingReq.length} pedido(s) de compra aguardando você.</b> <button class="sm" data-goto="pedidos">Decidir</button></div>` : ""}
  ${pendingCard(st.pendingCache)}
  ${!personal && isRoot() ? await pjCards() : ""}
  <div class="grid kpis">
    ${kpi(`Gasto em ${monthLabel(sp?.month ?? today().slice(0, 7)).toLowerCase()}`, money(sp?.totalCents ?? 0),
      delta == null ? "inclui contas do mês ainda não pagas" : `${delta > 0 ? "▲" : "▼"} ${money(Math.abs(delta))} vs mês passado`, "", true)}
    ${d.hasCashAccounts ? kpi("Em contas", money(d.cashCents), `depois de pagar tudo: <b class="${d.projectedBalanceCents < 0 ? "neg" : ""}">${money(d.projectedBalanceCents)}</b>${d.cashPending ? `<br><button class="ghost sm" data-goto="bancos">${d.cashPending} conta(s) sem saldo</button>` : ""}`, d.cashCents < 0 ? "neg" : "")
      : kpi("Em contas", "—", `<button class="ghost sm" data-goto="bancos">${d.cashPending ? `Informar saldo de ${d.cashPending} conta(s)` : "Cadastrar saldo dos bancos"}</button>`)}
    ${kpi("A pagar até o fim do mês", money(d.payableMonthCents), "inclui as atrasadas")}
    ${kpi("Dívidas", money(d.debtTotalCents), "empréstimos + faturas em aberto", d.debtTotalCents ? "neg" : "")}
  </div>
  ${sp && sp.items.length ? `<div class="card"><div class="row spread"><h3 style="margin:0">Para onde foi o dinheiro</h3><button class="ghost sm" data-goto="indicadores">Mais detalhes</button></div>
    <div class="split" title="Fixas × variáveis"><span style="flex:${sp.fixedCents || 0.0001}" class="fx"></span><span style="flex:${sp.variableCents || 0.0001}" class="vr"></span></div>
    <div class="row spread muted" style="font-size:13px"><span><i class="sw fx"></i>Fixas ${money(sp.fixedCents)}</span><span><i class="sw vr"></i>Variáveis (dá para cortar) ${money(sp.variableCents)}</span></div>
    <ul class="cats">${sp.items.filter(i => i.cents > 0).map(i => {
      const lim = limit.get(i.category), diff = i.avg3Cents ? i.cents - i.avg3Cents : 0;
      return `<li><div class="row spread"><span>${esc(catLabel(i.category))}${i.fixed ? ` <span class="chip">fixa</span>` : ""}</span><b>${money(i.cents)}</b></div>
        <div class="bar"><span style="width:${Math.round(i.cents * 100 / maxCat)}%" class="${i.fixed ? "fx" : "vr"}"></span></div>
        <div class="muted" style="font-size:12px">${Math.round(i.cents * 100 / Math.max(1, sp.totalCents))}% do total${i.avg3Cents ? ` · média ${money(i.avg3Cents)}${diff > 0 ? ` <span class="neg">(+${money(diff)})</span>` : ""}` : ""}${lim ? ` · orçado ${money(lim)}${i.cents > lim ? ` <span class="neg">estourou</span>` : ""}` : ""}</div></li>`;
    }).join("")}</ul></div>
  <div class="card"><h3>Onde dá para cortar</h3>${sp.cut.length ? `<ol class="cut">${sp.cut.map(c => `<li><b>${esc(catLabel(c.category))}</b>: ${money(c.cents)} este mês${c.aboveAvgCents > 0
      ? `, <span class="neg">${money(c.aboveAvgCents)} acima da sua média</span>. Voltar à média já economiza isso.` : `. É um dos maiores gastos variáveis: cortar 20% economiza ${money(Math.round(c.cents * 0.2))}.`}</li>`).join("")}</ol>`
    : `<p class="muted">Ainda não há gastos variáveis no mês. Lance pelo botão <b>+</b> o que comprar no dia a dia.</p>`}</div>`
  : `<div class="card"><h3>Para onde foi o dinheiro</h3><p class="muted">Nenhum gasto neste mês ainda. Toque no botão <b>+</b> e lance "comprei isso por tanto": aqui aparece em que você mais gasta e onde dá para cortar.</p></div>`}
  <div class="card"><div class="row spread"><h3 style="margin:0">Próximos 30 dias</h3><span class="muted">${due.length} conta(s) · <b>${money(dueTotal)}</b></span></div>
    ${due.length ? `<ul class="due">${due.map(t => { const dl = daysLeft(t.dueDate); return `<li><span>${esc(t.counterparty)}${t.nature === "DEBT" ? ` <span class="chip">dívida</span>` : ""}</span>
      <span class="muted">${br(t.dueDate)}</span>${dl ? `<span class="chip ${dl.cls}">${dl.txt}</span>` : ""}<b>${money(t.openCents)}</b></li>`; }).join("")}</ul>` : `<p class="muted">Nada vence nos próximos 30 dias.</p>`}</div>
  ${ds ? debtBoard(ds) : ""}`;
}
