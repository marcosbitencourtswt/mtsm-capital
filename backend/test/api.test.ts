/**
 * Testes de integração: API real + PostgreSQL real (banco nofinance_test, recriado a cada execução).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createPool, type Db } from "../src/db.js";
import { createApp } from "../src/app.js";
import { migrate, ensureDatabase } from "../scripts/migrate.js";
import { seed } from "../scripts/seed.js";
import { createUser, totpAt } from "../src/auth.js";

try { process.loadEnvFile(".env"); } catch { /* ok */ }
const URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5432/nofinance_test";
let db: Db; let app: ReturnType<typeof createApp>;
const P = "/api/v1/personal";
let cookie = ""; // sessão do administrador (padrão nos testes)
const ADMIN_PW = "senha-forte-de-teste-1";
const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await app.request(path, { method, headers: { "content-type": "application/json", cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, json: text && r.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
};
const findTitle = async (name: string) => (await req("GET", `${P}/titles`)).json.find((t: { counterparty: string }) => t.counterparty === name);

beforeAll(async () => {
  await ensureDatabase(URL);
  const admin = createPool(URL);
  await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await admin.end();
  await migrate(URL); await seed(URL);
  db = createPool(URL); app = createApp(db, { cronSecret: "segredo-cron", secureCookies: false });
  await createUser(db, { email: "admin@familia.test", name: "Marcos", role: "ADMIN", nickname: "Gastador", password: ADMIN_PW });
  // Em produção o administrador principal é o root (o único que corrige mês fechado).
  await db.query("UPDATE app_user SET is_root = true WHERE email = 'admin@familia.test'");
  const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "admin@familia.test", password: ADMIN_PW }) });
  cookie = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
});
afterAll(async () => { await db?.end(); });

describe("API", () => {
  it("health", async () => expect((await req("GET", "/health")).json.status).toBe("ok"));

  it("aceite: painel mostra R$ 17.900,00 em dívidas", async () => {
    const d = (await req("GET", `${P}/dashboard?asOf=2026-11-21`)).json;
    expect(d.debtOpenCents).toBe(1790000);
    expect(d.debtInterestCents).toBe(120000);
    expect(d.debtPriority[0].counterparty).toBe("Credor C");
  });

  it("isolamento: Byte4Tech não vê dados pessoais", async () => {
    expect((await req("GET", "/api/v1/byte4tech/titles")).json).toEqual([]);
    const ric = await findTitle("Credor C");
    expect((await req("GET", `/api/v1/byte4tech/titles/${ric.id}`)).status).toBe(404);
  });

  it("pagamento parcial, edição e exclusão recalculam o saldo", async () => {
    const ric = await findTitle("Credor C");
    let r = await req("POST", `${P}/titles/${ric.id}/settlements`, { amountCents: 100000, paidOn: "2026-11-25" });
    expect(r.status).toBe(201); expect(r.json.openCents).toBe(245000);
    const sid = r.json.settlements[0].id;
    r = await req("PATCH", `${P}/settlements/${sid}`, { amountCents: 150000 });
    expect(r.json.openCents).toBe(195000);
    r = await req("DELETE", `${P}/settlements/${sid}`);
    expect(r.json.openCents).toBe(345000);
    const hist = (await req("GET", `${P}/audit/${sid}`)).json;
    expect(hist.map((h: { action: string }) => h.action)).toEqual(["INSERT", "UPDATE", "UPDATE"]);
  });

  it("editar valor da dívida recalcula juros e total", async () => {
    const alc = await findTitle("Credor E");
    const r = await req("PATCH", `${P}/titles/${alc.id}`, { amountCents: 600000 });
    expect(r.json).toMatchObject({ interestCents: 90000, totalCents: 690000 });
    await req("PATCH", `${P}/titles/${alc.id}`, { amountCents: 500000 });
  });

  it("regra 7: cartão em dívida é permitido, mas fica registrado como aviso", async () => {
    const luva = await findTitle("Credor A");
    const r = await req("POST", `${P}/titles/${luva.id}/settlements`, { amountCents: 1000, method: "CARD" });
    expect(r.status).toBe(201);
    expect(r.json.settlements[0].warnings[0]).toMatch(/^REGRA_7/);
  });

  it("pagar acima do saldo é permitido e registra aviso", async () => {
    const tg = await findTitle("Credor B");
    const r = await req("POST", `${P}/titles/${tg.id}/settlements`, { amountCents: 60000 });
    expect(r.status).toBe(201);
    expect(r.json.settlements[0].warnings[0]).toMatch(/PAGO_ACIMA_DO_SALDO: excedeu em 10000/);
  });

  it("idempotência: duplo toque não duplica pagamento", async () => {
    const m = await findTitle("Credor H");
    const h = { "idempotency-key": "tap-123" };
    expect((await req("POST", `${P}/titles/${m.id}/settlements`, { amountCents: 50000 }, h)).status).toBe(201);
    const r2 = await req("POST", `${P}/titles/${m.id}/settlements`, { amountCents: 50000 }, h);
    expect(r2.status).toBe(200); expect(r2.json.openCents).toBe(150000);
  });

  it("empréstimo recebido gera dívida e não vira receita", async () => {
    const r = await req("POST", `${P}/titles`, { kind: "RECEIVABLE", nature: "LOAN_IN", counterparty: "Teste", amountCents: 100000, loan: { interestModel: "FIXED_ONCE", rateBp: 1500 } });
    expect(r.status).toBe(201);
    const debt = (await req("GET", `${P}/titles/${r.json.linkedTitleId}`)).json;
    expect(debt).toMatchObject({ nature: "DEBT", totalCents: 115000 });
    await req("POST", `${P}/titles/${r.json.id}/settlements`, { amountCents: 100000, paidOn: "2026-11-26" });
    const st = (await req("GET", `${P}/statement?from=2026-11&to=2026-11`)).json.months[0];
    expect(st.loansInCents).toBe(100000);
    expect(st.incomeCents).toBe(0);
  });

  it("recorrência: gera uma vez por mês, valor a definir é fixado no 1º pagamento e vira estimativa do mês seguinte", async () => {
    const g1 = (await req("POST", `${P}/recurrences/generate?month=2027-01`)).json;
    expect(g1.created).toEqual(expect.arrayContaining(["Aluguel", "Água", "Luz", "Internet", "Renda mensal"]));
    expect((await req("POST", `${P}/recurrences/generate?month=2027-01`)).json.created).toEqual([]);
    const luz = (await req("GET", `${P}/titles?status=open`)).json.find((t: { counterparty: string; competenceMonth: string }) => t.counterparty === "Luz" && t.competenceMonth === "2027-01-01");
    expect(luz.status).toBe("NO_VALUE");
    const paid = await req("POST", `${P}/titles/${luz.id}/settlements`, { amountCents: 23490 });
    expect(paid.json).toMatchObject({ amountCents: 23490, status: "SETTLED" });
    await req("POST", `${P}/recurrences/generate?month=2027-02`);
    const fev = (await req("GET", `${P}/titles`)).json.find((t: { counterparty: string; competenceMonth: string }) => t.counterparty === "Luz" && t.competenceMonth === "2027-02-01");
    expect(fev.amountCents).toBe(23490);
  });

  it("guardião: não bloqueia; gasto fora do escopo vai para o log de avisos", async () => {
    const b = await req("POST", `${P}/expenses/quick`, { amountCents: 5000, category: "LAZER", description: "Cinema", date: "2026-11-28" });
    expect(b.status).toBe(201); expect(b.json.guard.allowed).toBe(false);
    const log = (await req("GET", `${P}/warnings`)).json;
    expect(log.map((w: { counterparty: string }) => w.counterparty)).toEqual(expect.arrayContaining(["Cinema", "Credor A", "Credor B"]));
    const ok = await req("POST", `${P}/expenses/quick`, { amountCents: 40000, category: "FIXO", description: "Mercado", date: "2026-11-28" });
    expect(ok.status).toBe(201); expect(ok.json.title.status).toBe("SETTLED");
  });

  it("projeção de 24 meses e simulador", async () => {
    const p = (await req("GET", `${P}/projection?months=24&asOf=2026-11-21`)).json;
    expect(p.months).toHaveLength(24);
    const s = (await req("POST", `${P}/simulate`, { monthlyIncomeCents: 1559900, monthlyFixedCents: 325000 })).json;
    expect(s.results[0].strategy).toBe("AVALANCHE");
    expect(s.results[0].feasible).toBe(true);
  });

  it("validação de entrada", async () => {
    expect((await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "INCOME", counterparty: "x", amountCents: 1 })).status).toBe(422);
    expect((await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "x", amountCents: 1.5 })).status).toBe(400);
    expect((await req("GET", `${P}/titles/nao-e-uuid`)).status).toBe(400);
    expect((await req("GET", "/api/v1/outra/titles")).status).toBe(404);
  });

  it("exclusão física é proibida no banco", async () => {
    await expect(db.query("DELETE FROM title")).rejects.toThrow(/proibida/);
  });

  it("exporta CSV", async () => {
    const r = await req("GET", `${P}/export.csv`);
    expect(r.status).toBe(200); expect(String(r.json)).toContain("Credor C");
  });
});

describe("Pessoas da casa", () => {
  it("cadastra, vincula custo, filtra, resume e isola por entidade", async () => {
    const ana = (await req("POST", `${P}/people`, { name: "Ana", relation: "esposa" })).json;
    expect(ana.name).toBe("Ana");
    expect((await req("POST", `${P}/people`, { name: "ana" })).status).toBe(409); // nome único (sem diferenciar maiúsculas)

    const t = await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Escola", category: "EDUCACAO", amountCents: 80000, dueDate: "2026-11-30", personId: ana.id });
    expect(t.json).toMatchObject({ personId: ana.id, personName: "Ana" });
    await req("POST", `${P}/titles/${t.json.id}/settlements`, { amountCents: 30000, paidOn: "2026-11-25" });
    await req("POST", `${P}/expenses/quick`, { amountCents: 5000, category: "SAUDE", description: "Farmácia", date: "2026-11-26", personId: ana.id });

    const only = (await req("GET", `${P}/titles?person=${ana.id}`)).json;
    expect(only.map((x: { counterparty: string }) => x.counterparty).sort()).toEqual(["Escola", "Farmácia"]);
    // aba "Minhas + casa": as da pessoa e as sem dono, nunca as de outra pessoa
    const outra = (await req("POST", `${P}/people`, { name: "Bia" })).json;
    await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Curso da Bia", category: "EDUCACAO", amountCents: 1000, dueDate: "2026-11-30", personId: outra.id });
    await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Luz da casa", category: "LUZ", amountCents: 1000, dueDate: "2026-11-30" });
    const mineAndHouse = (await req("GET", `${P}/titles?person=${ana.id}%2Bnone&status=all`)).json.map((x: { counterparty: string }) => x.counterparty);
    expect(mineAndHouse).toContain("Escola"); expect(mineAndHouse).toContain("Luz da casa"); expect(mineAndHouse).not.toContain("Curso da Bia");
    expect((await req("GET", `${P}/titles?person=xyz%2Bnone`)).status).toBe(400);

    const sum = (await req("GET", `${P}/people/summary?from=2026-11&to=2026-11`)).json;
    const a = sum.people.find((x: { name: string }) => x.name === "Ana");
    expect(a).toMatchObject({ paidCents: 35000, openCents: 50000, openCount: 1 });
    expect(sum.people.at(-1).name).toBe("Casa / geral");

    // pessoa de outra entidade não pode ser vinculada
    const b = (await req("POST", "/api/v1/byte4tech/people", { name: "Sócio" })).json;
    const bad = await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "X", amountCents: 100, personId: b.id });
    expect(bad.status).toBe(422);

    // desvincular e desativar
    expect((await req("PATCH", `${P}/titles/${t.json.id}`, { personId: null })).json.personId).toBeNull();
    expect((await req("PATCH", `${P}/people/${ana.id}`, { active: false })).json.active).toBe(false);
  });

  it("conta automática leva a pessoa para as contas geradas", async () => {
    const leo = (await req("POST", `${P}/people`, { name: "Léo", relation: "filho" })).json;
    const r = (await req("POST", `${P}/recurrences`, { kind: "PAYABLE", nature: "EXPENSE", description: "Inglês", category: "EDUCACAO", defaultAmountCents: 35000, dueDay: 10, startMonth: "2027-03", personId: leo.id })).json;
    expect(r.personName).toBe("Léo");
    await req("POST", `${P}/recurrences/generate?month=2027-03`);
    const t = (await req("GET", `${P}/titles?person=${leo.id}`)).json;
    expect(t[0]).toMatchObject({ counterparty: "Inglês", personName: "Léo", amountCents: 35000, dueDate: "2027-03-10" });
  });
});

