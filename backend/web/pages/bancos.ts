/** Gerado ao separar a tela em módulos: pages/bancos. */
import { esc, money, br, moneyInput, today, daysLeft } from "../fmt.js";
import { rateOf as implicitRate } from "../juros.js";
import { bankBadge } from "../banks.js";
import { st, isAdmin, dlgForm, str, openDialog, centsOf, toast } from "../core.js";
import { api, ApiError, type Title } from "../api.js";

/* ===================== Tipos e utilitários de bancos/dívidas ===================== */
export type AccType = "CHECKING" | "SAVINGS" | "INVESTMENT" | "CARD" | "LOAN" | "CASH";
export interface Acc { id: string; type: AccType; name: string; institution: string | null; ownerPersonId: string | null; ownerName: string; active: boolean; notes: string | null;
  monthlyRateBp: number | null; rateSource: string | null; creditLimitCents: number | null; closingDay: number | null; dueDay: number | null;
  openingBalanceCents: number; openingDate: string; balanceCents: number | null; openCents: number; openCount: number; availableLimitCents: number | null;
  overdueCents: number; overdueCount: number; maxDaysOverdue: number; negativado: boolean; pending: boolean;
  nextDueDate: string | null; nextDueCents: number | null; daysToNext: number | null; }
export interface Contact { id: string; name: string; kind: "EMPRESA" | "PESSOA"; email: string | null; phone: string | null; notes: string | null; products: number;
  openCents: number; openCount: number; nextDue: string | null; daysToNext: number | null; }
const dChip = (iso: string | null) => { const d = daysLeft(iso); return d ? `<span class="chip ${d.cls}">⏳ ${d.txt}</span>` : ""; };
export interface OwnerRow { personId: string | null; name: string; cashCents: number; savedCents: number; cardsOpenCents: number; cardsLimitFreeCents: number;
  debtCents: number; overdueCents: number; overdueCount: number; maxDaysOverdue: number; netWorthCents: number; }
export interface Payoff { totalCents: number; unknownRates: number; monthlyInterestCents: number;
  owners: { name: string; openCents: number; monthlyInterestCents: number; overdueCount: number; negativados: number; unknownRates: number; count: number }[];
  items: { titleId: string; name: string; ownerName: string; nature: string; openCents: number; dueDate: string | null; negativado: boolean; monthlyInterestCents: number | null;
  daysOverdue: number; monthlyRateBp: number | null; institution: string | null; reasons: string[] }[]; }
export const ACC_TYPE: Record<AccType, string> = { CHECKING: "Conta / carteira digital", SAVINGS: "Poupança / reserva", INVESTMENT: "Investimento", CARD: "Cartão de crédito", LOAN: "Empréstimo ou dívida (banco, loja ou pessoa)", CASH: "Dinheiro em espécie" };
export const BANKS = ["Nubank", "Inter", "Itaú", "Bradesco", "Banco do Brasil", "Caixa", "Santander", "C6 Bank", "Mercado Pago", "PicPay", "PagBank", "Cora", "Neon", "Will Bank",
  "Banco Pan", "Sicoob", "Sicredi", "BTG", "XP", "Renner (Realize)", "Riachuelo", "C&A", "Magalu", "Casas Bahia", "Americanas", "Carrefour", "Atacadão", "Assaí"];
export const isCashAcc = (t: AccType) => t === "CHECKING" || t === "SAVINGS" || t === "INVESTMENT" || t === "CASH";
export const rateTxt = (bp: number | null) => (bp == null ? "juros não informado" : `${(bp / 100).toLocaleString("pt-BR")}% ao mês`);
export const STRATEGY = { juros: ["Menos juros", "Atrasados e depois os juros mais altos. Economiza mais dinheiro."],
  rapidas: ["Vitórias rápidas", "Menores primeiro. Fecha dívidas rápido e dá fôlego."],
  nome: ["Limpar o nome", "Negativadas e as atrasadas há mais tempo primeiro."] } as const;

/* ===================== Painel de dívidas ===================== */
export interface DebtRow { personId: string | null; name: string; owedCents: number; debtOpenCents: number; cardsOpenCents: number; paidCents: number; paidThisMonthCents: number;
  progressPct: number; count: number; overdueCount: number; overdueCents: number; negativados: number; monthlyInterestCents: number; unknownRates: number; savedCents: number; }
