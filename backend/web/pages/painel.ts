/** Painel: para onde vai o dinheiro, o que vence e as dívidas. Lançar fica no botão "+" (lancar.ts). */
import { type Title, getEntity, api } from "../api.js";
import { type Pending, pendingCard } from "./combinados.js";
import { type Acc } from "./bancos.js";
import { bankBadge } from "../banks.js";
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
  thisMonth: { incomeCents: number; expenseCents: number; resultCents: number; cashBalanceCents: number; interestPaidCents: number; amortizationCents: number } | null;
  cashCents: number; hasCashAccounts: boolean; cashPending: number; payableMonthCents: number; debtTotalCents: number;
}
export interface Spending { month: string; totalCents: number; fixedCents: number; variableCents: number; lastMonthTotalCents: number;
  items: { category: string; cents: number; lastMonthCents: number; avg3Cents: number; fixed: boolean }[];
  cut: { category: string; cents: number; avg3Cents: number; aboveAvgCents: number }[]; }
export async function painel() {
  const personal = getEntity() === "personal";
  const [d, sp, pays, bud, accs] = await Promise.all([api<Dashboard>("/dashboard"), api<Spending>("/spending").catch(() => null),
    api<Title[]>("/titles?kind=PAYABLE&status=all").catch(() => [] as Title[]), api<Budget>("/budget").catch(() => null), api<Acc[]>("/accounts").catch(() => [] as Acc[])]);
  st.budgetCache = bud;
  st.pendingCache = personal && isGuardian() ? await api<Pending[]>("/conduct/pending").catch(() => []) : [];
  const waitingReq = personal && isGuardian() ? (await api<PReq[]>("/requests").catch(() => [] as PReq[])).filter(r => r.status === "PENDING" && r.requestedBy !== st.me?.id) : [];
  // Contas de consumo sem dono fixo na categoria "Outros": muitas vezes são empréstimos cadastrados como conta.
  // Contas em "Outros" (abertas ou pagas há pouco) que podem ser empréstimos cadastrados como conta.
  const since = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  const suspects = pays.filter(t => t.nature === "EXPENSE" && t.category === "OUTROS" && !t.recurrenceId && !t.cardBillId && (t.status !== "SETTLED" || (t.dueDate ?? "") >= since));
  const delta = sp && sp.lastMonthTotalCents ? sp.totalCents - sp.lastMonthTotalCents : null;
  const maxCat = Math.max(1, ...(sp?.items ?? []).map(i => i.cents));
  const live = accs.filter(a => a.active);
  const cash = live.filter(a => a.type === "CHECKING" || a.type === "CASH"), inv = live.filter(a => a.type === "SAVINGS" || a.type === "INVESTMENT");
  const cards = live.filter(a => a.type === "CARD"), loans = live.filter(a => a.type === "LOAN");
  const sumBal = (l: Acc[]) => l.filter(a => !a.pending).reduce((t, a) => t + (a.balanceCents ?? 0), 0);
  const tile = (go: string, label: string, value: string, sub: string, list: Acc[], cls = "") => `<button class="tile" data-goto="${go}">
    <span class="t-l">${label}</span><span class="t-v ${cls}">${value}</span><span class="t-s">${sub}</span>
    <span class="t-b">${list.slice(0, 5).map(a => bankBadge(a.institution ?? a.name, 22)).join("")}</span></button>`;
  const m = d.thisMonth, inCents = m?.incomeCents ?? 0;
  const debtPaid = (m?.amortizationCents ?? 0) + (m?.interestPaidCents ?? 0);
  const result = inCents - (sp?.totalCents ?? 0) - debtPaid;
  const due = d.nextDue.filter(t => t.kind === "PAYABLE"), dueTotal = due.reduce((s, t) => s + t.openCents, 0);
  return `
  ${d.overdue.length ? `<div class="alert danger"><b>${d.overdue.length} conta(s) vencida(s):</b> ${d.overdue.slice(0, 4).map(t => `${esc(t.counterparty)} ${money(t.openCents)}`).join(" · ")}${d.overdue.length > 4 ? " …" : ""}
    <button class="sm" data-goto="pagar">Ver</button></div>` : ""}
  ${d.missingValue.length ? `<div class="alert"><b>Sem valor:</b> ${d.missingValue.map(t => `<button class="ghost sm" data-edit="${t.id}">${esc(t.counterparty)}</button>`).join(" ")} <span class="muted">toque para informar</span></div>` : ""}
  ${personal && suspects.length ? `<div class="alert"><b>${suspects.length} conta(s) em "Outros" podem ser empréstimos</b> (ex.: dinheiro de uma pessoa), inclusive as já pagas. Se forem, converta: o que você pagou deixa de contar como gasto e passa a abater a dívida.
    <button class="sm" data-convert>Revisar</button></div>` : ""}
  ${waitingReq.length ? `<div class="alert"><b>${waitingReq.length} pedido(s) de compra aguardando você.</b> <button class="sm" data-goto="pedidos">Decidir</button></div>` : ""}
  ${pendingCard(st.pendingCache)}
  ${!personal && isRoot() ? await pjCards() : ""}
  <div class="tiles">
    ${tile("bancos", "Contas", cash.some(a => !a.pending) ? money(sumBal(cash)) : "—", cash.length ? `${cash.length} conta(s)${cash.some(a => a.pending) ? ` · ${cash.filter(a => a.pending).length} sem saldo` : ""}` : "cadastre seus bancos", cash)}
    ${tile("bancos", "Cartões", money(cards.reduce((t, a) => t + a.openCents, 0)), cards.length ? `disponível ${money(cards.reduce((t, a) => t + Math.max(0, a.availableLimitCents ?? 0), 0))}` : "nenhum cartão", cards, "neg")}
    ${tile("bancos", "Investimentos", money(sumBal(inv)), inv.length ? `${inv.length} aplicação(ões)` : "nenhum ainda", inv)}
    ${tile("dividas", "Dívidas", money(d.debtOpenCents), `${loans.filter(a => a.openCount > 0).length} credor(es) em aberto`, loans, d.debtOpenCents ? "neg" : "")}
  </div>
  <div class="card month-sum"><div class="row spread"><h3 style="margin:0">${monthLabel(sp?.month ?? today().slice(0, 7))} em números</h3>
</div>
    <div class="ms-grid">
      <div><div class="l">Entrou</div><div class="v pos">${money(inCents)}</div></div>
      <div><div class="l">Gastos</div><div class="v">${money(sp?.totalCents ?? 0)}</div><div class="muted">fixas ${money(sp?.fixedCents ?? 0)} · dia a dia ${money(sp?.variableCents ?? 0)}</div></div>
      <div><div class="l">Pagou de dívidas</div><div class="v">${money(debtPaid)}</div><div class="muted">${money(m?.interestPaidCents ?? 0)} foram juros</div></div>
      ${inCents ? `<div><div class="l">${result < 0 ? "Faltou" : "Sobrou"}</div><div class="v ${result < 0 ? "neg" : "pos"}">${money(Math.abs(result))}</div><div class="muted">entrou − gastos − dívidas</div></div>`
        : `<div><div class="l">Sobrou / faltou</div><div class="v muted">—</div><div class="muted">lance o que entrou no mês (botão + → Receita)</div></div>`}
      <div><div class="l">Devo</div><div class="v ${d.debtTotalCents ? "neg" : ""}">${money(d.debtTotalCents)}</div><div class="muted">a pagar até o fim do mês ${money(d.payableMonthCents)}</div></div>
    </div>
    ${delta != null ? `<p class="muted" style="margin:8px 0 0">Gastos ${delta > 0 ? "▲" : "▼"} ${money(Math.abs(delta))} em relação ao mês passado. Os gastos incluem as contas do mês ainda não pagas.</p>` : `<p class="muted" style="margin:8px 0 0">Os gastos incluem as contas do mês ainda não pagas.</p>`}
  </div>
  ${sp && sp.items.length ? `<div class="card"><div class="row spread"><h3 style="margin:0">Para onde foi o dinheiro</h3><button class="ghost sm" data-goto="indicadores">Mais detalhes</button></div>
    <div class="split" title="Fixas × variáveis"><span style="flex:${sp.fixedCents || 0.0001}" class="fx"></span><span style="flex:${sp.variableCents || 0.0001}" class="vr"></span></div>
    <div class="row spread muted" style="font-size:13px"><span><i class="sw fx"></i>Fixas ${money(sp.fixedCents)}</span><span><i class="sw vr"></i>Variáveis (dá para cortar) ${money(sp.variableCents)}</span></div>
    <ul class="cats">${sp.items.filter(i => i.cents > 0).map(i => {
      const diff = i.avg3Cents ? i.cents - i.avg3Cents : 0;
      return `<li><div class="row spread"><span>${esc(catLabel(i.category))}${i.fixed ? ` <span class="chip">fixa</span>` : ""}</span><b>${money(i.cents)}</b></div>
        <div class="bar"><span style="width:${Math.round(i.cents * 100 / maxCat)}%" class="${i.fixed ? "fx" : "vr"}"></span></div>
        <div class="muted" style="font-size:12px">${Math.round(i.cents * 100 / Math.max(1, sp.totalCents))}% do total${i.avg3Cents ? ` · média ${money(i.avg3Cents)}${diff > 0 ? ` <span class="neg">(+${money(diff)})</span>` : ""}` : ""}</div></li>`;
    }).join("")}</ul></div>
  <div class="card"><h3>Onde dá para cortar</h3>${sp.cut.length ? `<ol class="cut">${sp.cut.map(c => `<li><b>${esc(catLabel(c.category))}</b>: ${money(c.cents)} este mês${c.aboveAvgCents > 0
      ? `, <span class="neg">${money(c.aboveAvgCents)} acima da sua média</span>. Voltar à média já economiza isso.` : `. É um dos maiores gastos variáveis: cortar 20% economiza ${money(Math.round(c.cents * 0.2))}.`}</li>`).join("")}</ol>`
    : `<p class="muted">Ainda não há gastos variáveis no mês. Lance pelo botão <b>+</b> o que comprar no dia a dia.</p>`}</div>`
  : `<div class="card"><h3>Para onde foi o dinheiro</h3><p class="muted">Nenhum gasto neste mês ainda. Toque no botão <b>+</b> e lance "comprei isso por tanto": aqui aparece em que você mais gasta e onde dá para cortar.</p></div>`}
  <div class="card"><div class="row spread"><h3 style="margin:0">Próximos 30 dias</h3><span class="muted">${due.length} conta(s) · <b>${money(dueTotal)}</b></span></div>
    ${due.length ? `<ul class="due">${due.map(t => { const dl = daysLeft(t.dueDate); return `<li><span>${esc(t.counterparty)}${t.nature === "DEBT" ? ` <span class="chip">dívida</span>` : ""}</span>
      <span class="muted">${br(t.dueDate)}</span>${dl ? `<span class="chip ${dl.cls}">${dl.txt}</span>` : ""}<b>${money(t.openCents)}</b></li>`; }).join("")}</ul>` : `<p class="muted">Nada vence nos próximos 30 dias.</p>`}</div>
`;
}