describe("Login e permissões", () => {
  const login = async (email: string, password: string) => {
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    return { status: r.status, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]!, setCookie: r.headers.get("set-cookie") ?? "", json: await r.json() };
  };

  it("sem login não entra; com login entra; cookie é HttpOnly", async () => {
    expect((await req("GET", `${P}/dashboard`, undefined, { cookie: "" })).status).toBe(401);
    const ok = await login("ADMIN@familia.test ", ADMIN_PW);
    expect(ok.status).toBe(200);
    expect(ok.setCookie).toMatch(/HttpOnly/i);
    expect(ok.json).not.toHaveProperty("password_hash");
  });

  it("senha errada dá mensagem genérica e bloqueia após 5 tentativas", async () => {
    await createUser(db, { email: "alvo@familia.test", name: "Alvo", password: "senha-correta-123" });
    const inexistente = await login("ninguem@familia.test", "x");
    const errada = await login("alvo@familia.test", "x");
    expect(inexistente.json.error.message).toBe(errada.json.error.message); // não revela se o e-mail existe
    for (let i = 0; i < 4; i++) await login("alvo@familia.test", "x");
    const certa = await login("alvo@familia.test", "senha-correta-123");
    expect(certa.status).toBe(422); expect(certa.json.error.code).toBe("LOCKED");
  });

  it("logout invalida a sessão", async () => {
    const s = await login("admin@familia.test", ADMIN_PW);
    await req("POST", "/api/v1/auth/logout", undefined, { cookie: s.cookie });
    expect((await req("GET", "/api/v1/auth/me", undefined, { cookie: s.cookie })).status).toBe(401);
  });

  it("membro vê tudo do pessoal, lança gasto (vira dele), edita só o que lançou e não vê a Byte4Tech", async () => {
    const thais = (await req("POST", `${P}/people`, { name: "Thaís" })).json;
    const u = await req("POST", "/api/v1/admin/users", { email: "thais@familia.test", name: "Thaís", nickname: "Gastadora", personId: thais.id, password: "senha-inicial-thais" });
    expect(u.status).toBe(201);
    const m = (await login("thais@familia.test", "senha-inicial-thais")).cookie;
    const as = (method: string, path: string, body?: unknown) => req(method, path, body, { cookie: m });

    expect((await as("GET", "/api/v1/auth/me")).json).toMatchObject({ role: "MEMBER", mustChangePassword: true, nickname: "Gastadora" });
    expect((await as("GET", `${P}/titles`)).status).toBe(200);             // vê tudo
    expect((await as("GET", "/api/v1/byte4tech/titles")).status).toBe(403); // PJ só do admin
    expect((await as("GET", "/api/v1/admin/users")).status).toBe(403);
    expect((await as("POST", `${P}/people`, { name: "X" })).status).toBe(403);

    const g = await as("POST", `${P}/expenses/quick`, { amountCents: 8990, category: "LAZER", description: "Delivery", date: "2026-11-25" });
    expect(g.status).toBe(201); expect(g.json.title.personId).toBe(thais.id);
    expect((await as("PATCH", `${P}/titles/${g.json.title.id}`, { counterparty: "Delivery sexta" })).status).toBe(200);
    const doAdmin = await findTitle("Credor A");
    expect((await as("PATCH", `${P}/titles/${doAdmin.id}`, { counterparty: "X" })).status).toBe(403);
    expect((await as("PATCH", `${P}/titles/${g.json.title.id}`, { mandatory: true })).status).toBe(403); // reclassificar é do admin

    expect((await as("POST", "/api/v1/auth/password", { current: "senha-inicial-thais", next: "123" })).status).toBe(422);
    expect((await as("POST", "/api/v1/auth/password", { current: "senha-inicial-thais", next: "nova-senha-da-thais" })).status).toBe(204);
    expect((await as("GET", "/api/v1/auth/me")).json.mustChangePassword).toBe(false);
  });

  it("bloqueia escrita vinda de outro site (CSRF)", async () => {
    const r = await req("POST", `${P}/expenses/quick`, { amountCents: 100, category: "LAZER", description: "x" }, { origin: "https://site-malicioso.com", host: "localhost" });
    expect(r.status).toBe(403);
  });

  it("rotina agendada exige o segredo", async () => {
    expect((await req("GET", "/api/v1/cron/recurrences", undefined, { cookie: "" })).status).toBe(403);
    expect((await req("GET", "/api/v1/cron/recurrences", undefined, { cookie: "", authorization: "Bearer segredo-cron" })).status).toBe(200);
  });
});