export interface Conquest { id: string; name: string; valueCents: number | null; paidCents: number | null; openCents: number; progressPct: number | null; nextDueDate: string | null; nextDueCents: number | null; }
export interface DebtSummary { owners: DebtRow[]; total: DebtRow; conquests?: Conquest[]; conquestsOpenCents?: number; }
/** Conquistas em andamento: bens ainda sendo pagos (ex.: o carro). Ficam à parte das dívidas, sem sumir. */
export function conquestBoard(d: DebtSummary) {
  const list = d.conquests ?? [];
  if (!list.length) return "";
  return `<h3 style="margin-top:20px">Conquistas em andamento</h3>
  <p class="muted">Bens que você está pagando. Ficam fora do total de dívidas e da ordem para quitar, mas continuam nas contas a pagar.</p>
  <div class="debts">${list.map(c => { const pct = c.progressPct ?? 0; return `<button type="button" class="card debt" data-goto="bens" title="Ver em Bens">
    <span class="l">Conquista</span><span class="v">${esc(c.name)}</span>
    <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Pago"><i style="width:${Math.min(100, pct)}%"></i></div>
    <span class="meta"><span><b>${pct.toLocaleString("pt-BR")}%</b> pago${c.paidCents != null && c.valueCents != null ? ` (${money(c.paidCents)} de ${money(c.valueCents)})` : ""}</span>
      <span>Falta <b>${money(c.openCents)}</b></span>${c.nextDueDate ? `<span>Próxima <b>${money(c.nextDueCents ?? 0)}</b> em ${br(c.nextDueDate)}</span>` : ""}</span></button>`; }).join("")}</div>`;
}
export function debtBoard(d: DebtSummary) {
  if (!d.total.count && !d.total.paidCents) return "";
  const box = (r: DebtRow, total = false) => `<${total ? "div" : "button type=\"button\""} class="card debt${total ? " total" : ""}" ${total ? "" : `data-bkowner="${r.personId ?? "none"}" data-goto="bancos" title="Ver dívidas de ${esc(r.name)}"`}>
    <span class="l">${total ? "Dívidas da família" : `Dívidas · ${esc(r.name)}`}</span>
    <span class="v ${r.owedCents ? "" : "pos"}">${money(r.owedCents)}</span>
    <div class="bar" role="progressbar" aria-valuenow="${r.progressPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Quitado"><i style="width:${Math.min(100, r.progressPct)}%"></i></div>
    <span class="meta"><span><b>${r.progressPct.toLocaleString("pt-BR")}%</b> dos empréstimos quitado (${money(r.paidCents)})</span></span>
    <span class="meta">
      <span>Empréstimos <b>${money(r.debtOpenCents)}</b></span><span>Cartões <b>${money(r.cardsOpenCents)}</b></span>
      ${r.overdueCount ? `<span class="neg">${r.overdueCount} atrasada(s) · ${money(r.overdueCents)}</span>` : `<span>nada atrasado</span>`}
      ${r.negativados ? `<span class="neg">${r.negativados} negativada(s)</span>` : ""}
      <span>Juros ≈ <b>${money(r.monthlyInterestCents)}/mês</b>${r.unknownRates ? ` + ${r.unknownRates} sem taxa` : ""}</span>
      <span>Pago este mês <b>${money(r.paidThisMonthCents)}</b></span>
      ${r.savedCents ? `<span class="pos">Economia antecipando/negociando <b>${money(r.savedCents)}</b></span>` : ""}
    </span></${total ? "div" : "button"}>`;
  return `<div class="debts">${d.owners.map(r => box(r)).join("")}${box(d.total, true)}</div>`;
}

/* ===================== Bancos: contas, cartões e investimentos ===================== */
const accName = (a: Acc) => esc(a.institution ? `${a.institution} · ${a.name}` : a.name);
const pendingBtn = (a: Acc) => a.pending ? (a.type === "LOAN" ? `<button class="sm" data-installments="${a.id}">Informar parcelas</button>`
  : `<button class="sm" data-editacc="${a.id}">${a.type === "CARD" ? "Informar limite e fatura" : "Informar saldo de hoje"}</button>`) : "";
/** Melhor dia de compra: o dia seguinte ao fechamento (a compra cai na fatura mais longe). */
const bestDay = (closing: number | null) => (closing ? (closing % 31) + 1 : null);

