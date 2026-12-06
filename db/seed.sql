-- Seed: карточки «Сюрприз-конверта», 2 челленджа, базовые продукты

BEGIN;

INSERT INTO surprise_cards (title, prompt, island) VALUES
  ('Пять минут тишины',      'Выключи звук на пять минут и просто посмотри в окно. Что заметил(а)?', 'calm'),
  ('Цветок за гроши',        'Найди сегодня что-то красивое, что не стоит ничего: облако, тень, лист. Сделай снимок.', 'beauty'),
  ('Маленький смелый шаг',   'Сделай одно дело, которое откладывал(а). Хватит даже десяти минут.', 'bold_steps'),
  ('Поток из музыки',        'Включи любимый трек и проведи одну задачу в его ритме.', 'flow'),
  ('Письмо будущему себе',   'Напиши два предложения себе через месяц. Ничего про деньги не нужно.', 'calm'),
  ('Прогулка без цели',      'Выйди на двадцать минут в сторону, куда обычно не ходишь.', 'flow'),
  ('Домашняя галерея',       'Выбери на полке предмет и поставь его на видное место на неделю.', 'beauty'),
  ('Спроси совета',          'Напиши человеку, чьё мнение ценишь, и задай один честный вопрос.', 'bold_steps'),
  ('Чай как ритуал',         'Заварь чай или кофе медленно, без телефона. Это твоя пауза.', 'calm'),
  ('Обмен историями',        'Расскажи близкому одну вещь, которой гордишься за эту неделю.', 'bold_steps');

INSERT INTO challenges (title, description, duration_days, starts_at, ends_at, is_premium) VALUES
  ('14 дней мягких штрихов',
   'Каждый день по одному маленькому штриху на любой из островов. Без суммы, без давления: достаточно отметить, что ты рядом со своей картой.',
   14, now(), now() + interval '14 days', FALSE),
  ('21 день смелых шагов',
   'Три недели небольших смелых ходов: отказ от импульса, творческая пауза или шаг к цели. Для тех, кто хочет держать ритм.',
   21, now(), now() + interval '21 days', TRUE);

INSERT INTO products (code, title, product_type, billing_period, price_amount, currency, entitlements_granted) VALUES
  ('pro_monthly', 'Pro — месяц', 'subscription', 'month', 4.99, 'USD',
   '["pro_access", "unlimited_strokes", "custom_palettes", "season_archive", "all_challenges", "unlimited_circles"]'::jsonb),
  ('pro_yearly', 'Pro — год', 'subscription', 'year', 39.99, 'USD',
   '["pro_access", "unlimited_strokes", "custom_palettes", "season_archive", "all_challenges", "unlimited_circles"]'::jsonb),
  ('pack_botanical_brushes', 'Набор «Ботанические кисти»', 'one_time_pack', 'lifetime', 2.99, 'USD',
   '["pack_botanical_brushes"]'::jsonb);

COMMIT;