describe("Ranking semanal", () => {
  it("conta só o não obrigatório por pessoa; o KPI inclui o obrigatório; admin reclassifica", async () => {
    const people = (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    const sara = (await req("POST", `${P}/people`, { name: "Sara" })).json;
    const thais = people.find(p => p.name === "Thaís")!;
    const add = (personId: string, amountCents: number, category: string, date: string, description = category) =>
      req("POST", `${P}/expenses/quick`, { amountCents, category, description, date, personId });
    await add(sara.id, 30000, "LAZER", "2026-11-22");          // domingo: mesma semana de seg 16/11
    await add(sara.id, 50000, "EDUCACAO", "2026-11-18");       // obrigatório: fora do ranking, dentro do KPI
    const roupa = (await add(thais.id, 12000, "ROUPAS", "2026-11-16")).json;
    await add(thais.id, 99999, "LAZER", "2026-11-23");         // segunda seguinte: outra semana

    const r = (await req("GET", `${P}/ranking?date=2026-11-20`)).json;
    expect(r.week).toEqual({ start: "2026-11-16", end: "2026-11-22" });
    const s = r.board.find((x: { name: string }) => x.name === "Sara"), t = r.board.find((x: { name: string }) => x.name === "Thaís");
    expect(s).toMatchObject({ totalCents: 30000, allCents: 80000, mandatoryCents: 50000 });
    expect(t.totalCents).toBe(12000); // só a roupa: o delivery de 25/11 é de outra semana
    expect(r.board[0].name).toBe("Sara");

    // admin decide que a roupa era obrigatória (uniforme): sai do ranking
    expect((await req("PATCH", `${P}/titles/${roupa.title.id}`, { mandatory: true })).status).toBe(200);
    const r2 = (await req("GET", `${P}/ranking?date=2026-11-20`)).json;
    expect(r2.board.find((x: { name: string }) => x.name === "Thaís").totalCents).toBe(0);
    expect(r2.items.find((i: { titleId: string }) => i.titleId === roupa.title.id)).toMatchObject({ mandatory: true, reviewed: true });
    expect(r2.history).toHaveLength(8);
  });
});

describe("Combinados (hábitos e ocorrências)", () => {
  const login = async (email: string, password: string) => {
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const back = (n: number) => new Date(new Date(`${today}T12:00:00Z`).getTime() - n * 86400000).toISOString().slice(0, 10);

  it("regras iniciais: 4 hábitos e 3 ocorrências, multa R$ 0 até o admin definir", async () => {
    const rules = (await req("GET", `${P}/conduct/rules`)).json as { kind: string; name: string; fineCents: number }[];
    expect(rules.filter(r => r.kind === "HABIT").map(r => r.name)).toEqual(["Dormiu na hora", "Estudou", "Treinou", "Orou"]);
    expect(rules.filter(r => r.kind === "INFRACTION")).toHaveLength(3);
    expect(rules.every(r => r.fineCents === 0)).toBe(true);
  });

  it("cada um marca os próprios hábitos (hoje e ontem); dia sem marcar vira falta com multa; responsável registra ocorrência; admin quita", async () => {
    // Maria, membro sem ser responsável
    const maria = (await req("POST", `${P}/people`, { name: "Maria" })).json;
    await db.query("UPDATE person SET created_at = now() - interval '10 days' WHERE id = $1", [maria.id]);
    await req("POST", "/api/v1/admin/users", { email: "maria@familia.test", name: "Maria", nickname: "Gastadora", personId: maria.id, password: "senha-inicial-maria" });
    const m = await login("maria@familia.test", "senha-inicial-maria");
    const asMaria = (method: string, path: string, body?: unknown) => req(method, path, body, { cookie: m });

    const rules = (await req("GET", `${P}/conduct/rules`)).json as { id: string; kind: string; name: string }[];
    const [dormiu, estudou, treinou, orou] = rules.filter(r => r.kind === "HABIT");
    const palavrao = rules.find(r => r.name === "Falou palavrão")!;
    // admin define multa: R$ 2 por hábito não feito (vale daqui em diante) e R$ 5 por palavrão
    await db.query("UPDATE conduct_rule SET starts_on = $1 WHERE kind = 'HABIT'", [back(3)]);
    for (const h of [dormiu, estudou, treinou, orou]) await req("PATCH", `${P}/conduct/rules/${h!.id}`, { assignees: [{ personId: maria.id }] });
    for (const h of [dormiu, estudou, treinou, orou]) await req("PATCH", `${P}/conduct/rules/${h!.id}`, { fineCents: 200 });
    await req("PATCH", `${P}/conduct/rules/${palavrao.id}`, { fineCents: 500 });

    // ontem Maria fez 3 de 4; hoje fez os 4
    for (const h of [dormiu, estudou, treinou]) expect((await asMaria("POST", `${P}/conduct/checks`, { personId: maria.id, ruleId: h!.id, day: back(1), checked: true })).status).toBe(200);
    for (const h of [dormiu, estudou, treinou, orou]) await asMaria("POST", `${P}/conduct/checks`, { personId: maria.id, ruleId: h!.id, day: today, checked: true });
    // limites do membro
    expect((await asMaria("POST", `${P}/conduct/checks`, { personId: maria.id, ruleId: orou!.id, day: back(3), checked: true })).status).toBe(422); // antes de ontem
    const marcos = (await req("GET", `${P}/people`)).json.find((p: { name: string }) => p.name === "Thaís");
    expect((await asMaria("POST", `${P}/conduct/checks`, { personId: marcos.id, ruleId: orou!.id, day: today, checked: true })).status).toBe(403); // de outra pessoa
    expect((await asMaria("POST", `${P}/conduct/infractions`, { personId: maria.id, ruleId: palavrao.id })).status).toBe(403); // não é responsável

    // admin (responsável) registra palavrão
    expect((await req("POST", `${P}/conduct/infractions`, { personId: maria.id, ruleId: palavrao.id, note: "no jantar" })).status).toBe(201);

    const b = (await req("GET", `${P}/conduct/board`)).json;
    const row = b.rows.find((r: { name: string }) => r.name === "Maria");
    // faltas: 3 dias atrás (4 hábitos) + 2 dias atrás (4) + ontem (1: Orou) = 9 faltas x R$ 2 = R$ 18 + palavrão R$ 5 = R$ 23
    expect(row.balanceCents).toBe(9 * 200 + 500);
    expect(row.grid.find((g: { day: string }) => g.day === today).items.every((h: { done: boolean }) => h.done)).toBe(true);

    // responsável corrige: ontem ela orou sim -> a falta some
    const fix = await req("POST", `${P}/conduct/checks`, { personId: maria.id, ruleId: orou!.id, day: back(1), checked: true });
    expect(fix.json).toEqual({ ok: true });
    const b2 = (await req("GET", `${P}/conduct/board`)).json.rows.find((r: { name: string }) => r.name === "Maria");
    expect(b2.balanceCents).toBe(8 * 200 + 500);

    // admin recebe R$ 10 e perdoa o resto; não deixa quitar acima do saldo
    expect((await req("POST", `${P}/conduct/settle`, { personId: maria.id, kind: "PAYMENT", amountCents: 1000 })).status).toBe(201);
    expect((await req("POST", `${P}/conduct/settle`, { personId: maria.id, kind: "WAIVER", amountCents: 999999 })).status).toBe(422);
    expect((await req("POST", `${P}/conduct/settle`, { personId: maria.id, kind: "WAIVER", amountCents: 8 * 200 + 500 - 1000 })).json.balanceCents).toBe(0);
    expect((await asMaria("POST", `${P}/conduct/settle`, { personId: maria.id, kind: "WAIVER", amountCents: 1 })).status).toBe(403);
  });

  it("combinados não existem na Byte4Tech e não entram nas despesas da casa", async () => {
    expect((await req("GET", "/api/v1/byte4tech/conduct/board")).status).toBe(404);
    const titles = (await req("GET", `${P}/titles?status=all`)).json as { counterparty: string }[];
    expect(titles.some(t => /palavr/i.test(t.counterparty))).toBe(false);
  });
});

describe("Instalação pelo navegador", () => {
  it("só cria o primeiro admin com o código certo e só enquanto não há usuários", async () => {
    const fresh = createApp(db, { secureCookies: false, setupToken: "codigo-de-instalacao-123" });
    const call = (b: unknown) => fresh.request("/api/v1/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    // já existem usuários neste banco de teste: instalação recusada mesmo com código certo
    expect((await (await fresh.request("/api/v1/auth/setup")).json()).needed).toBe(false);
    expect((await call({ token: "codigo-de-instalacao-123", email: "x@y.test", name: "X", password: "senha-bem-forte-1" })).status).toBe(409);
    // código errado
    expect((await call({ token: "errado", email: "x@y.test", name: "X", password: "senha-bem-forte-1" })).status).toBe(403);
    // sem SETUP_TOKEN configurado: desativado
    const off = createApp(db, { secureCookies: false });
    expect((await off.request("/api/v1/auth/setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "a", email: "x@y.test", name: "X", password: "senha-bem-forte-1" }) })).status).toBe(403);
  });
});

describe("Root e painel de administração", () => {
  const login = async (email: string, password: string) => {
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  it("root é protegido; só o root gerencia administradores; painel mostra status, sessões e auditoria", async () => {
    await db.query("UPDATE app_user SET is_root = true WHERE email = 'admin@familia.test'");
    const root = (await req("GET", "/api/v1/auth/me")).json;
    expect(root.isRoot).toBe(true);

    // root cria um segundo administrador
    const adm2 = await req("POST", "/api/v1/admin/users", { email: "adm2@familia.test", name: "Adm Dois", role: "ADMIN", password: "senha-adm-dois-123" });
    expect(adm2.status).toBe(201);
    const c2 = await login("adm2@familia.test", "senha-adm-dois-123");
    const as2 = (m: string, p: string, b?: unknown) => req(m, p, b, { cookie: c2 });

    // admin comum não mexe no root nem cria/promove administradores
    expect((await as2("PATCH", `/api/v1/admin/users/${root.id}`, { active: false })).status).toBe(403);
    expect((await as2("POST", "/api/v1/admin/users", { email: "adm3@familia.test", name: "Adm3", role: "ADMIN", password: "senha-adm-tres-123" })).status).toBe(403);
    const memb = await as2("POST", "/api/v1/admin/users", { email: "membro2@familia.test", name: "Membro Dois", password: "senha-membro-dois-1" });
    expect(memb.status).toBe(201);
    expect((await as2("PATCH", `/api/v1/admin/users/${memb.json.id}`, { role: "ADMIN" })).status).toBe(403);
    // nem o próprio root se desativa
    expect((await req("PATCH", `/api/v1/admin/users/${root.id}`, { active: false })).status).toBe(422);

    // painel
    const st = (await req("GET", "/api/v1/admin/status")).json;
    expect(st.ok).toBe(true); expect(st.migrations.map((m: { name: string }) => m.name)).toContain("006_root.sql");
    const sessions = (await req("GET", "/api/v1/admin/sessions")).json as { id: string; current: boolean; isRoot: boolean; email: string }[];
    expect(sessions.some(s => s.current)).toBe(true);
    // admin comum não derruba sessão do root; root derruba a do adm2
    const rootSess = sessions.find(s => s.isRoot && !s.current)!;
    if (rootSess) expect((await as2("DELETE", `/api/v1/admin/sessions/${rootSess.id}`)).status).toBe(403);
    const s2 = sessions.find(s => s.email === "adm2@familia.test")!;
    expect((await req("DELETE", `/api/v1/admin/sessions/${s2.id}`)).status).toBe(204);
    expect((await as2("GET", "/api/v1/auth/me")).status).toBe(401);
    const audit = (await req("GET", "/api/v1/admin/audit?limit=20")).json as { what: string; action: string }[];
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain("scrypt$"); // nunca vaza hash de senha
    // membro não acessa o painel
    const m = await login("membro2@familia.test", "senha-membro-dois-1");
    expect((await req("GET", "/api/v1/admin/status", undefined, { cookie: m })).status).toBe(403);
  });
});

describe("Combinados v2 e mesada", () => {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const back = (n: number) => new Date(new Date(`${today}T12:00:00Z`).getTime() - n * 86400000).toISOString().slice(0, 10);
  it("modelo da família, revezamento, avulsa, culpado, mesada proporcional, nota zero e fechamento", async () => {
    // pessoas do modelo (algumas já existem nos testes anteriores)
    const people = async () => (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    for (const n of ["Marcos", "Thaís", "Sara", "Maria"]) if (!(await people()).some(p => p.name === n)) await req("POST", `${P}/people`, { name: n });
    const id = async (n: string) => (await people()).find(p => p.name === n)!.id;
    const [marcos, thais, sara, maria] = [await id("Marcos"), await id("Thaís"), await id("Sara"), await id("Maria")];
    await db.query("UPDATE person SET created_at = now() - interval '30 days' WHERE id = ANY($1)", [[marcos, thais, sara, maria]]);

    const t = await req("POST", `${P}/conduct/template`);
    expect(t.status).toBe(201);
    expect(t.json.created).toContain("Louça");
    expect((await req("POST", `${P}/conduct/template`)).json.created).toEqual([]); // não duplica
    const rules = (await req("GET", `${P}/conduct/rules`)).json as { id: string; name: string; schedule: string; assignees: { personId: string }[] }[];
    const louca = rules.find(r => r.name === "Louça")!, escola = rules.find(r => r.name === "Chegar na escola na hora")!, irma = rules.find(r => r.name === "Cuidar da irmã")!;
    expect(louca.schedule).toBe("ROTATION"); expect(louca.assignees.map(a => a.personId)).toEqual([sara, marcos, thais]);
    // vale a partir de 3 dias atrás para os testes
    await db.query("UPDATE conduct_rule SET starts_on = $1 WHERE kind = 'HABIT' AND active", [back(3)]);

    // revezamento: a cada dia uma pessoa diferente
    const b = (await req("GET", `${P}/conduct/board`)).json;
    const rot = b.rotations.find((r: { name: string }) => r.name === "Louça");
    expect(rot.today).not.toBe(rot.tomorrow);
    const dueToday = (pid: string) => b.rows.find((r: { personId: string }) => r.personId === pid).grid.find((g: { day: string }) => g.day === today)?.items.map((i: { name: string }) => i.name) ?? [];
    const withLouca = [sara, marcos, thais].filter(p => dueToday(p).includes("Louça"));
    expect(withLouca).toHaveLength(1);
    expect(dueToday(maria)).toEqual(expect.arrayContaining(["Escovar os dentes"]));
    expect(dueToday(sara)).not.toContain("Cuidar da irmã"); // avulsa só quando ativada

    // avulsa ativada hoje para a Sara
    expect((await req("POST", `${P}/conduct/sporadic`, { ruleId: irma.id, personId: sara, day: today, active: true })).status).toBe(200);
    const b2 = (await req("GET", `${P}/conduct/board`)).json;
    expect(b2.rows.find((r: { personId: string }) => r.personId === sara).grid.find((g: { day: string }) => g.day === today).items.map((i: { name: string }) => i.name)).toContain("Cuidar da irmã");

    // culpado: ontem a Thaís atrasou na escola por causa da Sara
    await req("PATCH", `${P}/conduct/rules/${escola.id}`, { fineCents: 300 });
    expect((await req("POST", `${P}/conduct/blame`, { ruleId: escola.id, day: back(1), fromPersonId: thais, toPersonId: sara, note: "demorou para se arrumar" })).status).toBe(201);
    const b3 = (await req("GET", `${P}/conduct/board`)).json;
    const yThais = b3.rows.find((r: { personId: string }) => r.personId === thais).grid.find((g: { day: string }) => g.day === back(1));
    expect(yThais.items.find((i: { name: string }) => i.name === "Chegar na escola na hora").done).toBe(true); // Thaís não perde
    expect(b3.entries.some((e: { personId: string; kind: string; note: string }) => e.personId === sara && e.kind === "INFRACTION" && /causada por Sara/.test(e.note))).toBe(true);

    // mesada: planos do modelo
    const a = (await req("GET", `${P}/conduct/allowance`)).json;
    const s = a.people.find((p: { personId: string }) => p.personId === sara), th = a.people.find((p: { personId: string }) => p.personId === thais), m = a.people.find((p: { personId: string }) => p.personId === maria);
    expect(s).toMatchObject({ mode: "MONEY", baseCents: 20000, consequence: "Sem celular" });
    expect(th).toMatchObject({ mode: "MONEY", baseCents: 200000 });
    expect(m.mode).toBe("STARS");
    expect(s.grossCents).toBe(Math.round(20000 * s.percent / 100)); // proporcional
    expect(s.percent).toBeLessThan(100);

    // Maria (estrelas) com tudo feito ontem
    for (const r of rules.filter(r => r.assignees.some(x => x.personId === maria))) await req("POST", `${P}/conduct/checks`, { personId: maria, ruleId: r.id, day: back(1), checked: true });
    expect((await req("GET", `${P}/conduct/allowance`)).json.people.find((p: { personId: string }) => p.personId === maria).stars).toBeGreaterThanOrEqual(3);

    // nota zero da Sara (nada feito) aplica a consequência; fechamento cria a conta a pagar (se houver valor)
    const close = await req("POST", `${P}/conduct/allowance/close`, { personId: sara, month: today.slice(0, 7) });
    expect(close.status).toBe(201);
    expect((await req("POST", `${P}/conduct/allowance/close`, { personId: sara, month: today.slice(0, 7) })).status).toBe(409);
    if (s.zeroed) expect(close.json.consequence).toBe("Sem celular");
    const c2 = await req("POST", `${P}/conduct/allowance/close`, { personId: thais, month: today.slice(0, 7), deductFines: false });
    expect(c2.status).toBe(201);
    if (c2.json.payoutCents > 0) {
      const title = (await req("GET", `${P}/titles/${c2.json.titleId}`)).json;
      expect(title).toMatchObject({ category: "MESADA", personId: thais, amountCents: c2.json.payoutCents });
    }
  });

  it("já recebi: receita avulsa da Thaís entra como receita recebida", async () => {
    const thais = ((await req("GET", `${P}/people`)).json as { id: string; name: string }[]).find(p => p.name === "Thaís")!.id;
    const r = await req("POST", `${P}/incomes/quick`, { amountCents: 15000, description: "Escova progressiva", category: "SERVICOS", personId: thais });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ kind: "RECEIVABLE", nature: "INCOME", status: "SETTLED", personId: thais });
  });
});

describe("Bancos, cartões, empréstimos e ordem de pagamento", () => {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const back = (n: number) => new Date(new Date(`${today}T12:00:00Z`).getTime() - n * 86400000).toISOString().slice(0, 10);
  const fwd = (n: number) => back(-n);
  it("cadastra produtos independentes por dono, calcula saldo, limite, atraso e a ordem sugerida", async () => {
    const ppl = (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    const marcos = ppl.find(p => p.name === "Marcos")!.id, thais = ppl.find(p => p.name === "Thaís")!.id;

    // Marcos: Inter com conta (saldo) e cartão; um banco só com empréstimo
    const conta = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta", institution: "Inter", ownerPersonId: marcos, openingBalanceCents: 120000 })).json;
    const cartao = await req("POST", `${P}/accounts`, { type: "CARD", name: "Cartão", institution: "Inter", ownerPersonId: marcos, creditLimitCents: 200000,
      closingDay: 1, dueDay: 10, monthlyRateBp: 1612, rateSource: "pesquisa BC", currentBill: { amountCents: 150000, dueDate: fwd(5) } });
    expect(cartao.status).toBe(201);
    const emp = await req("POST", `${P}/accounts`, { type: "LOAN", name: "Empréstimo pessoal", institution: "Banco X", ownerPersonId: marcos, monthlyRateBp: 450,
      loan: { installmentCents: 45000, remaining: 4, firstOpenDueDate: back(40), totalInstallments: 12 } });
    expect(emp.status).toBe(201);
    // Thaís: cartão de loja atrasado, juros desconhecido
    await req("POST", `${P}/accounts`, { type: "CARD", name: "Cartão", institution: "Loja Y", ownerPersonId: thais, creditLimitCents: 300000, currentBill: { amountCents: 302600, dueDate: back(7) } });
    // empréstimo sem os dados obrigatórios
    expect((await req("POST", `${P}/accounts`, { type: "LOAN", name: "X", ownerPersonId: thais })).status).toBe(422);

    const list = (await req("GET", `${P}/accounts`)).json as { id: string; institution: string; type: string; balanceCents: number | null; availableLimitCents: number | null; overdueCount: number; maxDaysOverdue: number; openCents: number; ownerName: string }[];
    const inter = list.find(a => a.institution === "Inter" && a.type === "CARD")!;
    expect(inter.availableLimitCents).toBe(50000);
    const loan = list.find(a => a.institution === "Banco X")!;
    expect(loan.openCents).toBe(4 * 45000);
    expect(loan.overdueCount).toBe(2); // vencidas há 40 e ~10 dias
    expect(list.find(a => a.institution === "Loja Y")!.maxDaysOverdue).toBe(7);

    // pagamento pela conta reduz o saldo; transferência entre contas próprias não é receita nem despesa
    const fatura = (await req("GET", `${P}/titles?status=open`)).json.find((t: { counterparty: string }) => t.counterparty === "Fatura Inter · Cartão");
    await req("POST", `${P}/titles/${fatura.id}/settlements`, { amountCents: 50000, accountId: conta.id });
    const poup = (await req("POST", `${P}/accounts`, { type: "SAVINGS", name: "Reserva", institution: "Inter", ownerPersonId: marcos, openingBalanceCents: 0 })).json;
    expect((await req("POST", `${P}/transfers`, { fromAccountId: conta.id, toAccountId: poup.id, amountCents: 20000 })).status).toBe(201);
    const list2 = (await req("GET", `${P}/accounts`)).json as { id: string; balanceCents: number }[];
    expect(list2.find(a => a.id === conta.id)!.balanceCents).toBe(120000 - 50000 - 20000);
    expect(list2.find(a => a.id === poup.id)!.balanceCents).toBe(20000);
    // pagar com conta de outro tipo é recusado
    expect((await req("POST", `${P}/titles/${fatura.id}/settlements`, { amountCents: 100, accountId: emp.json.id })).status).toBe(422);

    // visão por dono
    const ov = (await req("GET", `${P}/overview`)).json;
    const om = ov.people.find((p: { name: string }) => p.name === "Marcos"), ot = ov.people.find((p: { name: string }) => p.name === "Thaís");
    expect(om.cashCents).toBe(50000); expect(om.savedCents).toBe(20000);
    expect(ot.overdueCount).toBeGreaterThanOrEqual(1);

    // ordem: atrasados primeiro; entre atrasados, o de juro maior (desconhecido conta como ~10%)
    const order = (await req("GET", `${P}/payoff-order`)).json;
    const firstNotOverdue = order.items.findIndex((x: { daysOverdue: number }) => x.daysOverdue === 0);
    expect(order.items.slice(0, firstNotOverdue).every((x: { daysOverdue: number }) => x.daysOverdue > 0)).toBe(true);
    expect(order.items[0].reasons.join(" ")).toMatch(/atrasado/);
    const onlyThais = (await req("GET", `${P}/payoff-order?person=${thais}`)).json;
    expect(onlyThais.items.every((x: { ownerName: string }) => x.ownerName === "Thaís")).toBe(true);
    expect(onlyThais.unknownRates).toBeGreaterThanOrEqual(1);
    // estratégias e custo de juros por mês
    const quick = (await req("GET", `${P}/payoff-order?strategy=rapidas`)).json;
    expect(quick.items.map((x: { openCents: number }) => x.openCents)).toEqual([...quick.items.map((x: { openCents: number }) => x.openCents)].sort((a, b) => a - b));
    await req("PATCH", `${P}/accounts/${emp.json.id}`, { negativado: true });
    const nome = (await req("GET", `${P}/payoff-order?strategy=nome`)).json;
    expect(nome.items[0].negativado).toBe(true);
    const parcela = nome.items.find((x: { monthlyRateBp: number }) => x.monthlyRateBp === 450);
    expect(parcela.monthlyInterestCents).toBe(Math.round(45000 * 450 / 10000));
    expect(nome.owners.find((o: { name: string }) => o.name === "Marcos").negativados).toBeGreaterThan(0);
    expect((await req("GET", `${P}/payoff-order?strategy=xpto`)).status).toBe(400);
  });
});

describe("Cartão sem contagem dupla e segurança do login", () => {
  it("compra no cartão vira despesa na data, cai na fatura certa e o pagamento da fatura não conta de novo", async () => {
    const thais = ((await req("GET", `${P}/people`)).json as { id: string; name: string }[]).find(p => p.name === "Thaís")!.id;
    const conta = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta teste", institution: "Banco Z", ownerPersonId: thais, openingBalanceCents: 100000 })).json;
    const card = (await req("POST", `${P}/accounts`, { type: "CARD", name: "Cartão teste", institution: "Banco Z", ownerPersonId: thais, creditLimitCents: 500000, closingDay: 3, dueDay: 10 })).json;
    // compras em 2027-01-02 (antes do fechamento dia 3) e 2027-01-05 (depois): faturas de 10/01 e 10/02
    const buy = (v: number, d: string) => req("POST", `${P}/expenses/quick`, { amountCents: v, category: "LAZER", description: "Compra cartão", date: d, personId: thais, cardAccountId: card.id });
    expect((await buy(10000, "2027-01-02")).status).toBe(201);
    await buy(5000, "2027-01-02");
    await buy(7000, "2027-01-05");
    const bills = (await req("GET", `${P}/titles?status=open`)).json.filter((t: { counterparty: string }) => t.counterparty === "Fatura Banco Z · Cartão Teste" || t.counterparty === "Fatura Banco Z · Cartão teste");
    const jan = bills.find((b: { dueDate: string }) => b.dueDate === "2027-01-10"), feb = bills.find((b: { dueDate: string }) => b.dueDate === "2027-02-10");
    expect(jan.amountCents).toBe(15000); expect(feb.amountCents).toBe(7000);
    // a compra não tirou dinheiro da conta
    let acc = (await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === conta.id);
    expect(acc.balanceCents).toBe(100000);
    // fatura oficial de janeiro chega com 16.000 (houve 1.000 de compra não lançada) e é paga pela conta
    await req("POST", `${P}/accounts/${card.id}/bill`, { amountCents: 16000, dueDate: "2027-01-10" });
    await req("POST", `${P}/titles/${jan.id}/settlements`, { amountCents: 16000, paidOn: "2027-01-10", accountId: conta.id });
    acc = (await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === conta.id);
    expect(acc.balanceCents).toBe(100000 - 16000);
    // extrato de jan/27: despesas = 15.000 (compras) + 1.000 (parte da fatura não lançada) — não 31.000
    const st = (await req("GET", `${P}/statement?from=2027-01&to=2027-01`)).json.months[0];
    expect(st.expenseCents).toBe(10000 + 5000 + 7000 + 1000);
    expect(st.cashOutCents).toBe(16000);
  });

  it("conta comum paga num cartão cadastrado vai para a fatura; cartão sem fatura continua saindo do caixa", async () => {
    const card = (await req("POST", `${P}/accounts`, { type: "CARD", name: "Cartão dois", institution: "Banco Y", creditLimitCents: 100000, closingDay: 20, dueDay: 28 })).json;
    const t = (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Farmácia teste", category: "SAUDE", amountCents: 4000, dueDate: "2027-03-05" })).json;
    expect((await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 4000, paidOn: "2027-03-05", cardAccountId: card.id })).status).toBe(201);
    const bill = (await req("GET", `${P}/titles?status=open`)).json.find((x: { dueDate: string; counterparty: string }) => x.dueDate === "2027-03-28" && x.counterparty.includes("Banco Y"));
    expect(bill.amountCents).toBe(4000);
    const loose = (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Antiga cartão", category: "OUTROS", amountCents: 900, dueDate: "2027-04-02" })).json;
    await req("POST", `${P}/titles/${loose.id}/settlements`, { amountCents: 900, paidOn: "2027-04-02", method: "CARD" });
    const st = (await req("GET", `${P}/statement?from=2027-03&to=2027-04`)).json.months;
    expect(st[0].cashOutCents).toBe(0); expect(st[0].expenseCents).toBe(4000);
    expect(st[1].cashOutCents).toBe(900);
  });

  it("limita tentativas de login por endereço de rede", async () => {
    const tryLogin = (ip: string) => app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ email: `naoexiste${Math.random()}@x.test`, password: "errada" }) });
    for (let i = 0; i < 20; i++) await tryLogin("203.0.113.9");
    const blocked = await tryLogin("203.0.113.9");
    expect((await blocked.json()).error.code).toBe("TOO_MANY_ATTEMPTS");
    // outro endereço segue livre
    expect((await (await tryLogin("198.51.100.7")).json()).error.code).toBe("INVALID_LOGIN");
  });
});

describe("Verificação em duas etapas", () => {
  const post = async (path: string, body: unknown, ck = "") => {
    const r = await app.request(path, { method: "POST", headers: { "content-type": "application/json", cookie: ck }, body: JSON.stringify(body) });
    const t = await r.text();
    return { status: r.status, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]!, json: t ? JSON.parse(t) : null };
  };
  it("ativa, exige código no login, aceita código de recuperação uma vez e o admin consegue zerar", async () => {
    const u = await createUser(db, { email: "mfa@familia.test", name: "Teste MFA", password: "frase-longa-do-teste" });
    const s1 = await post("/api/v1/auth/login", { email: "mfa@familia.test", password: "frase-longa-do-teste" });
    const ck = s1.cookie;
    const { secret, uri } = (await post("/api/v1/auth/2fa/setup", {}, ck)).json;
    expect(uri).toContain("otpauth://totp/");
    expect((await post("/api/v1/auth/2fa/enable", { code: "000000" }, ck)).status).toBe(422);
    const step = Math.floor(Date.now() / 30000);
    const en = await post("/api/v1/auth/2fa/enable", { code: totpAt(secret, step) }, ck);
    expect(en.json.recoveryCodes).toHaveLength(8);
    // o segredo não vai para o registro de alterações
    const leak = await db.query("SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'app_user' AND (new_data ? 'totp_secret' OR new_data ? 'totp_pending')");
    expect(leak.rows[0].n).toBe(0);

    const l = await post("/api/v1/auth/login", { email: "mfa@familia.test", password: "frase-longa-do-teste" });
    expect(l.json.mfaRequired).toBe(true); expect(l.cookie).toBe(""); // senha certa ainda não dá sessão
    expect((await post("/api/v1/auth/login/mfa", { challenge: l.json.challenge, code: totpAt(secret, step) })).json.error.code).toBe("MFA_INVALID"); // reuso bloqueado
    const ok = await post("/api/v1/auth/login/mfa", { challenge: l.json.challenge, code: totpAt(secret, step + 1) });
    expect(ok.status).toBe(200); expect(ok.json.totpEnabled).toBe(true); expect(ok.cookie).toMatch(/^nf_session=/);
    expect((await post("/api/v1/auth/login/mfa", { challenge: l.json.challenge, code: totpAt(secret, step + 1) })).json.error.code).toBe("MFA_EXPIRED"); // desafio é de uso único

    const rc = en.json.recoveryCodes[0];
    const l2 = await post("/api/v1/auth/login", { email: "mfa@familia.test", password: "frase-longa-do-teste" });
    expect((await post("/api/v1/auth/login/mfa", { challenge: l2.json.challenge, code: rc.toUpperCase() })).status).toBe(200);
    const l3 = await post("/api/v1/auth/login", { email: "mfa@familia.test", password: "frase-longa-do-teste" });
    expect((await post("/api/v1/auth/login/mfa", { challenge: l3.json.challenge, code: rc })).json.error.code).toBe("MFA_INVALID");

    expect((await post(`/api/v1/admin/users/${u.id}/reset-2fa`, {}, cookie)).status).toBe(204);
    const l4 = await post("/api/v1/auth/login", { email: "mfa@familia.test", password: "frase-longa-do-teste" });
    expect(l4.json.mfaRequired).toBeUndefined(); expect(l4.cookie).toMatch(/^nf_session=/);
  });
});

describe("Painel de dívidas", () => {
  it("separa por dono, soma no total e atualiza ao quitar; trocar o dono leva as parcelas junto", async () => {
    const ppl = (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    const thais = ppl.find(p => p.name === "Thaís")!.id, marcos = ppl.find(p => p.name === "Marcos")!.id;
    const sum = async () => (await req("GET", `${P}/debts/summary?asOf=2027-06-15`)).json;
    const row = (s: { owners: { personId: string | null }[] }, id: string) => s.owners.find(o => o.personId === id) as { debtOpenCents: number; paidThisMonthCents: number; progressPct: number } | undefined;
    const before = await sum();
    const b0 = { t: row(before, thais)?.debtOpenCents ?? 0, m: row(before, marcos)?.debtOpenCents ?? 0, tot: before.total.debtOpenCents, paid: before.total.paidCents };
    await req("POST", `${P}/accounts`, { type: "LOAN", name: "Empréstimo painel T", institution: "Loja P", ownerPersonId: thais, loan: { installmentCents: 10000, remaining: 3, firstOpenDueDate: "2027-07-10" } });
    const m = (await req("POST", `${P}/accounts`, { type: "LOAN", name: "Empréstimo painel M", institution: "Banco P", ownerPersonId: thais, loan: { installmentCents: 20000, remaining: 2, firstOpenDueDate: "2027-07-20" } })).json;
    // cadastrou no dono errado: corrige para o Marcos, as parcelas acompanham
    await req("PATCH", `${P}/accounts/${m.id}`, { ownerPersonId: marcos });
    let s = await sum();
    expect(row(s, thais)!.debtOpenCents - b0.t).toBe(30000);
    expect(row(s, marcos)!.debtOpenCents - b0.m).toBe(40000);
    expect(s.total.debtOpenCents - b0.tot).toBe(70000);
    // Marcos paga uma parcela
    const parcela = (await req("GET", `${P}/titles?status=open`)).json.find((t: { counterparty: string; dueDate: string }) => t.counterparty.includes("Empréstimo painel M") && t.dueDate === "2027-07-20");
    await req("POST", `${P}/titles/${parcela.id}/settlements`, { amountCents: 20000, paidOn: "2027-06-10" });
    s = await sum();
    expect(row(s, marcos)!.debtOpenCents - b0.m).toBe(20000);
    expect(s.total.paidCents - b0.paid).toBe(20000);
    expect(row(s, marcos)!.paidThisMonthCents).toBeGreaterThanOrEqual(20000);
    expect(row(s, marcos)!.progressPct).toBeGreaterThan(0);
    expect(s.total.owedCents).toBe(s.owners.reduce((a: number, o: { owedCents: number }) => a + o.owedCents, 0));
  });
});

describe("Registro de alterações e transferências", () => {
  it("grava quem alterou, filtra, corrige/exclui transferência com saldo voltando e respeita a retenção", async () => {
    const me = (await req("GET", "/api/v1/auth/me")).json;
    const a = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Origem log", institution: "Banco L", openingBalanceCents: 100000 })).json;
    const b = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Destino log", institution: "Banco L", openingBalanceCents: 0 })).json;
    const bal = async (id: string) => (await req("GET", `${P}/accounts`)).json.find((x: { id: string }) => x.id === id).balanceCents;
    const tr = (await req("POST", `${P}/transfers`, { fromAccountId: a.id, toAccountId: b.id, amountCents: 50000 })).json;
    expect([await bal(a.id), await bal(b.id)]).toEqual([50000, 50000]);
    expect((await req("PATCH", `${P}/transfers/${tr.id}`, { amountCents: 30000 })).status).toBe(200);
    expect([await bal(a.id), await bal(b.id)]).toEqual([70000, 30000]);
    const list = (await req("GET", `${P}/transfers`)).json;
    expect(list.find((x: { id: string }) => x.id === tr.id)).toMatchObject({ amountCents: 30000, createdByName: "Marcos" });

    // autor gravado e filtros funcionando
    const log = (await req("GET", `/api/v1/admin/audit?area=transferencias&actor=${me.id}&limit=10`)).json;
    expect(log[0]).toMatchObject({ who: "Marcos", action: "alterou", what: "Transferência" });
    expect(log[0].label.replace(/\s/g, " ")).toBe("R$ 500,00 → R$ 300,00");
    expect((await req("GET", `/api/v1/admin/audit?area=transferencias&actor=system&limit=10`)).json.find((l: { label: string }) => l.label.includes("300,00"))).toBeUndefined();

    // membro não exclui transferência de outra pessoa
    await createUser(db, { email: "membro-log@familia.test", name: "Membro Log", password: "frase-longa-membro-1" });
    const ml = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "membro-log@familia.test", password: "frase-longa-membro-1" }) });
    const mck = (ml.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await req("DELETE", `${P}/transfers/${tr.id}`, undefined, { cookie: mck })).status).toBe(403);

    expect((await req("DELETE", `${P}/transfers/${tr.id}`)).status).toBe(204);
    expect([await bal(a.id), await bal(b.id)]).toEqual([100000, 0]);
    expect((await req("GET", `/api/v1/admin/audit?area=transferencias&limit=5`)).json[0]).toMatchObject({ who: "Marcos", action: "excluiu" });

    // retenção: padrão 12 meses; só o root muda; o ciclo diário tira o que passou do prazo
    expect((await req("GET", "/api/v1/admin/audit/retention")).json.months).toBe(0);
    expect((await req("PUT", "/api/v1/admin/audit/retention", { months: 2 })).json.months).toBe(2);
    await db.query("INSERT INTO audit_log (table_name, row_id, action, at) VALUES ('title', 'velho', 'INSERT', now() - interval '3 months')");
    const cron = await app.request("/api/v1/cron/recurrences", { headers: { authorization: "Bearer segredo-cron" } });
    expect((await cron.json()).auditPruned).toBeGreaterThanOrEqual(1);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_log WHERE row_id = 'velho'")).rows[0].n).toBe(0);
  });
});