export async function bancosPage() {
  const [accs, trs] = await Promise.all([api<Acc[]>("/accounts"), api<Transfer[]>("/transfers?limit=20").catch(() => [] as Transfer[])]);
  st.trCache = trs;
  const live = accs.filter(a => a.active);
  const cash = live.filter(a => a.type === "CHECKING" || a.type === "CASH");
  const inv = live.filter(a => a.type === "SAVINGS" || a.type === "INVESTMENT");
  const cards = live.filter(a => a.type === "CARD");
  const sum = (l: Acc[]) => l.filter(a => !a.pending).reduce((t, a) => t + (a.balanceCents ?? 0), 0);
  const actions = (a: Acc) => `<div class="actions">${pendingBtn(a)}<button class="ghost sm" data-editacc="${a.id}">Editar</button>
      ${isCashAcc(a.type) ? `<button class="ghost sm" data-transfer="${a.id}">Transferir</button>` : ""}
      ${a.type === "CARD" ? `<button class="ghost sm" data-bill="${a.id}">Nova fatura</button>` : ""}
      ${isCashAcc(a.type) || a.type === "CARD" ? `<label class="btnlike sm-like"><input type="file" accept=".ofx,.OFX,application/x-ofx,text/plain" data-ofx="${a.id}" style="position:absolute;width:1px;height:1px;opacity:0">Importar extrato</label>` : ""}</div>`;
  const cashItem = (a: Acc) => `<div class="item${a.pending ? " pending" : ""}">
    <div class="head"><span class="who bank-row">${bankBadge(a.institution ?? a.name)}<span>${accName(a)}</span></span>
      <span class="amt">${a.pending ? `<span class="muted">saldo a informar</span>` : money(a.balanceCents ?? 0)}</span></div>
    ${a.pending ? "" : `<div class="muted" style="margin-top:4px">Saldo informado ${money(a.openingBalanceCents)} em ${br(a.openingDate)}${a.notes ? ` · ${esc(a.notes)}` : ""}</div>`}
    ${actions(a)}</div>`;
  const cardItem = (a: Acc) => {
    const used = a.openCents, lim = a.creditLimitCents, free = a.availableLimitCents, pct = lim ? Math.min(100, Math.round(used * 100 / lim)) : 0;
    return `<div class="item${a.pending ? " pending" : ""}">
    <div class="head"><span class="who bank-row">${bankBadge(a.institution ?? a.name)}<span>${accName(a)}</span></span>
      <span class="amt">${a.pending ? `<span class="muted">limite a informar</span>` : money(used)}</span></div>
    ${lim != null ? `<div class="bar" style="margin:8px 0 4px"><span style="width:${pct}%" class="${pct >= 90 ? "hot" : ""}"></span></div>` : ""}
    <div class="meta">
      ${lim != null ? `<span class="muted">Limite ${money(lim)}</span><span class="muted">Usado ${money(used)}</span><span class="${free != null && free <= 0 ? "neg" : "muted"}">Disponível ${money(free ?? 0)}</span>` : ""}
      ${a.closingDay ? `<span class="chip">fecha dia ${a.closingDay}</span><span class="chip SETTLED">melhor compra dia ${bestDay(a.closingDay)}</span>` : ""}
      ${a.dueDay ? `<span class="chip">vence dia ${a.dueDay}</span>` : ""}
      ${a.nextDueDate && !a.overdueCount ? (d => d ? `<span class="chip ${d.cls}">⏳ ${d.txt}</span>` : "")(daysLeft(a.nextDueDate)) : ""}
      ${a.overdueCount ? `<span class="chip OVERDUE">fatura atrasada · ${a.maxDaysOverdue} dias</span>` : ""}
      ${a.monthlyRateBp != null ? `<span class="chip">${rateTxt(a.monthlyRateBp)}</span>` : ""}
    </div>${actions(a)}</div>`;
  };
  const section = (title: string, total: string, list: Acc[], render: (a: Acc) => string, empty: string) => `
    <div class="row spread" style="margin-top:20px"><h3 style="margin:0">${title}</h3><span class="muted">${total}</span></div>
    <div class="list">${list.map(render).join("") || `<div class="empty">${empty}</div>`}</div>`;
  const cardsUsed = cards.filter(a => !a.pending).reduce((t, a) => t + a.openCents, 0);
  const cardsFree = cards.filter(a => !a.pending && a.availableLimitCents != null).reduce((t, a) => t + (a.availableLimitCents ?? 0), 0);
  return `<div class="row spread"><h2>Bancos</h2><button data-newacc>+ Adicionar</button></div>
  <p class="muted">Suas contas, cartões e investimentos. Empréstimos e dívidas ficam em <button class="ghost sm" data-goto="dividas">Dívidas</button>.</p>
  ${section("Contas", `saldo <b>${money(sum(cash))}</b>`, cash, cashItem, "Nenhuma conta. Toque em \"+ Adicionar\".")}
  ${section("Cartões de crédito", `usado <b>${money(cardsUsed)}</b> · disponível ${money(cardsFree)}`, cards, cardItem, "Nenhum cartão.")}
  ${section("Investimentos e reservas", `total <b>${money(sum(inv))}</b>`, inv, cashItem, "Nenhum investimento.")}
  ${trs.length ? `<h3 style="margin-top:20px">Últimas transferências</h3>
  <div class="card scroll"><table><tr><th>Data</th><th>De</th><th>Para</th><th>Valor</th><th>Quem lançou</th><th></th></tr>
    ${trs.map(t => `<tr><td>${br(t.day)}</td><td>${esc(t.fromLabel)}</td><td>${esc(t.toLabel)}</td><td>${money(t.amountCents)}</td><td>${esc(t.createdByName ?? "—")}</td>
      <td>${isAdmin() || t.createdBy === st.me?.id ? `<button class="ghost sm" data-edittr="${t.id}">Editar</button> <button class="danger sm" data-deltr="${t.id}">Excluir</button>` : ""}</td></tr>`).join("")}</table></div>` : ""}`;
}

