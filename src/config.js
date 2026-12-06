const bool = (v, d) => (v === undefined ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase()));
export const config = {
  port: Number(process.env.PORT || 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres@127.0.0.1:5433/kartu',
  // Feature flag бесплатного старта: false → платёжные формы отключены, Pro-функции открыты с бейджем.
  billingEnabled: bool(process.env.BILLING_ENABLED, false),
  webhookSecret: process.env.WEBHOOK_SECRET || 'dev-webhook-secret',
  uploadDir: process.env.UPLOAD_DIR || new URL('../uploads/', import.meta.url).pathname,
  authRateLimit: Number(process.env.RATE_LIMIT_AUTH || 20),
  secureCookies: bool(process.env.SECURE_COOKIES, false),
  // Лимиты бесплатного тарифа (действуют только при BILLING_ENABLED=true)
  freeStrokesPerWeek: Number(process.env.FREE_STROKES_PER_WEEK || 50),
  freeCircles: Number(process.env.FREE_CIRCLES || 2),
  freePalettes: ['terracotta', 'botanical'],
};
