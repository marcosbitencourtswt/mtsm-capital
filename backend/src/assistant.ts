/**
 * Chave do assistente (Claude): permite lançar no app sem login, com escopo fechado.
 * - Cada requisição com "Authorization: Bearer mtsm_asst_…" vira o usuário "Assistente (Claude)".
 * - O que ela pode fazer é uma lista fechada no servidor (ASSISTANT_ALLOWED em app.ts): ler e cadastrar;
 *   nada de apagar, usuários, administração ou repasse PJ→PF (esse é só do root).
 * - Só o root cria e revoga. O banco guarda só o hash; a chave aparece uma única vez.
 */
import { randomBytes, createHash } from "node:crypto";
import type { Db } from "./db.js";
import { AppError } from "./service.js";
import { hashPassword, userById, type SessionUser } from "./auth.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const ASSISTANT_EMAIL = "assistente@mtsm.local";

/** O usuário que assina os lançamentos do assistente (criado na primeira chave; sem senha utilizável). */
async function assistantUserId(db: Db): Promise<string> {
  const found = (await db.query("SELECT id FROM app_user WHERE email = $1", [ASSISTANT_EMAIL])).rows[0]?.id as string | undefined;
  if (found) { await db.query("UPDATE app_user SET active = true WHERE id = $1 AND NOT active", [found]); return found; }
  const unusable = await hashPassword(randomBytes(32).toString("base64url")); // ninguém conhece: não dá para entrar por senha
  return (await db.query(`INSERT INTO app_user (email, name, role, password_hash, must_change_password)
    VALUES ($1, 'Assistente (Claude)', 'ADMIN', $2, false) RETURNING id`, [ASSISTANT_EMAIL, unusable])).rows[0].id as string;
}

export async function createKey(db: Db, u: SessionUser, label: string, days: number) {
  if (!u.isRoot) throw new AppError(403, "ROOT_ONLY", "Só o root cria a chave do assistente.");
  const userId = await assistantUserId(db);
  const token = `mtsm_asst_${randomBytes(32).toString("base64url")}`;
  const r = await db.query(`INSERT INTO assistant_key (token_hash, label, user_id, created_by, expires_at)
    VALUES ($1, $2, $3, $4, now() + make_interval(days => $5)) RETURNING id, label, expires_at AS "expiresAt"`,
    [sha256(token), label.trim() || "Assistente (Claude)", userId, u.id, days]);
  return { ...r.rows[0], token }; // aparece UMA vez
}
export async function listKeys(db: Db) {
  return (await db.query(`SELECT id, label, created_at AS "createdAt", expires_at AS "expiresAt", revoked_at AS "revokedAt", last_used_at AS "lastUsedAt"
    FROM assistant_key ORDER BY created_at DESC LIMIT 20`)).rows;
}
export async function revokeKey(db: Db, u: SessionUser, id: string) {
  if (!u.isRoot) throw new AppError(403, "ROOT_ONLY", "Só o root revoga a chave do assistente.");
  await db.query("UPDATE assistant_key SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]);
}
/** Usuário da chave no cabeçalho, ou null se ausente/vencida/revogada. */
export async function keyUser(db: Db, header: string | undefined): Promise<SessionUser | null> {
  const t = header?.match(/^Bearer\s+(mtsm_asst_[A-Za-z0-9_-]{20,})$/)?.[1];
  if (!t) return null;
  const r = await db.query(`UPDATE assistant_key SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
    RETURNING user_id`, [sha256(t)]);
  if (!r.rowCount) return null;
  return userById(db, r.rows[0].user_id as string);
}