/* ===================== Dívidas: um lugar só ===================== */
export async function dividasPage() {
  const [accs, ds, po, cts, pays] = await Promise.all([api<Acc[]>("/accounts"), api<DebtSummary>("/debts/summary"), api<Payoff>(`/payoff-order?strategy=${st.bkStrategy}`),
    api<Contact[]>("/contacts").catch(() => [] as Contact[]), api<Title[]>("/titles?kind=PAYABLE&status=open").catch(() => [] as Title[])]);
  const loans = accs.filter(a => a.active && a.type === "LOAN");
  // Produto cujas parcelas em aberto pagam um bem (ex.: carro) vai para "Conquistas em andamento".
  const forAsset = (a: Acc) => { const ps = pays.filter(t => t.accountId === a.id); return ps.length > 0 && ps.every(t => !!t.assetId); };
  const open = loans.filter(a => (a.openCount > 0 || a.pending) && !forAsset(a)).sort((x, y) => (x.nextDueDate ?? "9999").localeCompare(y.nextDueDate ?? "9999"));
  const done = loans.filter(a => a.openCount === 0 && !a.pending && !forAsset(a));
  const contact = new Map(cts.map(c => [c.name.toLowerCase(), c]));
  // Dívidas soltas: contas a pagar marcadas como dívida mas sem produto (ex.: antigas).
  const loose = pays.filter(t => t.nature === "DEBT" && !t.accountId && !t.assetId);
  const loanItem = (a: Acc) => {
    const c = contact.get((a.institution ?? "").toLowerCase());
    const parts = pays.filter(t => t.accountId === a.id).sort((x, y) => (x.dueDate ?? "9999").localeCompare(y.dueDate ?? "9999"));
    const next = parts[0];
    return `<div class="item${a.pending ? " pending" : ""}">
      <div class="head"><span class="who bank-row">${bankBadge(a.institution ?? a.name)}<span>${esc(a.institution ?? a.name)}<span class="muted" style="font-weight:400"> · ${esc(a.name)}</span></span></span>
        <span class="amt">${a.pending ? `<span class="muted">parcelas a informar</span>` : money(a.openCents)}</span></div>
      <div class="meta">
        ${a.pending ? `<span class="chip NO_VALUE">a completar</span>` : `<span class="muted">${a.openCount} parcela(s)</span>`}
        ${next ? `<span class="muted">próxima ${money(next.openCents)} em ${br(next.dueDate)}</span>${(d => d ? `<span class="chip ${d.cls}">⏳ ${d.txt}</span>` : "")(daysLeft(next.dueDate))}` : ""}
        ${a.overdueCount ? `<span class="chip OVERDUE">${a.overdueCount} atrasada(s)</span>` : ""}
        <span class="chip ${a.monthlyRateBp == null ? "NO_VALUE" : ""}">${rateTxt(a.monthlyRateBp)}</span>
        ${a.negativado ? `<span class="chip OVERDUE">nome negativado</span>` : ""}
        ${c?.phone ? `<span class="muted">📞 ${esc(c.phone)}</span>` : ""}
      </div>
      <div class="actions">${pendingBtn(a)}${next ? `<button class="sm" data-pay="${next.id}">Pagar próxima</button>` : ""}
        ${parts.length > 1 ? `<button class="ghost sm" data-goto="pagar">Ver parcelas</button>` : ""}
        <button class="ghost sm" data-editacc="${a.id}">Editar</button>${c ? `<button class="ghost sm" data-editcontact="${c.id}">Contato</button>` : ""}</div></div>`;
  };
  const total = open.reduce((t, a) => t + a.openCents, 0) + loose.reduce((t, x) => t + x.openCents, 0);
  return `<div class="row spread"><h2>Dívidas</h2><button data-newdebt>+ Dívida</button></div>
  <p class="muted">Empréstimos de bancos, apps e pessoas. Total em aberto: <b class="neg">${money(total)}</b>${ds.conquestsOpenCents ? ` (fora ${money(ds.conquestsOpenCents)} das conquistas em andamento, logo abaixo)` : ""}. Faturas de cartão ficam em <button class="ghost sm" data-goto="bancos">Bancos</button>.</p>
  ${debtBoard(ds)}
  <div class="list" style="margin-top:12px">${open.map(loanItem).join("") || `<div class="empty">Nenhuma dívida em aberto.</div>`}</div>
  ${conquestBoard(ds)}
  ${loose.length ? `<h3 style="margin-top:20px">Outras dívidas</h3><div class="list">${loose.map(t => `<div class="item"><div class="head"><span class="who bank-row">${bankBadge(t.counterparty)}<span>${esc(t.counterparty)}</span></span><span class="amt">${money(t.openCents)}</span></div>
    <div class="meta">${t.dueDate ? `<span class="muted">vence ${br(t.dueDate)}</span>${(d => d ? `<span class="chip ${d.cls}">⏳ ${d.txt}</span>` : "")(daysLeft(t.dueDate))}` : `<span class="muted">sem data</span>`}</div>
    <div class="actions"><button class="sm" data-pay="${t.id}">Pagar</button><button class="ghost sm" data-edit="${t.id}">Editar</button></div></div>`).join("")}</div>` : ""}
  ${done.length ? `<details style="margin-top:16px"><summary>Quitadas (${done.length}) 🎉</summary><div class="list" style="margin-top:8px">${done.map(a => `<div class="item"><div class="head"><span class="who bank-row">${bankBadge(a.institution ?? a.name)}<span>${esc(a.institution ?? a.name)} · ${esc(a.name)}</span></span><span class="amt pos">quitada</span></div>
    <div class="actions"><button class="ghost sm" data-editacc="${a.id}">Editar</button></div></div>`).join("")}</div></details>` : ""}
  ${po.items.length ? `<div class="card" style="margin-top:20px"><div class="row spread"><h3 style="margin:0">Ordem para quitar</h3><span class="muted">juros ≈ <b class="neg">${money(po.monthlyInterestCents)}/mês</b></span></div>
    <div class="person-tabs" style="margin-top:10px">${(Object.keys(STRATEGY) as (keyof typeof STRATEGY)[]).map(k => `<button class="${st.bkStrategy === k ? "on" : ""}" data-strategy="${k}">${STRATEGY[k][0]}</button>`).join("")}</div>
    <p class="muted">${STRATEGY[st.bkStrategy][1]} ${po.unknownRates ? `<b>${po.unknownRates} sem juros informado</b>: informe a taxa para a ordem ficar certa.` : ""}</p>
    <ol class="payoff">${po.items.map(x => `<li><div class="row spread"><b>${esc(x.name)}</b><span class="${x.daysOverdue ? "neg" : ""}">${money(x.openCents)}</span></div>
      <span class="muted">${x.dueDate ? `vence ${br(x.dueDate)}` : "sem data"} · ${x.reasons.map(esc).join(" · ")}${x.monthlyInterestCents ? ` · custa ≈ ${money(x.monthlyInterestCents)}/mês` : ""}</span></li>`).join("")}</ol></div>` : ""}`;
}

