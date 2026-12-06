-- KARTU / MONÉRA — «Творческий анти-бюджет»
-- Миграция 001: полная схема (13 таблиц из ТЗ + surprise_cards + sessions)

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- ENUM-типы ----------
CREATE TYPE privacy_level AS ENUM ('private', 'circle', 'public');
CREATE TYPE island_code AS ENUM ('calm', 'beauty', 'bold_steps', 'flow');
CREATE TYPE move_type AS ENUM ('stroke', 'saved_impulse', 'creative_pause', 'surprise_card', 'closed_loop');
CREATE TYPE circle_role AS ENUM ('owner', 'member');
CREATE TYPE spark_type AS ENUM ('bold_move', 'inspiring', 'calm_pause', 'warm_support');
CREATE TYPE product_type AS ENUM ('subscription', 'one_time_pack', 'season_pass');
CREATE TYPE billing_period AS ENUM ('month', 'year', 'lifetime');
CREATE TYPE subscription_provider AS ENUM ('stripe', 'apple_iap', 'google_play', 'manual_promo');
CREATE TYPE subscription_status AS ENUM ('trialing', 'active', 'past_due', 'canceled', 'expired');
CREATE TYPE payment_status AS ENUM ('pending', 'succeeded', 'failed', 'refunded', 'partially_refunded');
CREATE TYPE entitlement_source AS ENUM ('subscription', 'one_time_purchase', 'promo_grant');