describe("Importar cadastro", () => {
  it("prévia não grava, cria o que é novo, não duplica e aponta erros", async () => {
    const file = { version: 1, items: [
      { type: "CHECKING", institution: "Banco Imp", name: "Conta", owner: "Thais", openingBalanceCents: 123456 },
      { type: "CARD", institution: "Banco Imp", name: "Cartão", owner: "Marcos", creditLimitCents: 500000, closingDay: 3, dueDay: 10, monthlyRateBp: 1320,
        currentBill: { amountCents: 263500, dueDate: "2027-08-10" } },
      { type: "LOAN", institution: "Pessoa Imp", name: "Empréstimo pessoal", owner: "Marcos", negativado: false,
        loan: { installmentCents: 100000, remaining: 3, firstOpenDueDate: "2027-08-15" } },
      { type: "LOAN", institution: "Loja Imp", name: "Sem parcelas", owner: "Marcos" },
      { type: "CHECKING", institution: "Banco Imp", name: "Fantasma", owner: "Ninguém" },
    ] };
    const pre = (await req("POST", `${P}/import/accounts?dryRun=1`, file)).json;
    expect(pre.rows.map((r: { status: string }) => r.status)).toEqual(["novo", "novo", "novo", "erro", "erro"]);
    expect(pre.rows[1].summary).toContain("juros 13,2% a.m.");
    expect((await req("GET", `${P}/accounts`)).json.some((a: { institution: string }) => a.institution === "Banco Imp")).toBe(false);
    const done = (await req("POST", `${P}/import/accounts`, file)).json;
    expect(done.created).toBe(3);
    const accs = (await req("GET", `${P}/accounts`)).json.filter((a: { institution: string }) => a.institution?.endsWith("Imp"));
    expect(accs).toHaveLength(3);
    expect(accs.find((a: { type: string }) => a.type === "CHECKING")).toMatchObject({ ownerName: "Thaís", balanceCents: 123456 });
    const again = (await req("POST", `${P}/import/accounts`, file)).json;
    expect(again.created).toBe(0);
    expect(again.rows.slice(0, 3).every((r: { status: string }) => r.status === "ja_existe")).toBe(true);
  });
});