export function accForm(a?: Acc, known: string[] = [], preset?: AccType) {
  const own = (sel: string | null | undefined) => `<option value="">Dos dois / casa</option>${st.people.filter(p => p.active).map(p => `<option value="${p.id}" ${sel === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}`;
  const t = a?.type;
  return `<datalist id="banks">${[...new Set([...known, ...BANKS])].map(b => `<option value="${esc(b)}">`).join("")}</datalist>
    ${a ? "" : `<div class="full"><label>O que é</label><select name="type">${(Object.keys(ACC_TYPE) as AccType[]).map(k => `<option value="${k}" ${k === preset ? "selected" : ""}>${ACC_TYPE[k]}</option>`).join("")}</select></div>`}
    <div><label>Credor: banco, loja ou pessoa</label><input name="inst" list="banks" maxlength="80" value="${esc(a?.institution)}" placeholder="ex.: Nubank, João"></div>
    <div><label>Apelido</label><input name="name" required maxlength="80" value="${esc(a?.name ?? "")}" placeholder="ex.: Conta, Cartão roxo"></div>
    <div class="full"><label>De quem</label><select name="owner">${own(a?.ownerPersonId ?? st.me?.personId)}</select></div>
    <div data-f="cash"><label>Saldo de hoje (R$)</label><input name="bal" inputmode="decimal" value="${a ? (a.pending ? "" : moneyInput(a.openingBalanceCents)) : "0,00"}" ${a?.pending ? `placeholder="quanto tem hoje" required` : ""}></div>
    <div data-f="card"><label>Limite (R$)</label><input name="lim" inputmode="decimal" value="${a?.creditLimitCents != null ? moneyInput(a.creditLimitCents) : ""}"></div>
    <div data-f="card"><label>Dia que fecha</label><input name="close" type="number" min="1" max="31" value="${a?.closingDay ?? ""}"></div>
    <div data-f="card loan"><label>Dia que vence</label><input name="due" type="number" min="1" max="31" value="${a?.dueDay ?? ""}"></div>
    ${a?.pending && a.type === "CARD" ? `<div data-f="card"><label>Fatura atual (R$)</label><input name="bill" inputmode="decimal" placeholder="0,00"></div>
    <div data-f="card"><label>Vencimento da fatura</label><input name="billdue" type="date"></div>` : ""}
    ${a ? "" : `<div data-f="card"><label>Fatura atual (R$)</label><input name="bill" inputmode="decimal" placeholder="0,00"></div>
    <div data-f="card"><label>Vencimento da fatura</label><input name="billdue" type="date"></div>
    <div data-f="loan"><label>Valor da parcela (R$)</label><input name="inst_v" inputmode="decimal"></div>
    <div data-f="loan"><label>Parcelas que faltam</label><input name="rem" type="number" min="1" max="480"></div>
    <div data-f="loan"><label>Total de parcelas (se souber)</label><input name="tot" type="number" min="1" max="480"></div>
    <div data-f="loan"><label>Vencimento da parcela mais antiga em aberto</label><input name="first" type="date"></div>
    <div data-f="loan"><label>Quanto você recebeu (R$)</label><input name="recv" inputmode="decimal" placeholder="para calcular os juros"></div>
    <p class="muted full" data-f="loan" data-ratehint>Informe quanto recebeu, a parcela e o total de parcelas: o app calcula os juros sozinho.</p>
    <p class="muted full" data-f="loan">Se há parcelas atrasadas, informe a data da mais antiga: o sistema mostra o atraso sozinho.</p>`}
    <div data-f="card loan"><label>Juros ao mês (%)</label><input name="rate" inputmode="decimal" placeholder="se souber" value="${a?.monthlyRateBp != null ? String(a.monthlyRateBp / 100).replace(".", ",") : ""}"></div>
    <div data-f="card loan"><label>Fonte dos juros</label><input name="src" maxlength="80" placeholder="ex.: fatura (CET)" value="${esc(a?.rateSource)}"></div>
    <div class="full"><label>Observação</label><input name="notes" maxlength="300" value="${esc(a?.notes)}"></div>
    <label class="inline full" data-f="card loan"><input type="checkbox" name="neg" ${a?.negativado ? "checked" : ""}> Nome negativado por essa dívida (Serasa/SPC)</label>
    ${a ? `<label class="inline full"><input type="checkbox" name="active" ${a.active ? "checked" : ""}> Ativo</label>` : ""}`;
}
export function wireAccForm(fixed?: AccType) {
  const sel = dlgForm.querySelector<HTMLSelectElement>("select[name=type]");
  const apply = () => {
    const t = (fixed ?? sel?.value) as AccType, kind = isCashAcc(t) ? "cash" : t === "CARD" ? "card" : "loan";
    dlgForm.querySelectorAll<HTMLElement>("[data-f]").forEach(e => (e.hidden = !e.dataset.f!.split(" ").includes(kind)));
  };
  sel?.addEventListener("change", apply); apply();
  // oninput (não addEventListener): o diálogo é reaproveitado, então não acumula ouvintes.
  dlgForm.oninput = () => { const h = dlgForm.querySelector<HTMLElement>("[data-ratehint]"); if (!h) return;
    try { h.innerHTML = loanRate(new FormData(dlgForm)).hint; } catch { h.textContent = "Confira os valores (use, por exemplo, 1.234,56)."; } };
}
/** Juros do empréstimo a partir do que se recebeu e das parcelas (tabela Price, parcelas mensais). */
export function loanRate(f: FormData): { bp: number | null; hint: string; source: string | null } {
  const recv = centsOf(f, "recv", false), inst = str(f, "inst_v") ? centsOf(f, "inst_v", false) : null, tot = intOf(f, "tot");
  const base = "Informe quanto recebeu, a parcela e o total de parcelas: o app calcula os juros sozinho.";
  if (!recv || !inst) return { bp: null, hint: base, source: null };
  if (!tot) return { bp: null, hint: "Para calcular os juros, informe também o <b>total de parcelas</b> do contrato.", source: null };
  const i = implicitRate(recv, inst, tot), total = inst * tot;
  const pctT = (x: number) => `${(x * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%`;
  return { bp: Math.round(i * 10000),
    hint: i === 0 ? `Sem juros: você devolve ${money(total)} por ${money(recv)}.` : `<b>Juros calculado: ${pctT(i)} ao mês</b> (${pctT((1 + i) ** 12 - 1)} ao ano). Você devolve ${money(total)} por ${money(recv)}: ${money(total - recv)} de juros.`,
    source: `Calculado: recebeu ${money(recv)}, ${tot}× ${money(inst)}` };
}
export const rateOf = (f: FormData) => { const v = str(f, "rate").replace(",", "."); if (!v) return null; const n = Math.round(Number(v) * 100); if (!Number.isFinite(n) || n < 0) throw new ApiError(400, "INVALID", "Juros inválido."); return n; };
export const intOf = (f: FormData, k: string) => (str(f, k) ? Number(str(f, k)) : null);
export async function newAccount(preset?: AccType) {
  const known = (await api<Contact[]>("/contacts").catch(() => [] as Contact[])).map(c => c.name);
  openDialog(preset === "LOAN" ? "Nova dívida" : "Adicionar conta, cartão ou investimento", accForm(undefined, known, preset), "Salvar", async f => {
    const type = str(f, "type") as AccType;
    const body: Record<string, unknown> = { type, name: str(f, "name"), institution: str(f, "inst") || null, ownerPersonId: str(f, "owner") || null,
      notes: str(f, "notes") || null };
    if (isCashAcc(type)) body.openingBalanceCents = centsOf(f, "bal", false) ?? 0;
    if (type === "CARD" || type === "LOAN") Object.assign(body, { monthlyRateBp: rateOf(f), rateSource: str(f, "src") || null, dueDay: intOf(f, "due"), negativado: f.has("neg") });
    if (type === "CARD") {
      Object.assign(body, { creditLimitCents: centsOf(f, "lim", false), closingDay: intOf(f, "close") });
      const bill = centsOf(f, "bill", false);
      if (bill) { if (!str(f, "billdue")) throw new ApiError(400, "INVALID", "Informe o vencimento da fatura."); body.currentBill = { amountCents: bill, dueDate: str(f, "billdue") }; }
    }
    if (type === "LOAN") {
      if (!str(f, "inst_v") || !str(f, "rem") || !str(f, "first")) throw new ApiError(400, "INVALID", "Informe parcela, quantas faltam e o vencimento da mais antiga em aberto.");
      body.loan = { installmentCents: centsOf(f, "inst_v"), remaining: Number(str(f, "rem")), firstOpenDueDate: str(f, "first"), totalInstallments: intOf(f, "tot") };
      const lr = loanRate(f);
      if (body.monthlyRateBp == null && lr.bp != null) { body.monthlyRateBp = lr.bp; body.rateSource = body.rateSource ?? lr.source; }
    }
    await api("/accounts", { method: "POST", body });
    toast("Cadastrado.");
  });
  wireAccForm();
}
export async function editAccount(id: string) {
  const a = (await api<Acc[]>("/accounts")).find(x => x.id === id); if (!a) return;
  openDialog(`Editar · ${a.institution ?? ""} ${a.name}`, accForm(a), "Salvar", async f => {
    const body: Record<string, unknown> = { name: str(f, "name"), institution: str(f, "inst") || null, ownerPersonId: str(f, "owner") || null, notes: str(f, "notes") || null, active: f.has("active") };
    if (isCashAcc(a.type)) body.openingBalanceCents = centsOf(f, "bal", false) ?? 0;
    if (a.type === "CARD" || a.type === "LOAN") Object.assign(body, { monthlyRateBp: rateOf(f), rateSource: str(f, "src") || null, dueDay: intOf(f, "due"), negativado: f.has("neg") });
    if (a.type === "CARD") Object.assign(body, { creditLimitCents: centsOf(f, "lim", false), closingDay: intOf(f, "close") });
    if (a.pending && a.type !== "LOAN") body.pending = false; // informou o saldo/limite: cadastro completo
    await api(`/accounts/${id}`, { method: "PATCH", body });
    if (a.type === "CARD" && a.pending && centsOf(f, "bill", false)) await api(`/accounts/${id}/bill`, { method: "POST", body: { amountCents: centsOf(f, "bill"), dueDate: str(f, "billdue") } });
    toast(a.pending ? "Cadastro completo." : "Alterado.");
  });
  wireAccForm(a.type);
}
export function billDialog(id: string) {
  openDialog("Nova fatura do cartão", `<div><label>Valor da fatura (R$)</label><input name="v" inputmode="decimal" required></div>
    <div><label>Vencimento</label><input name="d" type="date" required></div>`, "Salvar", async f => {
    await api(`/accounts/${id}/bill`, { method: "POST", body: { amountCents: centsOf(f, "v"), dueDate: str(f, "d") } });
    toast("Fatura lançada em Contas a pagar.");
  });
}
export interface Transfer { id: string; amountCents: number; day: string; note: string | null; createdBy: string | null; createdByName: string | null;
  fromAccountId: string; toAccountId: string; fromLabel: string; toLabel: string; }
export async function editTransfer(id: string) {
  const t = st.trCache.find(x => x.id === id); if (!t) return;
  const accs = (await api<Acc[]>("/accounts")).filter(a => a.active && isCashAcc(a.type));
  const opts = (sel: string) => accs.map(a => `<option value="${a.id}" ${a.id === sel ? "selected" : ""}>${esc(a.ownerName)} · ${esc(a.institution ?? "")} ${esc(a.name)}</option>`).join("");
  openDialog("Corrigir transferência", `<div class="full"><label>De</label><select name="from">${opts(t.fromAccountId)}</select></div>
    <div class="full"><label>Para</label><select name="to">${opts(t.toAccountId)}</select></div>
    <div><label>Valor (R$)</label><input name="v" inputmode="decimal" value="${moneyInput(t.amountCents)}" required></div>
    <div><label>Data</label><input name="d" type="date" value="${t.day}"></div>
    <p class="muted full">A correção fica no registro de alterações, com o valor de antes e o de agora.</p>`, "Salvar", async f => {
    await api(`/transfers/${id}`, { method: "PATCH", body: { fromAccountId: str(f, "from"), toAccountId: str(f, "to"), amountCents: centsOf(f, "v"), day: str(f, "d") } });
    toast("Transferência corrigida. Saldos recalculados.");
  });
}
export async function transferDialog(fromId: string) {
  const accs = (await api<Acc[]>("/accounts")).filter(a => a.active && isCashAcc(a.type) && a.id !== fromId);
  openDialog("Transferir entre contas", `<div class="full"><label>Para</label><select name="to" required>${accs.map(a => `<option value="${a.id}">${esc(a.ownerName)} · ${esc(a.institution ?? "")} ${esc(a.name)}</option>`).join("")}</select></div>
    <div><label>Valor (R$)</label><input name="v" inputmode="decimal" required></div><div><label>Data</label><input name="d" type="date" value="${today()}"></div>
    <p class="muted full">Transferência entre contas de vocês não é receita nem despesa.</p>`, "Transferir", async f => {
    await api("/transfers", { method: "POST", body: { fromAccountId: fromId, toAccountId: str(f, "to"), amountCents: centsOf(f, "v"), day: str(f, "d") || undefined } });
    toast("Transferência registrada.");
  });
}

/* ===================== Credores (bancos, lojas e pessoas de fora da família) ===================== */
const contactForm = (c?: Contact) => `
  <div class="full"><label>Nome</label><input name="name" required maxlength="80" value="${esc(c?.name)}"></div>
  <div><label>Tipo</label><select name="kind"><option value="PESSOA" ${c?.kind !== "EMPRESA" ? "selected" : ""}>Pessoa física</option><option value="EMPRESA" ${c?.kind === "EMPRESA" ? "selected" : ""}>Banco / loja / empresa</option></select></div>
  <div><label>Telefone (opcional)</label><input name="phone" inputmode="tel" maxlength="30" value="${esc(c?.phone)}"></div>
  <div class="full"><label>E-mail (opcional, para lembretes no futuro)</label><input name="email" type="email" maxlength="120" value="${esc(c?.email)}"></div>
  <div class="full"><label>Observação</label><input name="notes" maxlength="300" value="${esc(c?.notes)}"></div>
  <p class="muted full">Dado de outra pessoa: guarde só o necessário.</p>`;
const contactBody = (f: FormData) => ({ name: str(f, "name"), kind: str(f, "kind"), phone: str(f, "phone") || null, email: str(f, "email") || null, notes: str(f, "notes") || null });
export function newContact() {
  openDialog("Novo credor", contactForm(), "Salvar", async f => { await api("/contacts", { method: "POST", body: contactBody(f) }); toast("Credor cadastrado."); });
}
export async function editContact(id: string) {
  const c = (await api<Contact[]>("/contacts")).find(x => x.id === id); if (!c) return;
  openDialog(`Editar · ${c.name}`, contactForm(c), "Salvar", async f => { await api(`/contacts/${id}`, { method: "PATCH", body: contactBody(f) }); toast("Alterado."); });
}

/** Empréstimo "a completar": informar as parcelas (com juros calculado pelo que recebeu). */
export async function installmentsDialog(id: string) {
  const a = (await api<Acc[]>("/accounts")).find(x => x.id === id); if (!a) return;
  openDialog(`Parcelas · ${a.institution ?? ""} ${a.name}`, `
    <div><label>Valor da parcela (R$)</label><input name="inst_v" inputmode="decimal" required></div>
    <div><label>Parcelas que faltam</label><input name="rem" type="number" min="1" max="480" required></div>
    <div><label>Total de parcelas (se souber)</label><input name="tot" type="number" min="1" max="480"></div>
    <div><label>Vencimento da mais antiga em aberto</label><input name="first" type="date" required></div>
    <div><label>Quanto você recebeu (R$)</label><input name="recv" inputmode="decimal" placeholder="para calcular os juros"></div>
    <p class="muted full" data-ratehint>Informe quanto recebeu, a parcela e o total de parcelas: o app calcula os juros sozinho.</p>
    <p class="muted full">Parcela atrasada? Informe a data da mais antiga: o atraso aparece sozinho.</p>`, "Salvar parcelas", async f => {
    const lr = loanRate(f);
    const r = await api<{ created: number }>(`/accounts/${id}/installments`, { method: "POST", body: { installmentCents: centsOf(f, "inst_v"), remaining: Number(str(f, "rem")),
      firstOpenDueDate: str(f, "first"), totalInstallments: intOf(f, "tot"), monthlyRateBp: lr.bp, rateSource: lr.source } });
    toast(`${r.created} parcela(s) lançadas em Contas a pagar.`);
  });
  dlgForm.oninput = () => { const h = dlgForm.querySelector<HTMLElement>("[data-ratehint]"); if (!h) return;
    try { h.innerHTML = loanRate(new FormData(dlgForm)).hint; } catch { h.textContent = "Confira os valores (use, por exemplo, 1.234,56)."; } };
}
