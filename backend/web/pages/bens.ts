/** Bens: o que a família tem e, se ainda está pagando, a barra de quanto já foi pago. */
import { api, getEntity, type Title } from "../api.js";
import { isAdmin, openDialog, str, toast, centsOf, personOptions } from "../core.js";
import { esc, money, br, moneyInput } from "../fmt.js";

export type AssetKind = "VEICULO" | "IMOVEL" | "EQUIPAMENTO" | "OUTRO";
export interface Asset {
  id: string; name: string; kind: AssetKind; details: string | null; valueCents: number | null; acquiredOn: string | null;
  personId: string | null; personName: string | null; notes: string | null;
  paidCents: number | null; openCents: number; progressPct: number | null; status: "QUITADO" | "EM_PAGAMENTO";
  nextDueDate: string | null; nextDueCents: number | null;
  titles: { id: string; counterparty: string; amountCents: number; openCents: number; dueDate: string | null }[];
}
const KINDS: [AssetKind, string][] = [["VEICULO", "Veículo"], ["IMOVEL", "Imóvel"], ["EQUIPAMENTO", "Equipamento"], ["OUTRO", "Outro"]];
const kindLabel = (k: AssetKind) => KINDS.find(x => x[0] === k)?.[1] ?? "Outro";

export async function bensPage() {
  const list = await api<Asset[]>("/assets");
  const known = list.filter(a => a.valueCents != null);
  const total = known.reduce((s, a) => s + (a.valueCents ?? 0), 0);
  const owed = list.reduce((s, a) => s + (a.status === "EM_PAGAMENTO" ? a.openCents : 0), 0);
  const card = (a: Asset) => {
    const pct = a.progressPct ?? (a.status === "QUITADO" ? 100 : 0);
    return `<div class="card debt asset${a.status === "QUITADO" ? "" : " total"}">
      <span class="l">${esc(kindLabel(a.kind))}${a.personName ? ` · ${esc(a.personName)}` : ""}</span>
      <span class="v">${esc(a.name)}</span>
      ${a.details ? `<span class="muted">${esc(a.details)}</span>` : ""}
      <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Pago"><i style="width:${Math.min(100, pct)}%"></i></div>
      <span class="meta">${a.status === "QUITADO"
        ? `<span class="pos"><b>Quitado</b></span>${a.valueCents != null ? `<span>Valor <b>${money(a.valueCents)}</b></span>` : `<span>valor a informar</span>`}`
        : `<span><b>${pct.toLocaleString("pt-BR")}%</b> pago${a.paidCents != null ? ` (${money(a.paidCents)}${a.valueCents != null ? ` de ${money(a.valueCents)}` : ""})` : ""}</span>
           <span>Falta <b>${money(a.openCents)}</b></span>
           ${a.nextDueDate ? `<span>Próxima: <b>${money(a.nextDueCents ?? 0)}</b> em ${br(a.nextDueDate)}</span>` : ""}`}</span>
      ${a.titles.length ? `<span class="meta">${a.titles.map(t => `<span>${esc(t.counterparty)} · ${t.openCents ? `${money(t.openCents)} · ${br(t.dueDate)}` : `<span class="pos">pago</span>`}</span>`).join("")}</span>` : ""}
      ${a.notes ? `<span class="muted">${esc(a.notes)}</span>` : ""}
      ${isAdmin() ? `<div class="actions"><button class="ghost sm" data-editasset="${a.id}">Editar</button>
        <button class="ghost sm" data-delasset="${a.id}">Excluir</button></div>` : ""}
    </div>`;
  };
  const pj = getEntity() === "byte4tech";
  return `${pj ? `<div class="alert warn">Você está na <b>Byte4Tech (empresa)</b>. Os bens da família (carro, casa) ficam em <b>Pessoal</b>: troque no seletor no alto do menu. Aqui entram só bens da empresa (ex.: notebook).</div>` : ""}
  <div class="row spread"><h2>Bens</h2>${isAdmin() ? "<button data-newasset>+ Bem</button>" : ""}</div>
  <p class="muted">O que é da família. Se ainda está pagando, ligue as dívidas ao bem: a barra anda sozinha a cada pagamento.</p>
  ${list.length ? `<div class="card"><span class="meta">Bens <b>${money(total)}</b>${known.length < list.length ? ` (+${list.length - known.length} sem valor)` : ""}
    · Falta pagar <b>${money(owed)}</b> · Já é seu <b>${money(Math.max(0, total - owed))}</b></span></div>` : ""}
  <div class="debts">${list.map(card).join("") || `<p class="muted">Nenhum bem cadastrado.</p>`}</div>`;
}