describe("Perfil só combinados", () => {
  it("vê e marca só os próprios combinados; finanças são negadas no servidor", async () => {
    const pid = (await req("POST", `${P}/people`, { name: "Membro Combinados" })).json.id;
    const u = (await req("POST", "/api/v1/admin/users", { email: "combinados@familia.test", name: "Combinados", personId: pid, conductOnly: true, password: "frase-longa-combinados-1" })).json;
    expect(u).toMatchObject({ conductOnly: true, isGuardian: false });
    expect((await req("POST", "/api/v1/admin/users", { email: "x@familia.test", name: "X", role: "ADMIN", conductOnly: true, password: "frase-longa-x-12345" })).status).toBeGreaterThanOrEqual(403);
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "combinados@familia.test", password: "frase-longa-combinados-1" }) });
    const ck = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
    const as = (m: string, path: string, body?: unknown) => req(m, path, body, { cookie: ck });
    for (const path of [`${P}/dashboard`, `${P}/accounts`, `${P}/titles`, `${P}/debts/summary`, `${P}/ranking`, `${P}/statement?from=2027-01&to=2027-01`, "/api/v1/byte4tech/titles", "/api/v1/admin/audit"])
      expect((await as("GET", path)).status, path).toBe(403);
    expect((await as("POST", `${P}/expenses/quick`, { amountCents: 100, description: "x", category: "OUTROS" })).status).toBe(403);
    expect((await as("GET", "/api/v1/auth/me")).json.conductOnly).toBe(true);
    expect((await as("GET", `${P}/conduct/board`)).status).toBe(200);
    const al = (await as("GET", `${P}/conduct/allowance`)).json;
    expect(al.people.every((p: { personId: string }) => p.personId === pid)).toBe(true);
    const rule = (await req("POST", `${P}/conduct/rules`, { kind: "HABIT", name: "Arrumar a cama teste", assignees: [{ personId: pid }] })).json;
    expect((await as("POST", `${P}/conduct/checks`, { personId: pid, ruleId: rule.id, day: new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }), checked: true })).status).toBeLessThan(300);
    const other = (await req("POST", `${P}/people`, { name: "Outra Pessoa" })).json.id;
    expect((await as("POST", `${P}/conduct/checks`, { personId: other, ruleId: rule.id, day: "2026-11-22", checked: true })).status).toBe(403);
  });
});

describe("Fechamento do mês e aprovação de checks", () => {
  const login = async (email: string, password: string) => {
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  const sp = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const monthsAgo = (n: number) => { const [y, m] = sp().split("-").map(Number) as [number, number]; const d = new Date(Date.UTC(y, m - 1 - n, 10)); return d.toISOString().slice(0, 10); };

  it("mês fechado (a partir do dia 5 do mês seguinte) só aceita correção do root", async () => {
    await createUser(db, { email: "resp@familia.test", name: "Responsável", role: "ADMIN", password: "frase-longa-resp-12" });
    const ck = await login("resp@familia.test", "frase-longa-resp-12");
    const t = (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Conta fechamento", category: "OUTROS", amountCents: 5000, dueDate: monthsAgo(2) })).json;
    // não-root: mês de 2 meses atrás está fechado
    const r1 = await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 1000, paidOn: monthsAgo(2) }, { cookie: ck });
    expect(r1.status).toBe(422); expect(r1.json.error.code).toBe("MONTH_CLOSED"); expect(r1.json.error.message).toContain("Só o root");
    // não-root no mês atual: ok
    expect((await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 1000, paidOn: sp() }, { cookie: ck })).status).toBe(201);
    // root corrige o mês fechado
    expect((await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 1000, paidOn: monthsAgo(2) })).status).toBe(201);
    // não-root não altera valor de conta que tem pagamento em mês fechado
    expect((await req("PATCH", `${P}/titles/${t.id}`, { amountCents: 9000 }, { cookie: ck })).json.error.code).toBe("MONTH_CLOSED");
    // gasto rápido com data no mês fechado também é recusado (e nada fica pela metade)
    const before = (await req("GET", `${P}/titles`)).json.length;
    expect((await req("POST", `${P}/expenses/quick`, { amountCents: 700, description: "Esquecido", category: "OUTROS", date: monthsAgo(2) }, { cookie: ck })).status).toBe(422);
    expect((await req("GET", `${P}/titles`)).json.length).toBe(before);
  });

  it("check de quem é só combinados fica pendente até um responsável aprovar; recusado não conta", async () => {
    const pid = (await req("POST", `${P}/people`, { name: "Criança Aprova" })).json.id;
    await req("POST", "/api/v1/admin/users", { email: "aprova@familia.test", name: "Aprova", personId: pid, conductOnly: true, password: "frase-longa-aprova-1" });
    await db.query("UPDATE app_user SET must_change_password = false WHERE email = 'aprova@familia.test'");
    const kid = await login("aprova@familia.test", "frase-longa-aprova-1");
    const r1 = (await req("POST", `${P}/conduct/rules`, { kind: "HABIT", name: "Tarefa aprova 1", assignees: [{ personId: pid }] })).json;
    const r2 = (await req("POST", `${P}/conduct/rules`, { kind: "HABIT", name: "Tarefa aprova 2", assignees: [{ personId: pid }] })).json;
    const day = sp();
    await db.query("UPDATE conduct_rule SET starts_on = $1 WHERE id = ANY($2)", [day, [r1.id, r2.id]]); // tarefa nova vale a partir de amanhã; aqui, já hoje
    expect((await req("POST", `${P}/conduct/checks`, { personId: pid, ruleId: r1.id, day, checked: true }, { cookie: kid })).json.pending).toBe(true);
    await req("POST", `${P}/conduct/checks`, { personId: pid, ruleId: r2.id, day, checked: true }, { cookie: kid });
    const item = async (ruleId: string) => (await req("GET", `${P}/conduct/board`)).json.rows.find((r: { personId: string }) => r.personId === pid)
      .grid.find((g: { day: string }) => g.day === day).items.find((i: { ruleId: string }) => i.ruleId === ruleId);
    expect(await item(r1.id)).toMatchObject({ done: false, pending: true });
    const pend = (await req("GET", `${P}/conduct/pending`)).json.filter((p: { personId: string }) => p.personId === pid);
    expect(pend).toHaveLength(2);
    // a criança não aprova a si mesma
    expect((await req("POST", `${P}/conduct/checks/review`, { personId: pid, ruleId: r1.id, day, approve: true }, { cookie: kid })).status).toBe(403);
    expect((await req("POST", `${P}/conduct/checks/review`, { personId: pid, ruleId: r1.id, day, approve: true })).status).toBe(200);
    expect((await req("POST", `${P}/conduct/checks/review`, { personId: pid, ruleId: r2.id, day, approve: false })).status).toBe(200);
    expect(await item(r1.id)).toMatchObject({ done: true, pending: false });
    expect(await item(r2.id)).toMatchObject({ done: false, pending: false });
    // aprovado: a criança não desfaz sozinha
    expect((await req("POST", `${P}/conduct/checks`, { personId: pid, ruleId: r1.id, day, checked: false }, { cookie: kid })).json.error.code).toBe("ALREADY_APPROVED");
    expect((await req("GET", `${P}/conduct/pending`)).json.filter((p: { personId: string }) => p.personId === pid)).toHaveLength(0);
  });
});

describe("Avisos no celular", () => {
  it("avisa responsáveis no check pendente, a criança na aprovação, contas do dia no cron e limpa aparelho cancelado", async () => {
    const { setSender } = await import("../src/push.js");
    const sent: { endpoint: string; body: { title: string; body: string } }[] = [];
    setSender(async (sub, payload) => { if (sub.endpoint.includes("cancelado")) throw Object.assign(new Error("gone"), { statusCode: 410 }); sent.push({ endpoint: sub.endpoint, body: JSON.parse(payload) }); });
    const k1 = (await req("GET", "/api/v1/push/key")).json.publicKey;
    expect(k1).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect((await req("GET", "/api/v1/push/key")).json.publicKey).toBe(k1); // chave estável
    const sub = (name: string) => ({ endpoint: `https://push.example/${name}`, keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } });
    expect((await req("POST", "/api/v1/push/subscribe", sub("pai"))).status).toBe(201);
    await req("POST", "/api/v1/push/subscribe", sub("pai-cancelado"));

    const pid = (await req("POST", `${P}/people`, { name: "Criança Aviso" })).json.id;
    await req("POST", "/api/v1/admin/users", { email: "aviso@familia.test", name: "Aviso", personId: pid, conductOnly: true, password: "frase-longa-aviso-12" });
    await db.query("UPDATE app_user SET must_change_password = false WHERE email = 'aviso@familia.test'");
    const lr = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "aviso@familia.test", password: "frase-longa-aviso-12" }) });
    const kid = (lr.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await req("POST", "/api/v1/push/subscribe", sub("crianca"), { cookie: kid })).status).toBe(201);

    const rule = (await req("POST", `${P}/conduct/rules`, { kind: "HABIT", name: "Guardar brinquedos", assignees: [{ personId: pid }] })).json;
    const day = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    sent.length = 0;
    await req("POST", `${P}/conduct/checks`, { personId: pid, ruleId: rule.id, day, checked: true }, { cookie: kid });
    expect(sent.find(s => s.endpoint.endsWith("/pai"))?.body).toMatchObject({ title: "Criança Aviso marcou uma tarefa", body: "Guardar brinquedos — toque para aprovar." });
    expect(sent.some(s => s.endpoint.endsWith("/crianca"))).toBe(false);
    // aparelho cancelado (410) é removido
    expect((await db.query("SELECT count(*)::int AS n FROM push_subscription WHERE endpoint LIKE '%cancelado'")).rows[0].n).toBe(0);

    sent.length = 0;
    await req("POST", `${P}/conduct/checks/review`, { personId: pid, ruleId: rule.id, day, approve: true });
    expect(sent.map(s => s.endpoint)).toEqual(["https://push.example/crianca"]);
    expect(sent[0]!.body.title).toBe("Tarefa aprovada ✓");

    // cron: conta que vence hoje vira lembrete para os responsáveis
    await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Conta de hoje", category: "OUTROS", amountCents: 12345, dueDate: day });
    sent.length = 0;
    const cron = await (await app.request("/api/v1/cron/recurrences", { headers: { authorization: "Bearer segredo-cron" } })).json();
    expect(cron.pushed).toBeGreaterThanOrEqual(1);
    expect(sent.find(s => s.endpoint.endsWith("/pai"))!.body.body).toContain("Conta de hoje");
    // a criança não recebe aviso de contas
    expect(sent.some(s => s.endpoint.endsWith("/crianca"))).toBe(false);
  });
});

describe("Importar extrato OFX", () => {
  it("lê OFX 1.x e 2.x, vírgula decimal e cartão", async () => {
    const { parseOfx } = await import("../src/statement.js");
    const sgml = `OFXHEADER:100\nCHARSET:1252\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103120000[-3:BRT]<TRNAMT>-45,90<FITID>A1<MEMO>IFOOD *Restaurante
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261105<TRNAMT>1500.00<FITID>A2<NAME>PIX RECEBIDO<MEMO>Cliente
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const a = parseOfx(sgml);
    expect(a.isCard).toBe(false);
    expect(a.txns).toEqual([
      { fitid: "A1", date: "2026-11-03", amountCents: -4590, memo: "IFOOD *Restaurante" },
      { fitid: "A2", date: "2026-11-05", amountCents: 150000, memo: "PIX RECEBIDO · Cliente" },
    ]);
    const xml = `<?xml version="1.0"?><OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261110</DTPOSTED><TRNAMT>-12.34</TRNAMT><FITID>X9</FITID><MEMO>Uber *Trip</MEMO></STMTTRN></BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
    const b = parseOfx(xml);
    expect(b.isCard).toBe(true);
    expect(b.txns[0]).toMatchObject({ fitid: "X9", amountCents: -1234, memo: "Uber *Trip" });
  });

  it("classifica, reconhece o já lançado e a transferência com a família, não duplica e aprende a categoria", async () => {
    const d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const ymd = d.replace(/-/g, "");
    const ppl = (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    const marcos = ppl.find(p => p.name === "Marcos")!.id;
    const ofxPerson = (await req("POST", `${P}/people`, { name: "Joana Extrato" })).json.id;
    const minha = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta OFX", institution: "Banco OFX", ownerPersonId: marcos, openingBalanceCents: 500000 })).json;
    const dela = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta da Joana", institution: "Banco J", ownerPersonId: ofxPerson, openingBalanceCents: 0 })).json;
    // lançado à mão antes de importar
    await req("POST", `${P}/expenses/quick`, { amountCents: 8000, description: "Padaria do bairro", category: "ALIMENTACAO", date: d, accountId: minha.id, personId: marcos });
    const ofx = `<OFX><BANKTRANLIST>
<STMTTRN><DTPOSTED>${ymd}<TRNAMT>-80.00<FITID>F1<MEMO>PADARIA BOM PAO
<STMTTRN><DTPOSTED>${ymd}<TRNAMT>-59.90<FITID>F2<MEMO>NETFLIX.COM
<STMTTRN><DTPOSTED>${ymd}<TRNAMT>-300.00<FITID>F3<MEMO>PIX ENVIADO JOANA SILVA
<STMTTRN><DTPOSTED>${ymd}<TRNAMT>-77.77<FITID>F4<MEMO>LOJA QUALQUER 123
</BANKTRANLIST></OFX>`;
    const pre = (await req("POST", `${P}/import/statement/preview`, { accountId: minha.id, text: ofx })).json;
    const by = (id: string) => pre.rows.find((r: { fitid: string }) => r.fitid === id);
    expect(by("F1")).toMatchObject({ status: "ja_lancado", action: "ignorar" });
    expect(by("F2")).toMatchObject({ status: "novo", action: "despesa", category: "ASSINATURAS" });
    expect(by("F3")).toMatchObject({ status: "novo", action: "transferencia", toAccountId: dela.id });
    expect(by("F4")).toMatchObject({ status: "novo", action: "despesa", category: "OUTROS" });

    const rows = pre.rows.map((r: { status: string; fitid: string; category: string; action: string }) => ({ ...r, action: r.status === "novo" ? r.action : "ignorar",
      category: r.fitid === "F4" ? "PRESENTES" : r.category }))
      .map(({ status: _s, hint: _h, ...x }: { status: string; hint: string }) => x);
    const done = (await req("POST", `${P}/import/statement`, { accountId: minha.id, rows })).json;
    expect(done).toMatchObject({ despesas: 2, transferencias: 1, ignorados: 1, erros: [] });
    const bal = async (id: string) => (await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === id).balanceCents;
    expect(await bal(minha.id)).toBe(500000 - 8000 - 5990 - 30000 - 7777);
    expect(await bal(dela.id)).toBe(30000);

    // reimportar o mesmo arquivo não duplica
    const again = (await req("POST", `${P}/import/statement/preview`, { accountId: minha.id, text: ofx })).json;
    expect(again.rows.every((r: { status: string }) => r.status === "ja_importado")).toBe(true);
    // aprende: mesma loja em outro mês vem com a categoria escolhida
    const novo = `<OFX><STMTTRN><DTPOSTED>${ymd}<TRNAMT>-10.00<FITID>F9<MEMO>LOJA QUALQUER 456</OFX>`;
    expect((await req("POST", `${P}/import/statement/preview`, { accountId: minha.id, text: novo })).json.rows[0]).toMatchObject({ category: "PRESENTES", hint: "como da última vez" });
  });
});

describe("Orçamento por categoria", () => {
  it("mostra gasto x teto no mês e avisa uma vez ao cruzar 80% e 100%", async () => {
    const { setSender } = await import("../src/push.js");
    const sent: string[] = [];
    // conta só o aparelho deste teste (o admin já tem outros inscritos de testes anteriores)
    setSender(async (sub, payload) => { if (sub.endpoint.endsWith("/orc")) sent.push(JSON.parse(payload).title); });
    await req("POST", "/api/v1/push/subscribe", { endpoint: "https://push.example/orc", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } });
    const d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    expect((await req("PUT", `${P}/budget/DELIVERY`, { limitCents: 10000 })).status).toBe(200);
    const gasto = (v: number) => req("POST", `${P}/expenses/quick`, { amountCents: v, description: "Lanche app", category: "DELIVERY", date: d });
    await gasto(5000);
    expect(sent.filter(t => t.includes("Delivery"))).toEqual([]);
    await gasto(3500); // 85%
    await gasto(500);  // 90%: não repete o de 80%
    expect(sent.filter(t => t.includes("Delivery"))).toEqual(["Orçamento em 80%: Delivery"]);
    await gasto(2000); // 110%
    expect(sent.filter(t => t.includes("Delivery"))).toEqual(["Orçamento em 80%: Delivery", "Orçamento estourado: Delivery"]);
    const b = (await req("GET", `${P}/budget`)).json;
    expect(b.items.find((i: { category: string }) => i.category === "DELIVERY")).toMatchObject({ limitCents: 10000, spentCents: 11000, leftCents: -1000, pct: 110 });
    // membro comum não muda o orçamento; tirar o teto remove da lista
    expect((await req("PUT", `${P}/budget/DELIVERY`, { limitCents: null })).status).toBe(200);
    expect((await req("GET", `${P}/budget`)).json.items.some((i: { category: string }) => i.category === "DELIVERY")).toBe(false);
  });
});

