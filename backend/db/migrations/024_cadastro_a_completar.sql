-- Cadastro "a completar": banco, cartão ou empréstimo cadastrado antes de se saber o saldo, o limite ou as parcelas.
-- Enquanto pendente, o saldo não entra como verdadeiro no Painel e a tela pede para completar.
ALTER TABLE account ADD COLUMN pending BOOLEAN NOT NULL DEFAULT false;
