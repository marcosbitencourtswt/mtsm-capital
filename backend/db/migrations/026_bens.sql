-- Bens (patrimônio): carro, imóvel, equipamento... Cada bem pode estar quitado ou "em pagamento".
-- Em pagamento: as dívidas que pagam o bem ficam ligadas a ele (title.asset_id). O quanto já foi pago
-- sai sozinho: valor do bem menos o que ainda falta nas dívidas ligadas. Sem dívida ligada, vale o "já pago" informado.
CREATE TABLE asset (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_code TEXT NOT NULL REFERENCES entity(code),
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  kind        TEXT NOT NULL DEFAULT 'OUTRO' CHECK (kind IN ('VEICULO', 'IMOVEL', 'EQUIPAMENTO', 'OUTRO')),
  details     TEXT CHECK (details IS NULL OR length(details) <= 200),
  value_cents BIGINT CHECK (value_cents IS NULL OR value_cents >= 0),   -- quanto custou / vale (opcional)
  paid_cents  BIGINT CHECK (paid_cents IS NULL OR paid_cents >= 0),     -- "já paguei" quando não há dívida ligada
  acquired_on DATE,
  person_id   UUID REFERENCES person(id),
  notes       TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);
CREATE INDEX asset_entity_idx ON asset (entity_code) WHERE deleted_at IS NULL;
CREATE TRIGGER asset_audit BEFORE INSERT OR UPDATE OR DELETE ON asset FOR EACH ROW EXECUTE FUNCTION audit_trigger();

ALTER TABLE title ADD COLUMN asset_id UUID REFERENCES asset(id);
CREATE INDEX title_asset_idx ON title (asset_id) WHERE asset_id IS NOT NULL;