describe("Pedidos de compra", () => {
  it("criança pede, responsável troca a conta e aprova (vira gasto dela); recusa exige motivo; quem pede não aprova", async () => {
    const { setSender } = await import("../src/push.js");
    const sent: { to: string; title: string }[] = [];
    setSender(async (sub, payload) => { sent.push({ to: sub.endpoint, title: JSON.parse(payload).title }); });
    const login = async (email: string, pw: string) => ((await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: pw }) })).headers.get("set-cookie") ?? "").split(";")[0]!;
    const pid = (await req("POST", `${P}/people`, { name: "Criança Pedido" })).json.id;
    await req("POST", "/api/v1/admin/users", { email: "pedido@familia.test", name: "Pedido", personId: pid, conductOnly: true, password: "frase-longa-pedido-12" });
    await db.query("UPDATE app_user SET must_change_password = false WHERE email = 'pedido@familia.test'");
    const kid = await login("pedido@familia.test", "frase-longa-pedido-12");
    await req("POST", "/api/v1/push/subscribe", { endpoint: "https://push.example/pedido-pai", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } });
    await req("POST", "/api/v1/push/subscribe", { endpoint: "https://push.example/pedido-kid", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }, { cookie: kid });
    const nu = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta pedido A", institution: "Banco PA", openingBalanceCents: 0 })).json;
    const inter = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta pedido B", institution: "Banco PB", openingBalanceCents: 100000 })).json;

    // a criança vê as opções (só nomes) e pede pelo banco A
    const src = (await req("GET", `${P}/requests/sources`, undefined, { cookie: kid })).json;
    expect(src.some((s: { id: string }) => s.id === nu.id)).toBe(true);
    expect(src[0].balanceCents).toBeUndefined();
    sent.length = 0;
    const r1 = (await req("POST", `${P}/requests`, { description: "Caderno", amountCents: 3500, category: "EDUCACAO", accountId: nu.id }, { cookie: kid })).json;
    expect(r1).toMatchObject({ status: "PENDING", forPersonId: pid, accountId: nu.id });
    expect(sent.some(s => s.to.endsWith("pedido-pai") && s.title === "Pedido de Pedido")).toBe(true);
    expect(sent.some(s => s.to.endsWith("pedido-kid"))).toBe(false);
    // a criança não aprova
    expect((await req("POST", `${P}/requests/${r1.id}/review`, { approve: true }, { cookie: kid })).status).toBe(403);
    // recusar sem motivo não pode
    expect((await req("POST", `${P}/requests/${r1.id}/review`, { approve: false })).json.error.code).toBe("NOTE_REQUIRED");
    sent.length = 0;
    const rej = (await req("POST", `${P}/requests/${r1.id}/review`, { approve: false, note: "Sem saldo no A, peça pelo B" })).json;
    expect(rej).toMatchObject({ status: "REJECTED", reviewNote: "Sem saldo no A, peça pelo B" });
    expect(sent.find(s => s.to.endsWith("pedido-kid"))?.title).toBe("Pedido não aprovado");

    // pede de novo; o responsável aprova trocando para o banco B
    const r2 = (await req("POST", `${P}/requests`, { description: "Caderno", amountCents: 3500, category: "EDUCACAO", accountId: nu.id }, { cookie: kid })).json;
    const ok = (await req("POST", `${P}/requests/${r2.id}/review`, { approve: true, accountId: inter.id })).json;
    expect(ok).toMatchObject({ status: "APPROVED", paidAccountId: inter.id });
    expect((await req("POST", `${P}/requests/${r2.id}/review`, { approve: true, accountId: inter.id })).status).toBe(409); // não aprova duas vezes
    const bal = (await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === inter.id).balanceCents;
    expect(bal).toBe(100000 - 3500);
    const t = (await req("GET", `${P}/titles?person=${pid}`)).json.find((x: { counterparty: string }) => x.counterparty === "Pedido: Caderno");
    expect(t).toMatchObject({ amountCents: 3500, category: "EDUCACAO", personId: pid });

    // a criança só vê os próprios pedidos; o responsável vê todos
    expect((await req("GET", `${P}/requests`, undefined, { cookie: kid })).json.every((x: { requestedBy: string; forPersonId: string }) => x.requestedBy !== undefined && x.forPersonId === pid)).toBe(true);
    // quem pede não aprova o próprio pedido
    const own = (await req("POST", `${P}/requests`, { description: "Fone", amountCents: 9900, accountId: inter.id })).json;
    expect((await req("POST", `${P}/requests/${own.id}/review`, { approve: true })).json.error.code).toBe("OWN_REQUEST");
    expect((await req("POST", `${P}/requests/${own.id}/cancel`)).json.status).toBe("CANCELED");
  });
});

describe("Baixa com desconto", () => {
  it("dívida de 1.800 quitada por 1.500: fecha, sai só 1.500 do caixa e os 300 não viram despesa", async () => {
    const d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const conta = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta desconto", institution: "Banco D", openingBalanceCents: 300000 })).json;
    await req("POST", `${P}/accounts`, { type: "LOAN", name: "Dívida desconto", institution: "Credor D", loan: { installmentCents: 180000, remaining: 1, firstOpenDueDate: d } });
    const t = (await req("GET", `${P}/titles?status=open`)).json.find((x: { counterparty: string }) => x.counterparty.startsWith("Credor D · Dívida desconto"));
    const before = (await req("GET", `${P}/statement?from=${d.slice(0, 7)}&to=${d.slice(0, 7)}`)).json.months[0];
    const r = await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 150000, paidOn: d, accountId: conta.id, discountRest: true });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: "SETTLED", openCents: 0 });
    expect(r.json.settlements.map((s: { method: string; amountCents: number }) => `${s.method}:${s.amountCents}`).sort()).toEqual(["ACCOUNT:150000", "DISCOUNT:30000"]);
    expect((await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === conta.id).balanceCents).toBe(150000);
    const after = (await req("GET", `${P}/statement?from=${d.slice(0, 7)}&to=${d.slice(0, 7)}`)).json.months[0];
    expect(after.cashOutCents - before.cashOutCents).toBe(150000);
    expect(after.amortizationCents - before.amortizationCents).toBe(150000);
    expect(after.expenseCents - before.expenseCents).toBe(0);
    // painel de dívidas mostra a economia (juros evitados / desconto)
    expect((await req("GET", `${P}/debts/summary`)).json.total.savedCents).toBeGreaterThanOrEqual(30000);
    // receber não aceita desconto por este caminho
    const rec = (await req("POST", `${P}/titles`, { kind: "RECEIVABLE", nature: "INCOME", counterparty: "Cliente D", category: "RENDA", amountCents: 1000, dueDate: d })).json;
    expect((await req("POST", `${P}/titles/${rec.id}/settlements`, { amountCents: 500, paidOn: d, discountRest: true })).json.error.code).toBe("DISCOUNT_PAYABLE_ONLY");
    expect((await req("GET", `${P}/titles/${rec.id}`)).json.settledCents).toBe(0); // nada ficou pela metade
  });
});

describe("Importar contas automáticas", () => {
  it("cria a conta automática, não duplica e aponta erro de campo", async () => {
    const file = { version: 1, items: [
      { type: "RECURRENCE", kind: "PAYABLE", nature: "EXPENSE", description: "Contador teste import", category: "FIXO", defaultAmountCents: 30000, dueDay: 10, startMonth: "2027-01" },
      { type: "RECURRENCE", kind: "PAYABLE", nature: "EXPENSE", description: "Sem mês", category: "FIXO" },
    ] };
    const pre = (await req("POST", `${P}/import/accounts?dryRun=1`, file)).json;
    expect(pre.rows.map((r: { status: string }) => r.status)).toEqual(["novo", "erro"]);
    expect(pre.rows[0].summary.replace(/\s/g, " ")).toBe("a pagar R$ 300,00 todo dia 10 desde 01/2027");
    expect((await req("POST", `${P}/import/accounts`, file)).json.created).toBe(1);
    expect((await req("GET", `${P}/recurrences`)).json.some((r: { description: string }) => r.description === "Contador teste import")).toBe(true);
    expect((await req("POST", `${P}/import/accounts`, file)).json.rows[0].status).toBe("ja_existe");
  });
});

describe("Consistência (nada pela metade)", () => {
  it("dois toques simultâneos com a mesma chave gravam um pagamento só", async () => {
    const d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const t = (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Conta toque duplo", category: "OUTROS", amountCents: 5000, dueDate: d })).json;
    const key = `k-${Math.random()}`;
    const [a, b] = await Promise.all([1, 2].map(() => req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 5000, paidOn: d }, { "idempotency-key": key })));
    expect([a!.status, b!.status].sort()).toEqual([200, 201]);
    expect((await req("GET", `${P}/titles/${t.id}`)).json.settlements).toHaveLength(1);
  });

  it("importação que falha numa linha não deixa conta órfã e permite tentar de novo", async () => {
    const login = async (email: string, pw: string) => ((await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: pw }) })).headers.get("set-cookie") ?? "").split(";")[0]!;
    await createUser(db, { email: "import-nr@familia.test", name: "Import NR", role: "ADMIN", password: "frase-longa-import-12" });
    const ck = await login("import-nr@familia.test", "frase-longa-import-12");
    const conta = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta import falha", institution: "Banco IF", openingBalanceCents: 0 })).json;
    const [y, m] = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }).split("-").map(Number) as [number, number];
    const old = new Date(Date.UTC(y, m - 3, 10)).toISOString().slice(0, 10); // mês já fechado
    const rows = [{ fitid: "RF1", date: old, amountCents: 77700, memo: "RECEITA MES FECHADO", action: "receita", category: "RENDA" }];
    const r = (await req("POST", `${P}/import/statement`, { accountId: conta.id, rows }, { cookie: ck })).json;
    expect(r.receitas).toBe(0); expect(r.erros).toHaveLength(1);
    expect(r.erros[0].erro).toContain("fechado");
    const orphan = (await db.query("SELECT count(*)::int AS n FROM title WHERE counterparty = 'RECEITA MES FECHADO' AND deleted_at IS NULL")).rows[0].n;
    expect(orphan).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM bank_txn WHERE account_id = $1", [conta.id])).rows[0].n).toBe(0);
    // o root consegue importar a mesma linha depois
    expect((await req("POST", `${P}/import/statement`, { accountId: conta.id, rows })).json.receitas).toBe(1);
  });
});

describe("Segurança extra", () => {
  it("trocar senha com a senha atual errada 5 vezes bloqueia e derruba as sessões", async () => {
    await createUser(db, { email: "chute@familia.test", name: "Chute", password: "frase-longa-chute-12" });
    const r = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "chute@familia.test", password: "frase-longa-chute-12" }) });
    const ck = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
    const tryChange = () => req("POST", "/api/v1/auth/password", { current: "errada-123456", next: "outra-frase-longa-1" }, { cookie: ck });
    for (let i = 0; i < 4; i++) expect((await tryChange()).json.error.code).toBe("INVALID_LOGIN");
    expect((await tryChange()).json.error.code).toBe("LOCKED");
    expect((await req("GET", "/api/v1/auth/me", undefined, { cookie: ck })).status).toBe(401); // sessão derrubada
    // nem a senha certa entra durante o bloqueio
    const l = await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "chute@familia.test", password: "frase-longa-chute-12" }) });
    expect((await l.json()).error.code).toBe("LOCKED");
  });

  it("recusa envio maior que 4 MB", async () => {
    const big = "x".repeat(4 * 1024 * 1024 + 10);
    const r = await req("POST", `${P}/import/statement/preview`, { accountId: "00000000-0000-0000-0000-000000000000", text: big });
    expect(r.status).toBe(413);
  });
});

describe("Indicadores", () => {
  it("fecha as contas do mês: receita, despesa, resultado, categorias e 12 meses de tendência", async () => {
    const r = (await req("GET", `${P}/report?month=2027-01`)).json;
    expect(r.trend).toHaveLength(12);
    expect(r.trend.at(-1).month).toBe("2027-01");
    const st = (await req("GET", `${P}/statement?from=2027-01&to=2027-01`)).json.months[0];
    expect(r.kpis).toMatchObject({ incomeCents: st.incomeCents, expenseCents: st.expenseCents, resultCents: st.incomeCents - st.expenseCents });
    const cats = r.byCategory.reduce((a: number, c: { cents: number }) => a + c.cents, 0);
    expect(cats).toBeGreaterThan(0);
    expect(r.byPerson.reduce((a: number, c: { cents: number }) => a + c.cents, 0)).toBe(cats);
    expect((await req("GET", `${P}/report?month=janeiro`)).status).toBe(400);
  });
});