async function assetForm(a?: Asset) {
  const debts = (await api<Title[]>("/titles?kind=PAYABLE&status=open")).filter(t => t.nature === "DEBT" || a?.titles.some(x => x.id === t.id));
  const linked = new Set(a?.titles.map(t => t.id) ?? []);
  return `<div class="full"><label>Nome</label><input name="name" required maxlength="80" placeholder="ex.: carro, apartamento" value="${esc(a?.name)}"></div>
    <div><label>Tipo</label><select name="kind">${KINDS.map(([v, l]) => `<option value="${v}" ${v === (a?.kind ?? "VEICULO") ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div><label>De quem é</label><select name="person">${personOptions(a?.personId)}</select></div>
    <div class="full"><label>Detalhes (opcional)</label><input name="details" maxlength="200" placeholder="ex.: modelo, cor, ano" value="${esc(a?.details)}"></div>
    <div><label>Valor (R$, opcional)</label><input name="value" inputmode="decimal" value="${a?.valueCents != null ? moneyInput(a.valueCents) : ""}"></div>
    <div><label>Comprado em (opcional)</label><input name="acq" type="date" value="${esc(a?.acquiredOn)}"></div>
    <div class="full"><label>Dívidas que pagam este bem</label>
      ${debts.length ? `<div class="conv">${debts.map(t => `<label class="inline"><input type="checkbox" name="t" value="${t.id}" ${linked.has(t.id) ? "checked" : ""}>
        <span><b>${esc(t.counterparty)}</b> ${money(t.openCents)} · ${br(t.dueDate)}${t.notes ? ` · <span class="muted">${esc(t.notes)}</span>` : ""}</span></label>`).join("")}</div>` : `<p class="muted">Nenhuma dívida em aberto ${getEntity() === "byte4tech" ? "na Byte4Tech. Os bens da família ficam em Pessoal." : "para ligar."}</p>`}
      <p class="muted">Marque as dívidas que pagam este bem (ex.: as parcelas com quem vendeu). O app calcula sozinho: já pago = valor − o que falta nelas.</p></div>
    <div><label>Já paguei (R$) · só se as dívidas não estão no app</label><input name="paid" inputmode="decimal" value="${a?.titles.length || a?.paidCents == null ? "" : moneyInput(a.paidCents)}"></div>
    <div class="full"><label>Observação (opcional)</label><input name="notes" maxlength="300" value="${esc(a?.notes)}"></div>`;
}
const assetBody = (f: FormData) => ({
  name: str(f, "name"), kind: str(f, "kind"), details: str(f, "details") || null, personId: str(f, "person") || null,
  valueCents: centsOf(f, "value", false), paidCents: f.getAll("t").length ? null : centsOf(f, "paid", false),
  acquiredOn: str(f, "acq") || null, notes: str(f, "notes") || null, titleIds: f.getAll("t").map(String),
});
export async function newAsset() {
  openDialog("Novo bem", await assetForm(), "Salvar", async f => { await api("/assets", { method: "POST", body: assetBody(f) }); toast("Bem cadastrado."); });
}
export async function editAsset(id: string) {
  const a = (await api<Asset[]>("/assets")).find(x => x.id === id); if (!a) return;
  openDialog(`Editar · ${a.name}`, await assetForm(a), "Salvar", async f => { await api(`/assets/${id}`, { method: "PATCH", body: assetBody(f) }); toast("Alterado."); });
}
