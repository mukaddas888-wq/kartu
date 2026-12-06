-- Миграция 002: пароль пользователя (scrypt-хеш "salt:hash").
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