describe("Importar gastos (cupons lidos no chat)", () => {
  it("lança na conta ou no cartão pelo nome, não duplica e aponta conta desconhecida", async () => {
    const d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
    const conta = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta cupom", institution: "Banco Cupom", openingBalanceCents: 100000 })).json;
    await req("POST", `${P}/accounts`, { type: "CARD", name: "Cartão cupom", institution: "Banco Cupom", creditLimitCents: 100000, closingDay: 28, dueDay: 5 });
    const file = { version: 1, items: [
      { type: "EXPENSE", description: "Mercado do cupom", amountCents: 4590, date: d, category: "ALIMENTACAO", owner: "Marcos", account: "Banco Cupom · Conta cupom" },
      { type: "EXPENSE", description: "Farmácia do cupom", amountCents: 2300, date: d, category: "SAUDE", account: "banco cupom · cartão cupom" },
      { type: "EXPENSE", description: "Sem conta", amountCents: 1000, date: d, category: "OUTROS", account: "Banco Inexistente · X" },
    ] };
    const pre = (await req("POST", `${P}/import/accounts?dryRun=1`, file)).json;
    expect(pre.rows.map((r: { status: string }) => r.status)).toEqual(["novo", "novo", "erro"]);
    expect((await req("POST", `${P}/import/accounts`, file)).json.created).toBe(2);
    expect((await req("GET", `${P}/accounts`)).json.find((a: { id: string }) => a.id === conta.id).balanceCents).toBe(100000 - 4590);
    const bill = (await req("GET", `${P}/titles?status=open`)).json.find((t: { counterparty: string }) => t.counterparty.includes("Banco Cupom · Cartão cupom"));
    expect(bill.amountCents).toBe(2300); // foi para a fatura do cartão
    expect((await req("POST", `${P}/import/accounts`, file)).json.rows.slice(0, 2).every((r: { status: string }) => r.status === "ja_existe")).toBe(true);
    // lançado à mão com outro nome (mesmo valor, dia e pessoa) → provável duplicado, não entra
    const ppl = (await req("GET", `${P}/people`)).json as { id: string; name: string }[];
    const thais = ppl.find(p => p.name === "Thaís")!.id;
    await req("POST", `${P}/expenses/quick`, { amountCents: 7777, description: "mercado", category: "ALIMENTACAO", date: d, personId: thais });
    const cupom = { version: 1, items: [{ type: "EXPENSE", description: "Supermercado Big", amountCents: 7777, date: d, category: "ALIMENTACAO", owner: "Thaís" }] };
    const p2 = (await req("POST", `${P}/import/accounts?dryRun=1`, cupom)).json.rows[0];
    expect(p2.status).toBe("ja_existe"); expect(p2.summary).toContain('provável duplicado de "mercado"');
  });
});

describe("Caixa de cupons e leitor com chave limitada", () => {
  it("envia, lista por permissão, o leitor só vê a caixa, marca lido, chave revogada para de funcionar e a limpeza apaga", async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]).toString("base64");
    const login = async (email: string, pw: string) => ((await app.request("/api/v1/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: pw }) })).headers.get("set-cookie") ?? "").split(";")[0]!;
    const pid = (await req("POST", `${P}/people`, { name: "Criança Cupom" })).json.id;
    await req("POST", "/api/v1/admin/users", { email: "cupom-kid@familia.test", name: "Kid Cupom", personId: pid, conductOnly: true, password: "frase-longa-cupom-12" });
    await db.query("UPDATE app_user SET must_change_password = false WHERE email = 'cupom-kid@familia.test'");
    const kid = await login("cupom-kid@familia.test", "frase-longa-cupom-12");

    // só imagem de verdade
    expect((await req("POST", `${P}/receipts`, { image: Buffer.from("nao sou imagem".repeat(20)).toString("base64") }, { cookie: kid })).json.error.code).toBe("NOT_IMAGE");
    const up = await req("POST", `${P}/receipts`, { image: jpeg, note: "lanche" }, { cookie: kid });
    expect(up.status).toBe(201);
    const mine = (await req("GET", `${P}/receipts`, undefined, { cookie: kid })).json;
    expect(mine).toHaveLength(1); expect(mine[0]).toMatchObject({ personName: "Criança Cupom", status: "PENDING", note: "lanche" });
    expect((await req("GET", `${P}/receipts/${up.json.id}/image`, undefined, { cookie: kid })).status).toBe(200);
    const adminUp = (await req("POST", `${P}/receipts`, { image: jpeg })).json;
    expect((await req("GET", `${P}/receipts/${adminUp.id}/image`, undefined, { cookie: kid })).status).toBe(404); // não vê cupom dos outros

    // leitor: sem chave não entra; chave só o root cria
    expect((await app.request("/api/v1/worker/receipts")).status).toBe(401);
    const tok = (await req("POST", "/api/v1/admin/worker-tokens", { days: 30 })).json;
    expect(tok.token).toMatch(/^mtsm_rcpt_/);
    const W = { authorization: `Bearer ${tok.token}` };
    const pend = await (await app.request("/api/v1/worker/receipts", { headers: W })).json();
    expect(pend.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(pend[0])).not.toContain("balanceCents");
    // a chave do leitor não abre nenhuma outra parte do sistema
    expect((await app.request(`${P}/accounts`, { headers: W })).status).toBe(401);
    const img = await app.request(`/api/v1/worker/receipts/${up.json.id}/image`, { headers: W });
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect((await app.request(`/api/v1/worker/receipts/${up.json.id}/read`, { method: "POST", headers: W })).status).toBe(204);
    expect((await req("GET", `${P}/receipts`, undefined, { cookie: kid })).json[0].status).toBe("READ");

    // revogar: para de funcionar
    await req("DELETE", `/api/v1/admin/worker-tokens/${tok.id}`);
    expect((await app.request("/api/v1/worker/receipts", { headers: W })).status).toBe(401);

    // limpeza: lido há mais de 7 dias sai
    await db.query("UPDATE receipt_inbox SET read_at = now() - interval '8 days' WHERE id = $1", [up.json.id]);
    const { purge } = await import("../src/receipts.js");
    expect(await purge(db)).toBeGreaterThanOrEqual(1);
    expect((await db.query("SELECT count(*)::int AS n FROM receipt_inbox WHERE id = $1", [up.json.id])).rows[0].n).toBe(0);
  });
});

describe("Ponte PJ → PF e impostos da PJ", () => {
  it("repasse quita as automáticas do mês, move o dinheiro e os impostos mostram a situação", async () => {
    const B = "/api/v1/byte4tech", d = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }), m = d.slice(0, 7);
    const pj = (await req("POST", `${B}/accounts`, { type: "CHECKING", name: "Conta PJ ponte", institution: "Banco PJ", openingBalanceCents: 1000000 })).json;
    const pf = (await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta PF ponte", institution: "Banco PF", openingBalanceCents: 0 })).json;
    await req("POST", `${B}/recurrences`, { kind: "PAYABLE", nature: "EXPENSE", description: "Pró-labore (repasse para a PF)", category: "PRO_LABORE", defaultAmountCents: 144269, dueDay: 28, startMonth: m });
    await req("POST", `${B}/recurrences`, { kind: "PAYABLE", nature: "EXPENSE", description: "DAS ponte", category: "IMPOSTOS", defaultAmountCents: 94398, dueDay: 28, startMonth: m });
    await req("POST", `${P}/recurrences`, { kind: "RECEIVABLE", nature: "INCOME", description: "Pró-labore Byte4Tech (líquido)", category: "RENDA", defaultAmountCents: 144269, dueDay: 28, startMonth: m });
    await req("POST", `${B}/recurrences/generate?month=${m}`); await req("POST", `${P}/recurrences/generate?month=${m}`);
    const countPj = async () => (await req("GET", `${B}/titles`)).json.filter((t: { category: string }) => t.category === "PRO_LABORE").length;
    const before = await countPj();

    const r = await req("POST", `${B}/bridge`, { kind: "PRO_LABORE", amountCents: 144269, fromAccountId: pj.id, toAccountId: pf.id, date: d });
    expect(r.status).toBe(201);
    expect(await countPj()).toBe(before); // quitou a automática, não criou outra
    expect((await req("GET", `${B}/titles/${r.json.pjTitleId}`)).json.status).toBe("SETTLED");
    expect((await req("GET", `${P}/titles/${r.json.pfTitleId}`)).json).toMatchObject({ status: "SETTLED", counterparty: "Pró-labore Byte4Tech (líquido)" });
    const bal = async (ent: string, id: string) => (await req("GET", `${ent}/accounts`)).json.find((a: { id: string }) => a.id === id).balanceCents;
    expect(await bal(B, pj.id)).toBe(1000000 - 144269);
    expect(await bal(P, pf.id)).toBe(144269);

    // lucros: sem automática, cria os dois lados
    const l = (await req("POST", `${B}/bridge`, { kind: "LUCROS", amountCents: 300000, fromAccountId: pj.id, toAccountId: pf.id, date: d })).json;
    expect((await req("GET", `${B}/titles/${l.pjTitleId}`)).json).toMatchObject({ category: "LUCROS", status: "SETTLED" });
    expect(await bal(P, pf.id)).toBe(144269 + 300000);

    // impostos do mês
    const tx = (await req("GET", `${B}/taxes?month=${m}`)).json;
    expect(tx.find((t: { name: string }) => t.name === "DAS ponte")).toMatchObject({ status: "em aberto" });
    expect(tx.find((t: { category: string }) => t.category === "PRO_LABORE")).toMatchObject({ status: "pago" });
    // não funciona no Pessoal; contas trocadas de lado são recusadas
    expect((await req("POST", `${P}/bridge`, { kind: "LUCROS", amountCents: 100, fromAccountId: pj.id, toAccountId: pf.id })).status).toBe(400);
    expect((await req("POST", `${B}/bridge`, { kind: "LUCROS", amountCents: 100, fromAccountId: pf.id, toAccountId: pj.id })).json.error.code).toBe("ACCOUNT_NOT_FOUND");
  });
});

describe("Cópia de segurança sob demanda", () => {
  it("baixa sem segredos, criptografa, recusa senha errada e restaura igual num banco vazio", async () => {
    const r = await req("GET", "/api/v1/admin/backup");
    expect(r.status).toBe(200);
    const data = r.json as { tables: Record<string, Record<string, unknown>[]> };
    for (const t of ["user_session", "push_key", "worker_token", "recovery_code", "receipt_inbox"]) expect(data.tables[t]).toBeUndefined();
    expect(Object.keys(data.tables.app_user![0]!)).not.toContain("password_hash");
    expect(Object.keys(data.tables.app_user![0]!)).not.toContain("totp_secret");
    expect(JSON.stringify(data)).not.toMatch(/scrypt\$/); // nenhum hash de senha em lugar nenhum

    const { encryptBackup, decryptBackup } = await import("../web/backup-crypto.js");
    const env = await encryptBackup(JSON.stringify(data), "frase-de-backup-forte-1");
    expect(env.data).not.toContain("Marcos");
    await expect(decryptBackup(env, "senha-errada-123456")).rejects.toThrow("Senha errada");

    const { restore } = await import("../scripts/restore-json.js");
    const target = "postgres://postgres@127.0.0.1:5432/nofinance_restore_test";
    const adm = createPool("postgres://postgres@127.0.0.1:5432/postgres");
    await adm.query("DROP DATABASE IF EXISTS nofinance_restore_test"); await adm.end();
    const counts = await restore(target, env, "frase-de-backup-forte-1");
    const back = createPool(target);
    for (const t of ["title", "settlement", "account", "transfer", "conduct_entry", "audit_log", "person", "app_user"]) {
      const n = (await back.query(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0].n;
      expect(n, t).toBe(data.tables[t]!.length);
      expect(counts[t]).toBe(data.tables[t]!.length);
    }
    expect((await back.query("SELECT bool_and(must_change_password) AS ok FROM app_user")).rows[0].ok).toBe(true);
    // depois de restaurar, gravar continua funcionando (sequências e gatilhos ok)
    await back.query("INSERT INTO person (entity_code, name) VALUES ('PERSONAL', 'Depois da restauração')");
    expect((await back.query("SELECT count(*)::int AS n FROM audit_log WHERE new_data->>'name' = 'Depois da restauração'")).rows[0].n).toBe(1);
    await back.end();
  });
});

describe("Credores (pessoas de fora da família)", () => {
  it("cadastra credor pessoa, liga ao empréstimo e mostra quanto falta e a próxima parcela", async () => {
    const c = await req("POST", `${P}/contacts`, { name: "Credor Amigo", kind: "PESSOA", phone: "61 90000-0000", email: "amigo@exemplo.com" });
    expect(c.status).toBe(201);
    expect((await req("POST", `${P}/contacts`, { name: "credor amigo" })).status).toBe(409);
    expect((await req("POST", `${P}/contacts`, { name: "X", email: "nao-e-email" })).status).toBe(400);
    const due = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    const acc = await req("POST", `${P}/accounts`, { type: "LOAN", name: "Empréstimo", institution: "Credor Amigo", monthlyRateBp: 292,
      loan: { installmentCents: 10000, remaining: 3, totalInstallments: 12, firstOpenDueDate: due } });
    expect(acc.status).toBe(201);
    const list = (await req("GET", `${P}/contacts`)).json as { id: string; name: string; kind: string; openCents: number; openCount: number; nextDue: string; daysToNext: number }[];
    const me = list.find(x => x.name === "Credor Amigo")!;
    expect(me).toMatchObject({ kind: "PESSOA", openCents: 30000, openCount: 3, nextDue: due });
    expect(me.daysToNext).toBeGreaterThanOrEqual(9);
    const a = ((await req("GET", `${P}/accounts`)).json as { id: string; nextDueDate: string; nextDueCents: number }[]).find(x => x.id === acc.json.id)!;
    expect(a).toMatchObject({ nextDueDate: due, nextDueCents: 10000 });
    expect((await req("PATCH", `${P}/contacts/${c.json.id}`, { email: "", notes: "emprestou em 2026" })).status).toBe(200);
    expect(((await req("GET", `${P}/contacts`)).json as { id: string; email: string | null }[]).find(x => x.id === c.json.id)!.email).toBeNull();
  });
});

describe("Painel: gastos por categoria, saldo e conversão em dívida", () => {
  it("converte contas que eram empréstimo em dívida ligada ao credor (sem virar gasto)", async () => {
    const mk = (who: string, v: number, notes: string) => req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: who, category: "OUTROS", amountCents: v, dueDate: "2026-12-30", notes });
    const a = (await mk("Credor Conv", 20000, "Emprestimo")).json, b = (await mk("credor conv", 30000, "Emprestimo")).json, c = (await mk("Outro Conv", 5000, "Carro")).json;
    const r = await req("POST", `${P}/titles/convert-debt`, { titleIds: [a.id, b.id, c.id] });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ converted: 3 });
    expect(r.json.creditors).toHaveLength(2); // mesmo credor (maiúsculas não importam) fica junto
    const t = (await req("GET", `${P}/titles/${a.id}`)).json;
    expect(t).toMatchObject({ nature: "DEBT", category: "DIVIDA" });
    const ct = ((await req("GET", `${P}/contacts`)).json as { name: string; kind: string; openCents: number }[]).find(x => x.name === "Credor Conv")!;
    expect(ct).toMatchObject({ kind: "PESSOA", openCents: 50000 });
    // de novo não converte (já é dívida)
    expect((await req("POST", `${P}/titles/convert-debt`, { titleIds: [a.id] })).status).toBe(422);
    // pagar a dívida não aparece em "para onde foi o dinheiro"
    await req("POST", `${P}/titles/${c.id}/settlements`, { amountCents: 5000, paidOn: "2026-12-05" });
    const sp = (await req("GET", `${P}/spending?month=2026-12`)).json as { items: { category: string }[] };
    expect(sp.items.find(i => i.category === "DIVIDA")).toBeUndefined();
  });

  it("gasto do mês soma pago + contas do mês em aberto, separa fixas e aponta onde cortar", async () => {
    await req("POST", `${P}/expenses/quick`, { amountCents: 40000, category: "DELIVERY", description: "Lanches", date: "2027-04-03" });
    await req("POST", `${P}/expenses/quick`, { amountCents: 10000, category: "DELIVERY", description: "Lanche", date: "2027-03-03" });
    await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Luz", category: "LUZ", amountCents: 25000, dueDate: "2027-04-20" });
    const sp = (await req("GET", `${P}/spending?month=2027-04`)).json as { totalCents: number; fixedCents: number; variableCents: number; cut: { category: string; aboveAvgCents: number }[]; items: { category: string; fixed: boolean }[] };
    expect(sp.totalCents).toBeGreaterThanOrEqual(65000);
    expect(sp.items.find(i => i.category === "LUZ")!.fixed).toBe(true);
    expect(sp.cut[0]!.category).toBe("DELIVERY");
    expect(sp.cut[0]!.aboveAvgCents).toBeGreaterThan(0);
    expect((await req("GET", `${P}/spending?month=abril`)).status).toBe(400);
  });

  it("saldo previsto soma o dinheiro em contas e a lista de vencimentos não corta itens", async () => {
    const d = (await req("GET", `${P}/dashboard`)).json as { cashCents: number; receivableOpenCents: number; payableOpenCents: number; projectedBalanceCents: number; nextDue: { dueDate: string }[] };
    expect(d.projectedBalanceCents).toBe(d.cashCents + d.receivableOpenCents - d.payableOpenCents);
    const sorted = [...d.nextDue].map(x => x.dueDate).sort();
    expect(d.nextDue.map(x => x.dueDate)).toEqual(sorted);
  });
});