-- ---------- 3.1 users ----------
CREATE TABLE users (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  handle                     VARCHAR(32) NOT NULL UNIQUE,
  display_name               VARCHAR(64) NOT NULL,
  avatar_url                 TEXT,
  bio                        VARCHAR(240),
  privacy_default            privacy_level NOT NULL DEFAULT 'circle',
  show_exact_amounts_to_self BOOLEAN NOT NULL DEFAULT TRUE,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Сессии (простая cookie-аутентификация MVP: handle без пароля заменяется на magic-link/Supabase в проде)
CREATE TABLE sessions (
  token      CHAR(64) PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

-- ---------- 3.2 seasons ----------
CREATE TABLE seasons (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title                 VARCHAR(100) NOT NULL,
  theme_palette         VARCHAR(32) NOT NULL DEFAULT 'terracotta'
                        CHECK (theme_palette IN ('terracotta', 'botanical', 'ink_gold', 'nordic_mist')),
  start_date            DATE NOT NULL,
  end_date              DATE NOT NULL,
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  weekly_personal_limit NUMERIC(12,2),
  currency              CHAR(3) NOT NULL DEFAULT 'USD',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);
CREATE INDEX seasons_user_idx ON seasons(user_id);

-- ---------- 3.3 islands ----------
CREATE TABLE islands (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id       UUID NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  code            island_code NOT NULL,
  title           VARCHAR(64) NOT NULL,
  target_amount   NUMERIC(12,2),
  current_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,   -- строго приватное поле
  visual_progress SMALLINT NOT NULL DEFAULT 0 CHECK (visual_progress BETWEEN 0 AND 100),
  strokes_count   INT NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX islands_season_code_uq ON islands(season_id, code);
CREATE INDEX islands_season_idx ON islands(season_id);

-- Автосоздание 4 островов при создании сезона
CREATE OR REPLACE FUNCTION create_default_islands() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO islands (season_id, code, title) VALUES
    (NEW.id, 'calm',       'Остров Спокойствия'),
    (NEW.id, 'beauty',     'Остров Красоты'),
    (NEW.id, 'bold_steps', 'Остров Смелых Шагов'),
    (NEW.id, 'flow',       'Остров Потока');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER seasons_create_islands
AFTER INSERT ON seasons
FOR EACH ROW EXECUTE FUNCTION create_default_islands();

-- ---------- 3.4 moves ----------
CREATE TABLE moves (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key UUID NOT NULL UNIQUE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  season_id       UUID NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
  island_id       UUID REFERENCES islands(id) ON DELETE SET NULL,
  move_type       move_type NOT NULL,
  amount          NUMERIC(12,2) CHECK (amount > 0),   -- строго приватная сумма
  reflection_note VARCHAR(500),
  visual_payload  JSONB NOT NULL DEFAULT '{}'::jsonb,
  media_url       TEXT,
  visibility      privacy_level NOT NULL DEFAULT 'circle',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX moves_user_idx ON moves(user_id);
CREATE INDEX moves_season_idx ON moves(season_id);
CREATE INDEX moves_visibility_idx ON moves(visibility);
CREATE INDEX moves_created_idx ON moves(created_at DESC);

-- ---------- 3.5 circles ----------
CREATE TABLE circles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        VARCHAR(80) NOT NULL,
  invite_code VARCHAR(16) NOT NULL UNIQUE,
  max_members SMALLINT NOT NULL DEFAULT 10,
  rules_text  VARCHAR(500),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE circle_members (
  circle_id UUID NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role      circle_role NOT NULL DEFAULT 'member',
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (circle_id, user_id)
);
CREATE INDEX circle_members_user_idx ON circle_members(user_id);

-- ---------- 3.6 sparks ----------
CREATE TABLE sparks (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  move_id    UUID NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
  sender_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  spark_type spark_type NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sparks_move_idx ON sparks(move_id);
CREATE UNIQUE INDEX sparks_move_sender_uq ON sparks(move_id, sender_id);

-- ---------- 3.7 challenges ----------
CREATE TABLE challenges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title         VARCHAR(120) NOT NULL,
  description   TEXT NOT NULL,
  duration_days SMALLINT NOT NULL,
  starts_at     TIMESTAMPTZ NOT NULL,
  ends_at       TIMESTAMPTZ NOT NULL,
  is_premium    BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE challenge_participants (
  challenge_id   UUID NOT NULL REFERENCES challenges(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  completed_days INT NOT NULL DEFAULT 0,
  joined_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (challenge_id, user_id)
);

-- ---------- 3.8 products ----------
CREATE TABLE products (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                 VARCHAR(64) NOT NULL UNIQUE,
  title                VARCHAR(120) NOT NULL,
  product_type         product_type NOT NULL,
  billing_period       billing_period,
  price_amount         NUMERIC(12,2) NOT NULL,
  currency             CHAR(3) NOT NULL DEFAULT 'USD',
  provider_price_id    VARCHAR(128),
  entitlements_granted JSONB NOT NULL,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- 3.9 subscriptions ----------
CREATE TABLE subscriptions (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id               UUID NOT NULL REFERENCES products(id),
  provider                 subscription_provider NOT NULL,
  provider_subscription_id VARCHAR(128) UNIQUE,
  status                   subscription_status NOT NULL,
  current_period_start     TIMESTAMPTZ NOT NULL,
  current_period_end       TIMESTAMPTZ NOT NULL,
  cancel_at_period_end     BOOLEAN NOT NULL DEFAULT FALSE,
  canceled_at              TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_user_idx ON subscriptions(user_id);

-- ---------- 3.10 payment_transactions ----------
CREATE TABLE payment_transactions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID REFERENCES users(id) ON DELETE SET NULL,
  subscription_id     UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
  product_id          UUID NOT NULL REFERENCES products(id),
  provider            VARCHAR(32) NOT NULL,
  provider_payment_id VARCHAR(128) NOT NULL UNIQUE,
  gross_amount        NUMERIC(12,2) NOT NULL,
  provider_fee        NUMERIC(12,2) NOT NULL DEFAULT 0,
  net_amount          NUMERIC(12,2) NOT NULL,
  currency            CHAR(3) NOT NULL,
  status              payment_status NOT NULL,
  raw_webhook_payload JSONB,
  paid_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payment_transactions_user_idx ON payment_transactions(user_id);

-- ---------- 3.11 user_entitlements ----------
CREATE TABLE user_entitlements (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entitlement_key VARCHAR(64) NOT NULL,
  source_type     entitlement_source NOT NULL,
  source_id       UUID,
  valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until     TIMESTAMPTZ,                       -- NULL = бессрочно
  is_revoked      BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX user_entitlements_user_idx ON user_entitlements(user_id);
-- NULL source_id считается различным в обычном UNIQUE, поэтому используем COALESCE
CREATE UNIQUE INDEX user_entitlements_uq
  ON user_entitlements(user_id, entitlement_key, COALESCE(source_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- ---------- Дополнение к ТЗ: карточки «Сюрприз-конверта» ----------
CREATE TABLE surprise_cards (
  id        SERIAL PRIMARY KEY,
  title     VARCHAR(120) NOT NULL,
  prompt    VARCHAR(400) NOT NULL,
  island    island_code
);

-- ---------- Лист ожидания Pro (BILLING_ENABLED=false) ----------
CREATE TABLE waitlist (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  product_code VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
