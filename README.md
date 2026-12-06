# Творческий анти-бюджет — KARTU / MONÉRA

Визуальный холст личных финансов (4 острова) + бережная социальная лента. Реализация ТЗ v1.0.

## Запуск
```bash
scripts/dev-db.sh start          # локальный PostgreSQL 16 на :5433 (или укажите свой DATABASE_URL)
npm run db:migrate               # миграции + seed (сюрприз-карточки, 2 челленджа, продукты)
node scripts/seed-demo.js        # необязательно: демо-пользователи
npm start                        # http://localhost:3000
npm test                         # 17 интеграционных тестов на отдельной БД kartu_test
```

## Структура
| Путь | Что внутри |
|---|---|
| `db/migrations`, `db/seed.sql` | схема (все таблицы ТЗ + `surprise_cards`, `sessions`, `waitlist`), триггер автосоздания 4 островов |
| `src/domain/dto.js` | **единый маппер ответов**; `toPublicMoveDTO` физически не содержит `amount/target_amount/current_amount` |
| `src/domain/moves.js` | 5 типов ходов, идемпотентность, пересчёт `visual_progress`, «Красивый лимит» |
| `src/domain/social.js` | лента (3 вкладки, курсор), искры, круги, игры |
| `src/domain/billing.js` | guard прав, проверка подписи вебхука, атомарная транзакция платёж → подписка → права |
| `src/app.js`, `src/server.js` | HTTP-маршруты, безопасность (CSP, CSRF-заголовок, rate-limit) |
| `public/` | PWA: холст (SVG), лента, игры, круги, профиль; офлайн-очередь в IndexedDB |

## Решения там, где ТЗ молчит
- **Красивый лимит** считается как сумма штрихов на «Острове Красоты» за текущую неделю (пн–вс, UTC); наружу — только процент.
- **Сюрприз-карточка** дня: `sha256(user_id + дата UTC) mod число карточек`.
- **Дни в играх** = число разных календарных дней (UTC) с ходами за период игры.
- **Лимиты Free** (только при `BILLING_ENABLED=true`): 50 штрихов/неделя, 2 круга, палитры `ink_gold`/`nordic_mist`, архив сезонов, Pro-игры — за правами `unlimited_strokes`, `unlimited_circles`, `custom_palettes`, `season_archive`, `all_challenges`.
- **Вебхуки**: подпись `X-Signature: t=<unix>,v1=hex(HMAC_SHA256(secret, "t.body"))`, тело — нормализованное событие
  (`payment.succeeded|failed|refunded|partially_refunded`, `subscription.canceled`; поля `provider_payment_id`, `user_id`, `product_code`, `gross_amount`, …). Адаптер Stripe/IAP должен привести своё событие к этому виду.
- Возврат за старый период подписки не отзывает права, оплаченные более поздним платежом.