describe("Cadastro a completar (banco, cartão e empréstimo sem valores ainda)", () => {
  it("cadastra pendente, não soma saldo, e completa depois (saldo de hoje e parcelas)", async () => {
    const before = (await req("GET", `${P}/dashboard`)).json as { cashCents: number; cashPending: number };
    const conta = await req("POST", `${P}/accounts`, { type: "CHECKING", name: "Conta", institution: "Banco Pendente", pending: true });
    const emp = await req("POST", `${P}/accounts`, { type: "LOAN", name: "Empréstimo", institution: "App Pendente", pending: true });
    expect(conta.status).toBe(201); expect(emp.status).toBe(201);
    expect((await req("POST", `${P}/accounts`, { type: "LOAN", name: "Sem nada", institution: "X" })).status).toBe(422); // sem parcelas e sem "a completar"
    const mid = (await req("GET", `${P}/dashboard`)).json as { cashCents: number; cashPending: number };
    expect(mid.cashPending).toBe(before.cashPending + 1);
    expect(mid.cashCents).toBe(before.cashCents);
    // informar o saldo de hoje completa o cadastro
    expect((await req("PATCH", `${P}/accounts/${conta.json.id}`, { openingBalanceCents: 123400, pending: false })).status).toBe(200);
    const a = ((await req("GET", `${P}/accounts`)).json as { id: string; pending: boolean; balanceCents: number }[]).find(x => x.id === conta.json.id)!;
    expect(a).toMatchObject({ pending: false, balanceCents: 123400 });
    // parcelas do empréstimo depois, com a taxa
    const r = await req("POST", `${P}/accounts/${emp.json.id}/installments`, { installmentCents: 10000, remaining: 3, totalInstallments: 12, firstOpenDueDate: "2027-01-10", monthlyRateBp: 292, rateSource: "Calculado" });
    expect(r.status).toBe(201); expect(r.json.created).toBe(3);
    const l = ((await req("GET", `${P}/accounts`)).json as { id: string; pending: boolean; openCount: number; monthlyRateBp: number }[]).find(x => x.id === emp.json.id)!;
    expect(l).toMatchObject({ pending: false, openCount: 3, monthlyRateBp: 292 });
  });
});

describe("Converter empréstimo já pago", () => {
  it("conta paga como 'Outros' vira dívida e sai dos gastos do mês", async () => {
    const t = (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "EXPENSE", counterparty: "Credor Pago", category: "OUTROS", amountCents: 345000, dueDate: "2027-06-30", notes: "Emprestimo" })).json;
    await req("POST", `${P}/titles/${t.id}/settlements`, { amountCents: 345000, paidOn: "2027-06-29" });
    const before = (await req("GET", `${P}/spending?month=2027-06`)).json as { items: { category: string; cents: number }[] };
    expect(before.items.find(i => i.category === "OUTROS")!.cents).toBeGreaterThanOrEqual(345000);
    expect((await req("POST", `${P}/titles/convert-debt`, { titleIds: [t.id] })).status).toBe(200);
    const after = (await req("GET", `${P}/spending?month=2027-06`)).json as { items: { category: string; cents: number }[] };
    expect((after.items.find(i => i.category === "OUTROS")?.cents ?? 0)).toBe((before.items.find(i => i.category === "OUTROS")!.cents) - 345000);
    const st = (await req("GET", `${P}/statement?from=2027-06&to=2027-06`)).json as { months: { amortizationCents: number }[] };
    expect(st.months[0]!.amortizationCents).toBeGreaterThanOrEqual(345000);
  });
});

describe("Chave do assistente (Claude)", () => {
  const asst = async (method: string, path: string, key: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, json: text && r.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };
  it("lê e lança com escopo fechado, fica no registro como Assistente e pode ser revogada", async () => {
    const k = await req("POST", "/api/v1/admin/assistant-keys", { days: 30 });
    expect(k.status).toBe(201);
    const key = k.json.token as string;
    const raw = await app.request("/api/v1/admin/assistant-keys", { method: "GET", headers: { cookie } });
    expect(raw.headers.get("cache-control")).toContain("no-store");
    const dump = (await req("GET", "/api/v1/admin/backup")).json as { tables: Record<string, unknown> };
    expect(dump.tables.assistant_key).toBeUndefined();
    expect(key.startsWith("mtsm_asst_")).toBe(true);
    // lê
    expect((await asst("GET", `${P}/accounts`, key)).status).toBe(200);
    expect((await asst("GET", "/api/v1/byte4tech/titles", key)).status).toBe(200);
    // lança
    const g = await asst("POST", `${P}/expenses/quick`, key, { amountCents: 1234, category: "ALIMENTACAO", description: "Lançado pelo assistente", date: "2027-05-02" });
    expect(g.status).toBe(201);
    const t = (await req("GET", `${P}/titles?status=all`)).json.find((x: { counterparty: string }) => x.counterparty === "Lançado pelo assistente");
    expect(t).toBeTruthy();
    const who = (await db.query("SELECT u.name FROM title t JOIN app_user u ON u.id = t.created_by WHERE t.id = $1", [t.id])).rows[0];
    expect(who.name).toBe("Assistente (Claude)");
    // não pode: apagar, administração, usuários, backup, repasse, criar outra chave
    expect((await asst("DELETE", `${P}/titles/${t.id}`, key)).status).toBe(403);
    expect((await asst("GET", "/api/v1/admin/users", key)).status).toBe(403);
    expect((await asst("GET", "/api/v1/admin/backup", key)).status).toBe(403);
    expect((await asst("POST", "/api/v1/admin/assistant-keys", key, {})).status).toBe(403);
    expect((await asst("POST", "/api/v1/byte4tech/bridge", key, {})).status).toBe(403);
    // usuário do assistente não entra por senha
    expect((await req("POST", "/api/v1/auth/login", { email: "assistente@mtsm.local", password: "qualquer-coisa-123" })).status).toBe(422);
    // chave errada e chave revogada
    expect((await asst("GET", `${P}/accounts`, "mtsm_asst_" + "x".repeat(40))).status).toBe(401);
    expect((await req("DELETE", `/api/v1/admin/assistant-keys/${k.json.id}`)).status).toBe(204);
    expect((await asst("GET", `${P}/accounts`, key)).status).toBe(401);
    expect(((await req("GET", "/api/v1/admin/assistant-keys")).json as { id: string; revokedAt: string | null }[]).find(x => x.id === k.json.id)!.revokedAt).toBeTruthy();
  });
});

describe("Bens", () => {
  it("bem quitado e bem em pagamento: a barra anda com os pagamentos das dívidas ligadas", async () => {
    const q = await req("POST", `${P}/assets`, { name: "Carro A", kind: "VEICULO", details: "modelo X" });
    expect(q.status).toBe(201);
    // dívidas do bem: 4.000 + 4.150 + 10.000 em aberto; bem de 25.000 → 6.850 já pago
    const mk = async (amountCents: number, dueDate: string | null) => (await req("POST", `${P}/titles`, { kind: "PAYABLE", nature: "DEBT", counterparty: "Credor do Carro", category: "DIVIDA", amountCents, dueDate })).json.id as string;
    const ids = [await mk(400000, "2027-06-02"), await mk(415000, "2027-07-02"), await mk(1000000, null)];
    const b = await req("POST", `${P}/assets`, { name: "Carro B", kind: "VEICULO", valueCents: 2500000, titleIds: ids });
    expect(b.status).toBe(201);
    type A = { id: string; name: string; status: string; paidCents: number | null; openCents: number; progressPct: number | null; nextDueDate: string | null; titles: unknown[] };
    const get = async (n: string) => ((await req("GET", `${P}/assets`)).json as A[]).find(a => a.name === n)!;
    expect(await get("Carro A")).toMatchObject({ status: "QUITADO", progressPct: 100 });
    expect(await get("Carro B")).toMatchObject({ status: "EM_PAGAMENTO", paidCents: 685000, openCents: 1815000, progressPct: 27.4, nextDueDate: "2027-06-02" });
    await req("POST", `${P}/titles/${ids[0]}/settlements`, { amountCents: 400000, paidOn: "2027-06-02" });
    expect(await get("Carro B")).toMatchObject({ paidCents: 1085000, progressPct: 43.4, nextDueDate: "2027-07-02" });
    // separado, não escondido: fora do total de dívidas e da fila de quitação; aparece como conquista; segue nas contas a pagar
    const ds = (await req("GET", `${P}/debts/summary`)).json as { total: { owedCents: number }; conquests: { name: string; openCents: number }[]; conquestsOpenCents: number };
    expect(ds.conquests.find(c => c.name === "Carro B")!.openCents).toBe(1415000);
    expect(ds.conquestsOpenCents).toBeGreaterThanOrEqual(1415000);
    const po = (await req("GET", `${P}/payoff-order`)).json as { items: { titleId: string }[] };
    expect(po.items.some(i => ids.includes(i.titleId))).toBe(false);
    const open = (await req("GET", `${P}/titles?kind=PAYABLE&status=open`)).json as { id: string; assetId: string | null }[];
    expect(open.find(t => t.id === ids[1])!.assetId).toBe(b.json.id);
    // desligar uma dívida e manter as outras
    await req("PATCH", `${P}/assets/${b.json.id}`, { titleIds: ids.slice(0, 2) });
    expect((await get("Carro B")).titles).toHaveLength(2);
    // dívida de outra entidade não entra
    expect((await req("PATCH", `/api/v1/byte4tech/assets/${b.json.id}`, { name: "x" })).status).toBe(404);
    expect((await req("POST", `${P}/assets`, { name: "Y", titleIds: ["00000000-0000-4000-8000-000000000000"] })).status).toBe(422);
    // excluir: some da lista e as dívidas soltam
    expect((await req("DELETE", `${P}/assets/${q.json.id}`)).status).toBe(204);
    expect(await get("Carro A")).toBeUndefined();
  });

  it("chave do assistente cria e edita bens, mas não exclui", async () => {
    const k = await req("POST", "/api/v1/admin/assistant-keys", { days: 1 });
    const call = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { "content-type": "application/json", authorization: `Bearer ${k.json.token}` }, body: body ? JSON.stringify(body) : undefined });
    const r = await call("POST", `${P}/assets`, { name: "Bem do assistente" });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { id: string }).id;
    expect((await call("PATCH", `${P}/assets/${id}`, { details: "editado" })).status).toBe(200);
    expect((await call("GET", `${P}/assets`)).status).toBe(200);
    expect((await call("DELETE", `${P}/assets/${id}`)).status).toBe(403);
    // pessoas da casa: cadastra e corrige; usuários, não
    const pr = await call("POST", `${P}/people`, { name: "Pessoa do assistente", relation: "teste" });
    expect(pr.status).toBe(201);
    const pid = ((await pr.json()) as { id: string }).id;
    expect((await call("PATCH", `${P}/people/${pid}`, { relation: "corrigida" })).status).toBe(200);
    expect((await call("POST", "/api/v1/admin/users", { email: "x@familia.test", name: "X", password: "senha-forte-1234" })).status).toBe(403);
    await req("DELETE", `/api/v1/admin/assistant-keys/${k.json.id}`);
  });
});
