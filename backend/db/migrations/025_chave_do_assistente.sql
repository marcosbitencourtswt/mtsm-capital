-- Chave do assistente: o Claude lança no app em nome do usuário "Assistente (Claude)", com permissões limitadas
-- (lê e cadastra; não apaga, não mexe em usuários nem na administração). Guardada só como hash; aparece uma vez.
CREATE TABLE assistant_key (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   TEXT NOT NULL UNIQUE,
  label        TEXT NOT NULL,
  user_id      UUID NOT NULL REFERENCES app_user(id),   -- o usuário "Assistente": autor dos lançamentos no registro
  created_by   UUID REFERENCES app_user(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);
