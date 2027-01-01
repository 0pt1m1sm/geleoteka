# Двусторонняя интеграция с Bazon — архитектурный аудит и план

Создан: 2026-12-21
Ветка: `0pt1m1sm/bazon-integration-architecture-audit` (= `origin/main` @ `5f98da3`, рабочее дерево чистое)
Обновлён: 2026-12-21 — ответы владельца на вопросы §19.1: **объём сужен до одностороннего чтения
Bazon → приложение** (§1, «Решения владельца от 2026-12-21»)
Статус: **РЕАЛИЗОВАНО (этап чтения), 2026-12-21** — что сделано и чем реализация отличается от
плана, см. раздел «Реализация» сразу под этим заголовком. Разделы 1–20 ниже — исходный план, оставлен
как обоснование решений.
Категория: архитектура / интеграции

> **Как читать.** У существенных утверждений стоит источник (файл, строка, PR, раздел спецификации)
> и уверенность: **[В]** — высокая (проверено по коду или по спецификации), **[С]** — средняя
> (вывод из косвенных данных или недоописанного поведения), **[Н]** — низкая (предположение,
> требует проверки). Развилки, которые принадлежат владельцу продукта, сформулированы как
> «варианты + рекомендация + цена» и помечены **РЕШЕНИЕ ВЛАДЕЛЬЦА** — закрытыми они здесь не
> объявляются.

---

## Реализация (2026-12-21)

Владелец подтвердил реализацию сразу, без поэтапного графика. Сделано всё чтение Bazon → сайт и
бронь заказов сайта; запись в Bazon не делалась.

**Что работает**

| Часть | Где | Что делает |
|---|---|---|
| Хранилище секретов | `lib/integrations/vault.ts` | AES-256-GCM, AAD = `tenantId:connectionId:поле`. Ключ — `INTEGRATION_SECRETS_KEY` или HKDF от `JWT_SECRET`, поэтому новых env не нужно. Смена `JWT_SECRET` = заново ввести логин и пароль Bazon |
| Клиент Bazon | `lib/integrations/bazon/client.ts`, `session.ts` | Только GET + вход/обновление/выход. Токен доступа обновляется за 3 мин до истечения; при 403 на обновлении — повторный вход не чаще раза в 10 мин; запросы не чаще чем раз в 350 мс; редиректы запрещены; в проде только `https://*.baz-on.ru` |
| Разбор каталога | `lib/integrations/bazon/catalog.ts` | Новое/б/у по справочнику `used` из `getCategoryChars`; остаток = Σ max(0, amount − reserved) по выбранным складам; фото только с `baz-on.ru`; внутренние примечания, себестоимость и полки не публикуются |
| Синхронизация | `lib/integrations/bazon/sync.ts` | Полный проход каталога раз в 5 мин (keyset по id, 500 на страницу), отпечаток sha1 на товар — неизменные пропускаются пачкой. Остаток приводится к Bazon движением `ADJUSTMENT` с `sourceType = "BazonSync"`. Пропавший после полного прохода товар снимается с витрины; массовое исчезновение (≥5 и >20%) — только запись в «Требуют внимания» |
| Расход деталей с остатком в Bazon | `lib/fulfillment/external-stock.ts`, `consume-parts.ts`, `dispatch-order.ts` | Заказ сайта и строка сметы бронируют (`RESERVATION`). Заказ отправлен / наряд закрыт — бронь становится «ждёт списания» (`ExternalWriteOff`) и держит деталь, пока остаток в Bazon не уменьшится; список «Нужно списать в Bazon» — на «Складе» и на странице Bazon. Порядок «сначала Bazon» и «сначала наряд» безразличен |
| Отказ от Bazon | `lib/integrations/bazon/mode.ts` | Чей остаток, решает режим: «Рабочий» и «Пауза» — Bazon, «Выключено» и «Тестовый» — склад сайта. При переходе к сайту «ждёт списания» проводится обычным расходом в одной транзакции со сменой режима, идущий проход останавливается на первой же записи (`STOPPED`). Связи сохраняются: возврат не заводит дублей |
| Фоновый процесс | `lib/integrations/bazon/runtime.ts`, `instrumentation.ts` | Свой цикл в процессе сервера; аренда на строке подключения (15 мин, продлевается), backoff 1→60 мин, при ошибке входа не чаще раза в 30 мин. Аварийный выключатель — env `INTEGRATIONS_DISABLED=1` |
| Админка | `/admin/settings/bazon` | Подключение, проверка, склады, режим (Выключено / Тестовый / Рабочий / Пауза), отчёт прохода с примерами изменений, «Требуют внимания», отключение |
| Защита полей | `parts.ts`, `warehouse.ts`, `receive.ts`, `PartEditForm` | Цена, остаток и показ на витрине у товаров из Bazon на сайте не меняются (поля заблокированы в форме, сервер отклоняет). Название и описание можно править — проход их не затирает |

**Поля товара и конфигурация карточки (2026-12-21/22).** Синхронизация разбирает все поля товара
из спецификации: верхний уровень, `chars`, `chars_part`, `chars_wheel` (реестр —
`lib/integrations/bazon/fields.ts`, тест сверяет его со спецификацией). Ключи справочников
расшифровываются словарём `getCategoryChars`, подписи берутся оттуда же. У товара хранится
**всё** (`Part.attributes`, `Part.videoUrl`). Что видит покупатель, решает **одна** конфигурация
витрины — `ProductCardConfig` (одна строка на арендатора), админка «Настройки → Карточка товара»:
выбор и порядок полей, живой предпросмотр на реальном товаре, сброс к умолчанию. Фильтр
применяется при выводе (`lib/parts/card-fields.ts`), поэтому изменение действует сразу на все
товары, без пересинхронизации. По умолчанию показываются: оценка состояния, производитель,
кросс-номера, расположение, сторона, цвет, видео. Донор б/у выводится одной строкой
«Происхождение».

**Что остаётся при отказе от Bazon (2026-12-23).** Товары, цены, остатки, характеристики и
история — в нашей базе. **Фото — нет:** ссылки ведут на серверы Bazon (`*.baz-on.ru`), и после
закрытия аккаунта Bazon они пропадут. До закрытия аккаунта фото нужно перенести к себе; перенос
не сделан.

**Совместимость по донору (2026-12-22).** API Bazon не отдаёт применимость товара на чтение
(`auto_detect_applicability` есть только при заведении), у б/у детали есть лишь донор свободным
текстом: `carsrc_mark/model/body/year`. Фильтр каталога по машине работает по справочнику
кузовов (`PartTrim` → комплектация → поколение), поэтому донор переводится в поколение
(`lib/parts/donor-fitment.ts`): автоматически по коду кузова (точный, по цифрам, семейство
W463→W463A), году и марке; при нескольких подходящих поколениях — не угадываем. Владелец
задаёт правило на группу «марка|модель|кузов» (`DonorVehicleRule`): поколение, модель с
поколением по году донора или «не связывать» — админка «Настройки → Доноры и кузова» с итогом по
годам. Деталь привязывается к комплектации «все варианты» поколения строкой `PartTrim` с
`source = DONOR`; пересчёт (`lib/parts/donor-fitment-sync.ts`) идёт после каждого рабочего
прохода и сразу после сохранения правил, пишет только разницу и не трогает ручные строки
(`MANUAL`). Ручная правка совместимости в карточке и CSV-импорт заменяют только ручные строки
(`lib/parts/part-trims.ts`).

**Отличия от плана**

- Вместо потоков изменений — полный проход с отпечатками: в API нет ни вебхуков, ни надёжной
  метки изменения остатков, а полный проход заодно ловит удаления.
- Вместо нового вида движения `EXTERNAL_SYNC` — `ADJUSTMENT` с `sourceType = "BazonSync"`:
  без миграции перечисления в ядре склада.
- Четыре таблицы (`IntegrationConnection`, `ExternalLink`, `IntegrationIssue`, `IntegrationRun`)
  вместо пяти: очередь заданий не нужна, раз в Bazon ничего не пишется.
- Право — существующее `settings.manage`, отдельное не заводилось.
- Рабочий режим доступен только после успешного прохода в тестовом.

**Проверено**: 1015 тестов (из них 11 — синхронизация на живом Postgres против фейкового Bazon),
мутанты на владение названием, массовое исчезновение, тестовый режим и дрейф остатка; ручной
прогон в браузере на копии БД: подключение → склады → тестовый режим → рабочий → витрина →
заказ → бронь → проход с бронью → «Отправлен» → продажа в Bazon → остаток сошёлся.

**Не проверено** (нет доступа к настоящему Bazon): реальные значения `used`, хост фотографий,
объём каталога и лимиты. Это и покажет тестовый режим.

**Запуск на проде** (владелец): завести в Bazon отдельного пользователя только на чтение → ввести
его в `/admin/settings/bazon` (не в чат) → «Проверить подключение» → выбрать склады → «Тестовый
режим» → посмотреть отчёт и «Требуют внимания» → «Рабочий режим».

**Следующий этап (решение владельца 2026-12-21: «в будущем логичнее сделки с сайта заносить в
Bazon»)**: создание продажи в Bazon по заказу сайта вместо ручного оформления менеджером. Требует
перевода Bazon с ручного учёта остатков на учёт по документам, права на запись у API-пользователя
и защиты от повторов при таймауте (§9, §13 плана). Бронь заказов тогда снимается созданием продажи.

---

## Содержание

1. [Executive Summary](#1-executive-summary)
2. [Current Application Architecture](#2-current-application-architecture)
3. [Repository and Open PR Analysis](#3-repository-and-open-pr-analysis)
4. [Bazon Capabilities and Constraints](#4-bazon-capabilities-and-constraints)
5. [Integration Requirements](#5-integration-requirements)
6. [Entity Mapping Matrix](#6-entity-mapping-matrix)
7. [Architecture Options and Trade-offs](#7-architecture-options-and-trade-offs)
8. [Proposed Integration Architecture](#8-proposed-integration-architecture)
9. [Bidirectional Synchronization Flows](#9-bidirectional-synchronization-flows)
10. [Conflict Resolution and Consistency Model](#10-conflict-resolution-and-consistency-model)
11. [Database and API Changes](#11-database-and-api-changes)
12. [Security and Threat Model](#12-security-and-threat-model)
13. [Failure Handling and Recovery](#13-failure-handling-and-recovery)
14. [Observability and Monitoring](#14-observability-and-monitoring)
15. [Testing Strategy](#15-testing-strategy)
16. [Implementation Roadmap](#16-implementation-roadmap)
17. [PR Breakdown and Dependencies](#17-pr-breakdown-and-dependencies)
18. [Deployment and Rollback Strategy](#18-deployment-and-rollback-strategy)
19. [Risks and Open Questions](#19-risks-and-open-questions)
20. [Acceptance Criteria](#20-acceptance-criteria)

---

## 1. Executive Summary

### Решения владельца от 2026-12-21 (меняют объём)

| # | Вопрос (§19.1) | Ответ владельца | Следствие для плана |
|---|---|---|---|
| 1 | Источник истины по каталогу и остаткам | **Bazon** | вариант S1 (§7.1): все товары из Bazon — `EXTERNAL`; флаг владения на товаре остаётся только ради товаров, заведённых у нас и в Bazon не попадающих |
| 2 | Как ведётся учёт в Bazon | «Учёт ведётся вручную в Bazon, платформа сайта только забирает и отображает у себя в витрине интернет-магазина» | **интеграция односторонняя: Bazon → приложение.** Приложение ничего не пишет в Bazon — ни сделок, ни контрагентов, ни фото. Этап MVP-B («продажи», прежний PR-7) снят, режим `FULL` не используется. Заказ с сайта менеджер оформляет в Bazon руками; у нас товар на это время бронируется (§9.6) |
| 3 | API-пользователь | «Аккаунт Bazon есть» | для интеграции всё равно нужен **отдельный** пользователь компании Bazon **только с правами чтения** (§12.2). У пользователя Bazon действует один refresh-токен, и каждый вход аннулирует прежний: под общим логином интеграция и люди выбивали бы друг друга. Логин и пароль владелец вводит в форму админки, не в чат |
| 4 | Передача ПДн покупателей в Bazon | «Можно» | зафиксировано на будущее. В текущем объёме ПДн в Bazon **не передаются вообще** |

**Что означал вопрос 2.** В Bazon есть настройка «ручной учёт остатков»; в этом режиме методы
сделок через API отвечают отказом `409` [В: `external-api-v2.json`, `saleCreate`…`saleCancel`].
Это важно только в случае, когда сайт сам создаёт сделки. Сайт только читает, а чтение товаров и
остатков работает в любом режиме, поэтому для текущего объёма настройка значения не имеет.
Остаётся одна неизвестная: попадают ли ручные правки остатка в журнал `getInventoryChanges` и
меняют ли они `updated_at` товара [Н]. Это проверяется в теневом режиме: в Bazon меняют остаток
одного товара и смотрят, какой поток его заметит (§13.5). Если не заметит ни один, полная сверка
запускается не раз в сутки, а раз в час. Каталог читается страницами по 500, так что при
нескольких тысячах товаров это около десятка запросов в час.

**Итоговый объём:**

- **Bazon → приложение:** сопоставление складов; товары категории «запчасти» (цена, состояние,
  фото, архив); остатки по складам. Опрос потоков изменений плюс полная сверка.
- **Приложение → Bazon:** ничего. API-пользователю достаточно прав на чтение.
- **Заказы сайта на товары Bazon:** у нас остаток не списывается, а **бронируется**, пока менеджер
  не переведёт заказ в «Отправлен»/«Выполнен» (продажа уже внесена в Bazon) или в «Отменён»
  (§9.6, §10.4).
- **Оценка:** ~17–24 инженерных дня (PR-0…PR-6, PR-7 «бронь заказов сайта», PR-8) вместо
  20–28.

Разделы о записи в Bazon (§6.4–6.6, §9.3–9.4, §20.2-прежний) **сохранены как задел** на случай,
если владелец позже решит автоматизировать продажи. Каждый из них помечен «вне текущего объёма».
Ниже исходное резюме, уточнённое этими решениями.

**Что такое Bazon для нас.** Bazon — SaaS для учёта и продажи автозапчастей: каталог, остатки по
складам, поступления, сделки, оплаты, фискальные чеки, автомобили-доноры. У компании есть
рабочий аккаунт `geleoteka.baz-on.ru` и подготовленный скилл `bazon_for_agents` с OpenAPI
External API v2 (51 метод) и Auth API (3 метода) [В: `.claude/rules/bazon_for_agents/*` в
основной копии `/Users/alex/claude-dev/Geleoteka`]. До сих пор в репозитории Bazon фигурировал
только как конкурент (`docs/prd/2026-09-01-bazon-gaps.md`, `docs/research/2026-09-02-competitors.md`).

**Главный архитектурный вывод.** Bazon нельзя сделать «зеркалом» нашего склада: в External API v2
**нет операций списания, корректировки остатка и создания товара вне поступления** — остаток в
Bazon уменьшается только сделкой, а товар появляется только через `incomeCreateProduct` в
черновике поступления [В: перечень путей спецификации, §4.3]. Значит, у товаров, которые ведутся в
Bazon, **остатком владеет Bazon**, а приложение держит его проекцию. Обратное направление
(приложение → Bazon) осмысленно для **документов продажи** (сделка, резерв, отмена) и **клиентов**
(контрагенты), а позже — для полей карточки, которыми владеем мы (фотографии). *По решению
2026-12-21 обратное направление вне объёма.*

**Рекомендуемая архитектура (вариант B из §7).** Без новой инфраструктуры:

- **Bazon → приложение:** опрос (вебхуков в API нет [В]) по схеме «подсказка → дочитать
  абсолютное состояние → сойтись»: потоки изменений (`getProducts?min_updated_at`,
  `getInventoryChanges`, `getMovings`, `getSales?source=…`) дают только идентификаторы, затем
  товар перечитывается целиком и остаток приводится к значению Bazon движением по нашему журналу
  склада. Плюс ночная полная сверка.
- **Приложение → Bazon** *(вне объёма с 2026-12-21; задел)*: транзакционный outbox (таблица заданий пишется в той же транзакции, что
  и заказ) и воркер с лизами `FOR UPDATE SKIP LOCKED` — тот же приём, что уже работает в
  `lib/staff-notifications/dispatcher.ts:79-126`. Неидемпотентные операции Bazon (`saleCreate`)
  после таймаута не повторяются вслепую: сначала сверка по `source/source_id`, при
  неопределённости — ручной разбор (так требует и сам скилл Bazon).
- **Владение данными** — на уровне сущности и поля, у каждого товара ровно один владелец остатка
  (`LOCAL` или `EXTERNAL`). Петли синхронизации исключены конструктивно: поле течёт только в одну
  сторону.
- **Модульность платформы.** Интеграция — подключаемый коннектор арендатора
  (`lib/integrations/{core,bazon}`), а не часть ядра: Гелеотека — первый клиент платформы, у
  второго сервиса Bazon может не быть [В: `docs/ROADMAP.md`, линия P].

**MVP** (после решений 2026-12-21):

1. **MVP-A, только чтение** (PR-1…PR-6): каталог и остатки Bazon видны в магазине и сметах,
   сначала в теневом режиме (сравнение без записи), затем с применением.
2. **Бронь заказов сайта** (PR-7): заказ на товар Bazon бронирует остаток у нас до обработки
   менеджером, чтобы витрина не продала ту же деталь дважды (§9.6).
3. ~~**MVP-B, продажи**: заказ становится сделкой Bazon с резервом~~ — снято решением владельца.

Оценка MVP: ~17–24 инженерных дня на 8 последовательных PR (§17). Интеграция включается и
выключается без простоя и без поломки основных процессов: режимы `OFF → SHADOW → READ_APPLY`,
пауза кнопкой, все миграции только аддитивные.

**Что блокирует старт** (подробно §19): отдельный API-пользователь Bazon с правами только на
чтение; подтверждение регламента менеджера для заказов с сайта (§9.6); судьба тестового каталога;
неизвестные лимиты частоты запросов API. Источник истины, режим учёта и ПДн решены 2026-12-21.

---

## 2. Current Application Architecture

### 2.1 Стек и развёртывание [В]

| Слой | Факт | Источник |
|---|---|---|
| Фреймворк | Next.js **16.2.11** (App Router, Turbopack), React 19.2.4 | `package.json` (правило проекта называет 16.2.3 — устарело) |
| Язык | TypeScript strict | `tsconfig.json` |
| БД | PostgreSQL (прод — managed Timeweb; CI — Postgres 18) + Prisma 6.19, клиент в `app/generated/prisma` | `prisma/schema.prisma` (2967 строк, 81 модель), `.github/workflows/verify.yml` |
| Мутации | Server Actions `app/actions/*.ts` (43 файла + `crm/`), 28 API-роутов | `ls app/actions`, `find app/api -name route.ts` |
| Аутентификация | собственный JWT в httpOnly-cookie, `sessionsRevokedAt` | `lib/auth.ts`, модель `User` |
| Авторизация | роли + фасад разрешений `requirePermission` (14 разрешений); долг 209 мест `requireRole` зафиксирован храповиком | `lib/permissions.ts:22-36`, `lib/authz.ts:67`, `tests/tenant/require-role-debt.test.ts` |
| Хостинг | Timeweb Cloud App Platform, автодеплой из `main`; `npm start` = `prisma migrate deploy` + `next start` | `package.json` scripts, `.claude/rules/geleoteka-project.md` |
| Фон | один долгоживущий цикл в процессе, стартует из `instrumentation.ts`; GitHub-cron — страховка | `instrumentation.ts`, `.github/workflows/*-cron.yml` |
| Исходящий трафик | разрешён (egress tcp all); `api.telegram.org` недоступен из РФ — для него прокси на Railway | память проекта, `tools/tg-relay/README.md` |

Деплой не бесшовный (во время пересборки домен отдаёт 503), а смена env — это PATCH, который
передеплоит приложение [В: память проекта о Timeweb]. Это влияет на стратегию выключателей (§18):
аварийное выключение интеграции не должно требовать смены env.

### 2.2 Границы модулей

```mermaid
flowchart LR
  subgraph Public["app/(public) — витрина, SSR"]
    Shop["/parts, /parts/[slug], корзина"]
  end
  subgraph Admin["app/(admin) — админка"]
    PartsAdmin["/admin/parts"]
    WH["/admin/warehouse"]
    CRM["/admin/crm, estimates, orders"]
    Settings["/admin/settings/integrations"]
  end
  subgraph Actions["app/actions — server actions"]
    PO["part-orders.ts createPartOrder"]
    PA["parts.ts createPart/updatePart"]
    SO["supplier-orders.ts"]
  end
  subgraph Lib["lib"]
    Tenant["tenant/* — шов изоляции"]
    WMS["wms/public — ядро склада"]
    WMSH["wms-host — адаптер"]
    WHL["warehouse/* — приёмка, корректировки"]
    FUL["fulfillment/* — резервы смет"]
    CRMLib["crm/public — сделки, номера"]
    SN["staff-notifications/* — outbox + dispatch"]
    Mail["email/sync — IMAP-курсор"]
    SET["settings.ts — ключ/значение"]
    AUD["audit.ts"]
  end
  DB[("PostgreSQL + RLS")]
  Public --> Actions
  Admin --> Actions
  Actions --> Lib
  WMSH --> WMS
  WHL --> WMS
  FUL --> WMS
  Lib --> Tenant --> DB
```

Ядро склада `lib/wms` изолировано линтером: никаких импортов `@/lib/db`, `@/lib/crm`, `@/app/*`;
хост вызывает только `lib/wms/public`, адаптер — `lib/wms-host` [В: `lib/wms/README.md`,
`eslint.config.mjs:8-60`]. Интеграцию стоит оформить так же (§8.2).

### 2.3 Бизнес-сущности и жизненные циклы (то, что касается интеграции)

| Сущность | Модель | Жизненный цикл / ключевые инварианты | Источник |
|---|---|---|---|
| Товар магазина | `Part` | `sku` уникален; `article` (OEM) общий для нового и б/у; **один NEW на артикул** — частичный уникальный индекс `Part_article_new_uq`, которого нет в schema.prisma; б/у — отдельная строка на экземпляр (`<article>-U<N>`); `isActive`; `price Int` **в целых рублях** | `prisma/schema.prisma:1357-1413`, `lib/part-sku.ts`, PR #196 |
| Номенклатура | `PartReference` | **GLOBAL** (без `tenantId`): общий справочник OEM на всю платформу | `schema.prisma:1421-1438` |
| Склад | `Warehouse` | `code` уникален в арендаторе, один `isDefault` | `schema.prisma:1510-1532` |
| Остаток | `StockItem` | на пару (товар, склад); `quantity ≥ 0` (CHECK), `reserved`; доступно = quantity − reserved | `schema.prisma:1534-1569`, миграция `20260525165543_wms_integrity_constraints` |
| Журнал склада | `StockMovement` | append-only; причины `RECEIPT, RECEIPT_REVERSAL, CONSUMPTION, ADJUSTMENT, RESERVATION, RELEASE`; идемпотентность по `(tenantKey, sourceType, sourceId, reason, warehouseId)` и по `idempotencyKey` | `schema.prisma:1496-1605`, `lib/wms/public/record-movement.ts` |
| Ячейки | `StockBin` | Σ по ячейкам согласуется с остатком (списание идёт «сначала неразмещённое») | `schema.prisma:1620-1640`, `app/actions/part-orders.ts:172-176` |
| Розничный заказ | `PartShipment` (`@@map("PartOrder")`) | `PROCESSING → SHIPPED → COMPLETED` / `CANCELLED`; всегда привязан к `Deal` | `schema.prisma:98-103, 1811-1849` |
| Сделка CRM | `Deal` | `NEW → IN_PROGRESS → WON/LOST`; `paymentStatus UNPAID/PARTIAL/PAID/REFUNDED`; номер на арендатора | `schema.prisma:120-140, 2196-2265` |
| Смета | `Estimate`, `EstimateLine` | `DRAFT → SENT → APPROVED/DECLINED/EXPIRED/SUPERSEDED`; строка хранит снимок состояния б/у | `schema.prisma:150-157, 2276-2368` |
| Клиент | `User` (+`CustomerProfile`, `CustomerContact`) | email и phone **глобально уникальны**; мягкое удаление `deletedAt`; **реальные боевые данные** | `schema.prisma:410-566`, память «Что на проде настоящее» |
| Заказ поставщику | `SupplierOrder(+Item)` | `DRAFT → … → RECEIVED → COMPLETED`; себестоимость с ввозом | `schema.prisma:55-64, 1981-2068` |

**Поток розничной продажи сегодня** [В: `app/actions/part-orders.ts:41-200`]:
предпроверка остатка вне транзакции → `createDeal` → транзакция: номер заказа, `FOR UPDATE` по
`StockItem`, `consumeStock` (списание `CONSUMPTION` с источником `PartShipment:<order>:<part>`),
снятие проданного б/у с витрины `syncSoldOutUsedPart`, публикация события сотрудникам
`publishPartsOrderCreated(tx, …)` в той же транзакции. То есть **розничная продажа списывает
остаток сразу при оформлении**, а оплата происходит вне системы (эквайринга нет — линия M4
роадмапа не начата).

### 2.4 Многоарендность и изоляция [В]

- 79 моделей классифицированы GLOBAL / TENANT / TENANT_CHILD; новая модель без класса роняет
  тесты (`lib/tenant/model-classification.ts`, `tests/tenant/classification.test.ts`).
- Шов `withTenant` — расширение Prisma, добавляющее условие по арендатору в каждую операцию
  (`lib/tenant/with-tenant.ts`, `lib/tenant/scope.ts`); `tenantDb()` берёт арендатора из
  `AsyncLocalStorage` или из установки (`lib/tenant/scoped-db.ts:33`).
- **RLS с FORCE на 73 таблицах**; арендатор приходит параметром строки подключения
  `options=-c app.tenant_id=…`; без него соединение видит ноль строк
  (`prisma/migrations/20260902100000_row_level_security`, ledger
  `docs/plans/2026-09-02-multi-tenant-p1.md` Story 7).
- Осталось в P1: разрешения вместо ролей (P1.8), идентичность Account/Membership (P1.9),
  уникальности на арендатора (P1.10, в т.ч. `Setting.key` пока глобально уникален), подставной
  второй арендатор (P1.11) [В: `docs/ROADMAP.md`].

### 2.5 Фоновые задачи, очереди, внешние интеграции [В]

| Механизм | Как устроен | Что переиспользуем |
|---|---|---|
| Фоновый цикл | `startTelegramPollWorker` в `instrumentation.ts`; каждая итерация: dispatch (20 с), почта (60 с), SEO (1 ч), long-poll Telegram; цикл не умирает, есть heartbeat | структура цикла, heartbeat, правило «тик изолирован от соседей» (`lib/staff-notifications/channels/telegram/poll-worker.ts:63-200`) |
| Outbox + доставка | `StaffNotificationEvent` (dedupeKey) → `StaffNotificationDelivery` со статусами `PENDING/PROCESSING/RETRY/SENT/DEAD/CANCELLED`, `attempts`, `nextAttemptAt`, `leaseOwner/leaseUntil`, захват `FOR UPDATE SKIP LOCKED`, `MAX_ATTEMPTS = 10` | вся схема статусов и захвата (`lib/staff-notifications/dispatcher.ts:24, 79-166`) |
| Курсор синхронизации | `MailboxSyncCursor`: `lastUid`, `lastSuccessAt`, `lastError`, `leaseOwner/leaseUntil` | форма курсора потока (`schema.prisma:2562-2588`) |
| Дедуп входящих | `TelegramUpdateReceipt` уникален по `(tenantKey, updateId)` | приём «квитанция обработки» |
| Телеметрия вызовов | `TelegramSendAttempt` (operation, outcome, durationMs, errorCode) | форма записи о вызове |
| Cron-страховка | `POST /api/internal/mail-sync` с Bearer-секретом в постоянное время, ответ без секретов и сырых ошибок | шаблон внутреннего роута (`app/api/internal/mail-sync/route.ts`) |
| Аудит | `recordAudit()` → `AuditLog` (actor, action, target, metadata, ip) | действия администратора над интеграцией (`lib/audit.ts:190`) |
| Внешние HTTP-клиенты | `lib/splus.ts`, `lib/sms.ts`, `lib/yandex-*.ts` — простые `fetch` | **не переиспользуем `lib/splus.ts` как образец**: нет таймаута, в mock-режиме печатает ПДн клиента целиком (`lib/splus.ts:24-26`), логирует сырой текст ошибки апстрима |

### 2.6 Настройки и секреты [В]

`lib/settings.ts`: хранилище ключ-значение `Setting` (строка в БД → env → null), кэш в процессе
60 с. Секреты (например, `TELEGRAM_BOT_TOKEN`) лежат **в открытом виде** в `Setting.value`;
шифрования в кодовой базе нет (поиск `createCipheriv`/`aes-256` — пусто). Пароли почты — только
в env (`lib/settings.ts:64, 141`).

**Найденный дефект, существенный для интеграции:** кэш `getSetting` индексируется **только по
ключу**, без арендатора (`lib/settings.ts:18, 388-389`). Пока арендатор один — безвредно; со вторым
арендатором значение одного достанется другому в пределах 60 с. Учётные данные Bazon поэтому
**нельзя** хранить через `getSetting` (§11, §12).

### 2.7 Тесты, CI, наблюдаемость [В]

- 123 файла тестов vitest (`tests/**`), живые тесты на настоящем Postgres в CI
  (`TEST_DATABASE_URL`), гейт: `prisma generate → tsc → eslint → vitest`; сборка в CI не
  запускается (`.github/workflows/verify.yml`).
- Храповики: классификация моделей, перевод модулей на шов, долг `requireRole`.
- Наблюдаемость: `console.error` с безопасными кодами, heartbeat цикла, диагностические роуты
  `/api/internal/staff-notifications/diagnostics`, страницы `/admin/settings/mail-sync`,
  `/admin/settings/inbound-log`. Внешнего APM/метрик нет.

### 2.8 Технический долг и противоречия документации и кода

| # | Противоречие / долг | Где | Влияние на интеграцию |
|---|---|---|---|
| 1 | Деньги: комментарий у `Tenant.currency` — «денежные поля хранятся в минорных единицах»; фактически `Part.price`, `compareAtPrice`, `PartShipment.total` — **целые рубли** (PR #196, `formatPrice` без копеек, `lib/i18n/format.ts:75-80` прямо признаёт смешение) | `schema.prisma:265-269` | Цена Bazon — `number(double)`; копейки нельзя молча отбрасывать (§6.2) |
| 2 | PRD «пробелы относительно Bazon» пишет, что изоляции нет и `lib/tenant.ts` — константа; это неверно с 02.09 | `docs/prd/2026-09-01-bazon-gaps.md` | документ устарел в этой части |
| 3 | Заголовок `lib/settings.ts` говорит о «репликах Railway» — хостинг давно Timeweb | `lib/settings.ts:13-16` | косметика |
| 4 | README — шаблон create-next-app (Vercel) | `README.md` | не описывает реальный деплой |
| 5 | Кэш `getSetting` без арендатора | `lib/settings.ts:18, 389` | см. §2.6 |
| 6 | `updatePart` и `createPart` защищены `requireRole`, не `requirePermission` | `app/actions/parts.ts:89, 290` | новые действия интеграции — только через `requirePermission` (храповик) |
| 7 | Роадмап обновлён 02.09; после этого в `main` попадали только еженедельные исправления (#184–#197) | `docs/ROADMAP.md` | содержимое, по-видимому, актуально [С] |
| 8 | Скилл Bazon лежит **неотслеживаемым** в основной копии, в git его нет | `git status` основной копии | спецификацию надо зафиксировать в репозитории (PR-0) |

---

## 3. Repository and Open PR Analysis

### 3.1 Состояние Git [В]

- Рабочая ветка `0pt1m1sm/bazon-integration-architecture-audit` = `origin/main` (`5f98da3`,
  «Weekly improvements — 2026-12-14 (#197)»), расхождение 0/0, дерево чистое.
- Основная копия `/Users/alex/claude-dev/Geleoteka` стоит на локальном `main` @ `4a4c89c` (#183,
  04.09) — **отстаёт** от `origin/main`; в ней неотслеживаемые `.claude/rules/bazon_for_agents/` и
  `prisma/seed-demo-variants.ts`.
- Последние фичевые слияния — 01–02.09 (P1 мультиарендность, #144–#181). С 04.09 по 21.12 —
  только еженедельные автоматические пакеты исправлений.
- Issues на GitHub: **открытых нет**.

### 3.2 Открытые PR [В: `gh pr list/view/diff`]

| PR | Ветка | Что меняет | CI | Пересечение с интеграцией |
|---|---|---|---|---|
| **#198** | `claude/weekly-improvements-2026-12-21` | 7 файлов: ошибки поиска клиента, загрузки сделок, `WorkPhotosManager`, откат DnD в канбане, гонка по `User.phone` в `lib/customer-onboarding.ts` | зелёный | **Да**: PR-7 сопоставляет клиента с контрагентом по телефону — опирается на исправленную обработку уникальности телефона |
| **#196** | `…-12-07` | `app/actions/parts.ts`, `rentals.ts`: дробные цены отвергаются (`Number.isInteger`) | зелёный | **Да**: PR-6 правит те же `createPart/updatePart` (блокировка полей, которыми владеет Bazon) |
| **#192** | `…-11-02` | импорт CSV номенклатуры (цены), `cars.ts`, экспорт движений склада — список причин из enum | зелёный | **Да**: PR-6 добавляет причину `EXTERNAL_SYNC` — экспорт возьмёт её автоматически, если #192 влит; импорт CSV должен уважать владение полей |
| **#185** | `…-09-14` | 15 файлов, в т.ч. `REASON_LABELS` в `StockHistory`, `WarehouseMovementsFeed`, отчёте движений, `movement-csv.ts` | зелёный, **CONFLICTING** | **Да**: PR-6 добавляет подпись новой причины в те же 4 места → конфликт; #185 висит с сентября |
| **#182** | dependabot | `@humanfs/node` dev | — | нет |

**Рекомендация по последовательности:** влить #196, #198 и #192 до начала PR-6/PR-7; #185
либо перебазировать и влить, либо закрыть, а исправление подписей включить в PR-6. Изменения
из открытых PR **не считаются принятыми**: если #196 отклонят, PR-6 всё равно обязан отвергать
дробную цену из Bazon самостоятельно (§6.2); если #198 отклонят, PR-7 обязан сам обрабатывать
гонку по телефону.

### 3.3 Классификация состояния

| Категория | Что относится |
|---|---|
| **Реализовано в `main`** | шов изоляции + RLS + нумерация на арендатора; WMS (журнал, ячейки, приёмка сканером, инвентаризация, отчёты, себестоимость с ввозом); б/у как отдельные экземпляры; outbox уведомлений с лизами и Telegram через прокси; IMAP-синк с курсором; аудит; фасад разрешений; локаль и валюта арендатора; CI с тестами |
| **В текущей рабочей ветке** | ничего сверх `main` (ветка создана под этот документ) |
| **В открытых PR** | #198, #196, #192, #185 (конфликт), #182 — только исправления, архитектурных изменений нет |
| **Запланировано, не начато** | P1.8–P1.11, P2 (мобильный API с токенами), P3/P4 (приложения), P5.1 (международный телефон — затрагивает сопоставление контрагентов), P7 (настройки модулей и способности арендатора), M1 (прайс из файла), M2 (Avito/Drom), M3 (цена из себестоимости), M4 (оплата, чеки, возвраты), M5, M6, O1–O4 [`docs/ROADMAP.md`] |
| **Предполагается по косвенным данным** | (а) Гелеотека реально ведёт запчасти в Bazon или собирается — есть поддомен компании и подготовленный скилл [С]; (б) каталог запчастей в приложении тестовый — слова владельца 31.08, значит, реальный каталог вероятнее всего в Bazon [С]; (в) Bazon выбран ради авторазбора (доноры, б/у) и выгрузок на площадки (в карточке есть `drom_discount_value`, `title_for_advert`) — это частично перекрывает M2 и M4 [Н] |

### 3.4 Связь с роадмапом

```mermaid
flowchart LR
  BZ["Bazon: интеграция"]:::new
  P19["P1.9 Account/Membership"] -. меняет идентичность клиента .-> BZ
  P51["P5.1 международный телефон"] -. сопоставление контрагентов .-> BZ
  P7["P7 способности арендатора"] -. включение коннектора .-> BZ
  BZ -. может заменить часть .-> M1["M1 прайс из файла"]
  BZ -. может заменить часть .-> M2["M2 Avito/Drom"]
  BZ -. пересекается .-> M4["M4 оплата/чеки/возвраты"]
  BZ -. блокирует для товаров Bazon .-> O2["O2 расхождения приёмки"]
  P3["P3 админское приложение: сканер склада"] -. должно уважать владение остатком .-> BZ
  classDef new fill:#d4af37,color:#000
```

---

## 4. Bazon Capabilities and Constraints

Источник — только скилл: `AGENTS.md` (руководство), `auth.json` (OpenAPI Auth 1.0),
`external-api-v2.json` (OpenAPI 3.0, External API 2.0, 126 схем). Запросов к живому Bazon **не
выполнялось** (нет полномочий и учётных данных; правила задачи запрещают изменяющие вызовы).

### 4.1 Назначение

«Система учёта и продажи автозапчастей: каталог, остатки на складах, поступления и сделки,
приём оплаты и выдача товара» [В: `AGENTS.md`]. Отраслевая специфика — автомобили-доноры
(`getCarsrcs`), б/у товар поштучно, выгрузки на площадки.

### 4.2 Аутентификация [В: `auth.json`]

- Отдельный сервис `https://a.baz-on.ru/`: `POST /login/user` (login/password → `AT`, `RT`,
  `access_token_ttl`, пример 900 с), `POST /refresh/user` (RT **и** в заголовке `Bearer`, **и** в
  теле), `POST /revoke/user/logout`.
- **У API-пользователя только один актуальный RT.** Login аннулирует прежний RT; refresh
  допустим только для последнего выданного; прежний RT умирает, когда обновлён его потомок. AT
  живёт весь свой срок даже после refresh; revoke отзывает и его.
- Частый login включает защиту от перебора (`429` «с одним логином или с одного IP»).
- Пример логина `c1_some_external_app` — API-пользователь отдельный от людей [С].

**Следствия:** токены — разделяемое изменяемое состояние, обновление должно быть
**однопоточным на соединение по всем процессам**; любые два окружения (прод и разработка) на
одном API-пользователе будут выбивать друг друга.

### 4.3 Методы External API v2 [В: `external-api-v2.json`]

База — `https://geleoteka.baz-on.ru/external-api/v2`, `Authorization: Bearer <AT>`.

| Область | Чтение | Запись |
|---|---|---|
| Справочники | `getStorages`, `getPaysources`, `getPartnames`, `getCarsrcs`, `getCarsrc`, `getCategoryChars`, `getUsers`, `getSaleSources`, `getCompanySettings` | `partnameCreate` |
| Товары | `getProducts`, `getProduct`, `getProductDocuments`, `getProductPriceLog`, `getProductFieldLog` | `setProducts` (по ids, до 1000 товаров, до 10 полей, `dry_run`), `addProductPictures` (multipart, 1–30 JPEG ≤300 КиБ, ≤800 px) |
| Контрагенты | `getContractors` | `setContractor` (создание без `id`, изменение с `id`) |
| Поступления | `getIncomes` | `incomeCreate`, `incomeCreateProduct` (только `type=part`), `incomeAddItems`, `incomeComplete`, `incomeRevert`, `incomeEditData` |
| Сделки | `getSales`, `getSalesItems`, `isDocumentLocked` | `saleCreate`, `saleAddItems`, `saleRemoveItems`, `saleEditData`, `saleEditItemCost`, `saleEditItemAmount`, `saleReserve`, `salePay`, `saleRefund`, `saleIssue`, `saleCancel` |
| Прочие документы | `getReturns`, `getWriteoffs`, `getMovings` | **нет** |
| Деньги, чеки | `getOrders`, `getDocumentPaidSources`, `getReceipts`, `getReceipt` | (`salePay`, `saleRefund` выше) |
| Аудит | `getOperations`, `getInventoryChanges` | — |
| Служебное | `POST /batch` (1–100 GET-вызовов, результаты по порядку, ошибка вызова — объект `{"error":"…"}` при HTTP 200) | — |

**Чего в API нет** [В, по отсутствию в спецификации]: вебхуков и подписок; удаления и
архивации товара; списаний, корректировок остатка, перемещений, инвентаризаций, возвратов как
операций; создания товара вне поступления; создания источников сделок и платежей; удаления
контрагента.

### 4.4 Модели данных Bazon (существенное для маппинга) [В]

- **Товар** (`getProducts`/`getProduct`): `id`, `created_at`, `name`, `type ∈ {part, disk, tire,
  wheel, service}`, `used` (строка), `oldbarcode`, `price` (розница, double), `amount`,
  `reserved`, `by_storages[] {storage_id, amount, reserved, moving_amount, moving_reserved}`,
  `pictures_urls[]`, `video_url`, `chars{…}` с `with=chars`, `chars_part{partname_id,
  partname_name, carsrc*, manufacturer, mfrnumber, crossnumbers, …}` с `with=chars_full`.
  **В ответе нет `updated_at`**, хотя фильтр `min_updated_at` есть.
- **Документ** (общая схема поступлений, сделок, возвратов, списаний, перемещений): `id`,
  `number`, `type`, `state`, `sum`, `storage_id`, `contractor_id`, `manager_id`, `source`,
  `source_id`, `sale_source_id`, `comment`, `delivery_comment`, `created_at/by`, `updated_at/by`,
  `items[]` (с `with=items`, у позиции `state`).
- **Состояния сделки:** `draft, reserve, readytoissue, packed, goingtotc, issued, issuedtotc,
  complete, canceled`. Семантика по названиям (TC — транспортная компания) [С: не описана].
- **Состояния позиции:** `draft/buffer/reserved/issuing/issued/completed/wait_moving/removed/
  canceled/removed_to_other_income/removed_to_other_sale` (+ `move_*` для перемещений).
- **Контрагент:** `id, name, type ∈ {person, organisation}, phone, email, manager_comment,
  balance`; **телефон уникален** среди контрагентов; реквизиты юрлица в `legal_data`.
- **Платёжный ордер:** `type income/outcome`, `sum` со знаком, `paysource_type ∈ {na, cash, bank,
  yandex, yookassa, sbp, acquiring, online_acquiring}`, `document_id/number`.
- **Чек:** `state ∈ {pending, processed, error}`, `operation_type`, `fiscal_*`.
- Время: **UTC до секунд, без `Z` и смещения**; часовой пояс компании — `getCompanySettings`.

### 4.5 Пагинация и выборки [В]

- `limit` 1–500, `offset` 0–500 000; `ids` до 100; у многих методов `min_id/max_id`,
  `min_created_at/max_created_at`, `order` по id → возможна **keyset-пагинация** по `min_id`.
- Инкрементальные фильтры: `min_updated_at` у `getProducts`, `getIncomes`, `getSales`,
  `getReturns`, `getWriteoffs`, `getMovings`, `getOrders`, `getSalesItems`; у
  `getInventoryChanges` и `getOperations` — только `min_created_at`; **у `getContractors` фильтра
  по изменению нет** (только по созданию и id).
- `getInventoryChanges` **без параметра сортировки** и **без перемещений** («изменение остатка,
  без перемещений») [В по описанию поля `amount`].
- Тело запроса ≤ 5 МиБ (`413`).

### 4.6 Ошибки [В]

`401` — нет/плохой токен (шлюз отдаёт `{code:401, message}`), `403` — нет прав (себестоимость,
скидки, оплата, биллинг), `404`, `409` — недопустимо в текущем состоянии (статус документа,
«ручной учёт остатков», нехватка товара, `PAYMENT_ALREADY_EXISTS`, `SALE_PAID_MISMATCH`),
`413`, `422` — валидация (`VALIDATION_FAILED`, `STORAGE_REQUIRED`, `SIMILAR_PRODUCTS`…).
Формат — `ApiError {error:{code, message, details}}`. У позиций сделки — `items_errors[] {index,
product_id, code, message}`: **частичный успех при HTTP 200**.

### 4.7 Идемпотентность и внешние идентификаторы [В]

| Операция | Защита от дубля |
|---|---|
| `salePay` | **есть**: `paysource_payment_id` → повтор даёт `409 PAYMENT_ALREADY_EXISTS`; плюс оптимистичная блокировка `paid` → `SALE_PAID_MISMATCH` |
| `salePay`, `saleRefund` | CAS по `paid` (текущая оплаченная сумма) |
| `saleCreate` | **нет**: `source_id` — «ID сделки в источнике. Повтор может создать дубль»; найти можно через `getSales?source=…&min_created_at=…` и сравнить `source_id` у себя |
| `setContractor` (создание) | **нет**; косвенно — уникальность телефона (`422`) |
| `incomeCreate*` | **нет** |
| `setProducts` с `action=set` | идемпотентна по смыслу; `increment*` — **нет** |
| `partnameCreate` | `409` с `error.details.partname_id` — безопасна |
| `addProductPictures` | **нет** (повтор добавит фото ещё раз) |

Скилл прямо требует: после таймаута создания сделки или оплаты **сначала проверить результат в
Bazon** (`getSales`, `getOrders`, `getDocumentPaidSources`), при неизвестном результате —
**остановиться и уточнить у человека** [В: `AGENTS.md`, «Перед изменением данных»].

### 4.8 Ограничения и неочевидное поведение

| # | Наблюдение | Уверенность |
|---|---|---|
| 1 | Лимиты частоты для External API **не описаны** (ни одного `429` в спецификации); для Auth API — есть | [В] факт отсутствия; реальные лимиты неизвестны |
| 2 | В «режиме ручного учёта остатков» все сделочные методы и `incomeCreate` отвечают `409` | [В] |
| 3 | `saleCreate`: «больше 200 позиций» → 409, хотя схема допускает `maxItems 500` | [В] противоречие в спецификации |
| 4 | `salePay.paid` — «Поле доступно в getSales», но в схеме документа `getSales` поля `paid` **нет**; `paid` есть только в ответах `salePay/saleRefund` | [В] противоречие; источник для CAS — `getDocumentPaidSources` |
| 5 | Если передать в `saleCreate` и `sale_source_id`, и `source`, неясно, что окажется в `source` документа (описание: «ключ справочника `id:<id>` … или код внешней системы») — фильтр `getSales?source=` может перестать находить наши сделки | [Н] требует проверки |
| 6 | `getProducts`: по умолчанию архивные скрыты; `only_archived=true` — только архивные; удалённых нет | [В] |
| 7 | `min_updated_at` у товара: меняется ли он при движении остатка — не описано | [Н] — поэтому остаток берём из `getInventoryChanges`/`getMovings` + полной сверки |
| 8 | Количество в `incomeAddItems` — «целое», б/у — отдельной позицией по 1 шт. | [В] |
| 9 | `incomeCreateProduct` при `used=new` и совпадении `mfrnumber` → 409 без `force_similar` — Bazon сам препятствует дублям NEW | [В] |
| 10 | Значения `used`, поле `lr` и другие — из `getCategoryChars` (`value_kind=values`) | [В]; конкретные значения неизвестны [Н] |
| 11 | Фото в Bazon: ≤300 КиБ, ≤800 px, лимит на товар (`PRODUCT_PHOTO_LIMIT_EXCEEDED`) | [В] |
| 12 | Права API-пользователя определяют видимость полей (себестоимость, `cost`) и доступ к операциям | [В] |
| 13 | Песочницы/тестовой компании спецификация не упоминает | [В] факт отсутствия |

---

## 5. Integration Requirements

### 5.1 Функциональные

| ID | Требование | Приоритет |
|---|---|---|
| FR-1 | Товары Bazon категории «запчасти» видны в магазине и в подборе для смет с актуальными ценой, состоянием (новое/б/у), фото и остатком по складам | MVP-A |
| FR-2 | Архивация товара в Bazon снимает его с витрины (не удаляет) | MVP-A |
| FR-3a | Заказ на сайте на товар Bazon бронирует остаток у нас; бронь снимается при отмене, а после отправки держится, пока остаток в Bazon не уменьшится (с 2026-12-23) | MVP (с 2026-12-21) |
| FR-3 | Заказ в интернет-магазине на товар Bazon создаёт в Bazon сделку с резервом, привязанную к контрагенту-покупателю | вне объёма (2026-12-21) |
| FR-4 | Статус сделки и оплаты из Bazon отражается в `PartShipment` и `Deal.paymentStatus` | вне объёма (2026-12-21) |
| FR-5 | Отмена заказа у нас отменяет сделку в Bazon (если её состояние позволяет) и наоборот | вне объёма (2026-12-21) |
| FR-6 | Менеджер видит расхождения и проблемные операции в очереди разбора и может повторить, отменить или связать вручную | MVP |
| FR-7 | Полная и точечная ресинхронизация по кнопке | MVP |
| FR-8 | Поля карточки, которыми владеем мы (фото, витринные тексты), можно отправить в Bazon | позже |
| FR-9 | Детали из заказ-нарядов/смет по товарам Bazon проводятся сделкой Bazon автоматически (с 2026-12-23 их списывает в Bazon человек по списку «Нужно списать в Bazon») | позже, **РЕШЕНИЕ ВЛАДЕЛЬЦА** |
| FR-10 | Продажи, оформленные прямо в Bazon, попадают в историю клиента в CRM | позже |

### 5.2 Нефункциональные

| ID | Требование | Целевое значение |
|---|---|---|
| NFR-1 | Задержка Bazon → витрина (остаток, цена) | p95 ≤ 5 мин в рабочем режиме; полная сверка раз в сутки |
| NFR-2 | Задержка заказ → сделка в Bazon | не применяется: запись в Bazon вне объёма (2026-12-21) |
| NFR-3 | Недоступность Bazon не ломает сайт, корзину, CRM, сервис | приём заказов продолжается, задания копятся |
| NFR-4 | Ни одного дубля сделки/оплаты в Bazon от повторов | не применяется (записи в Bazon нет); сохраняется требованием на случай автоматизации продаж |
| NFR-5 | Изоляция арендаторов | все новые таблицы под RLS и швом; негативный тест |
| NFR-6 | Секреты | шифрование в БД, ни в логах, ни в ответах роутов |
| NFR-7 | Нагрузка на Bazon | ≤ 2 запр/с на соединение по умолчанию, пакетирование через `/batch` и `ids` |
| NFR-8 | Выключение | пауза за ≤ 1 тик без деплоя; полное отключение без потери данных |

### 5.3 Ограничения проекта

- Никакой новой инфраструктуры без обоснования (§7).
- Платформа, а не сайт одного сервиса: коннектор включается на арендатора, ядро о Bazon не знает
  [В: `docs/ROADMAP.md`; память «Оценивать применимость: платформа или только Гелеотека»].
- Миграции — только аддитивные, проверяются на копии боевой схемы [В: ledger P1].
- Новые места авторизации — через `requirePermission` (храповик `requireRole`).

---

## 6. Entity Mapping Matrix

Обозначения: **B→A** — из Bazon в приложение; **A→B** — из приложения в Bazon; **SoT** — источник
истины.

### 6.0 Сводка

| # | Наша модель | Модель Bazon | Направление | SoT сущности | В MVP |
|---|---|---|---|---|---|
| 1 | `Warehouse` | storage | сопоставление вручную | каждая система — своя | A |
| 2 | `Part` | product (`type=part`) | B→A (+A→B для наших полей позже) | **Bazon** для товаров с `stockAuthority=EXTERNAL`, поле-уровневое владение | A |
| 3 | `StockItem` | `product.by_storages[]` | B→A | **Bazon** | A |
| 4 | `PartReference` (GLOBAL) | partname, `mfrnumber`, `manufacturer` | только связывание | наш справочник | A |
| 5 | `User` (клиент) | contractor | A→B (создание/поиск) | **приложение** | вне объёма |
| 6 | `PartShipment` + `PartOrderItem` | sale + items | A→B создание/отмена; B→A статусы | **приложение** до отправки, **Bazon** после | вне объёма; в объёме — только локальная бронь (§9.6) |
| 7 | `Deal.paymentStatus` | paid sources / orders | B→A | **Bazon** | вне объёма |
| 8 | справочники: sale source, paysource | getSaleSources, getPaysources | B→A, настройка | Bazon | A/B |
| 9 | `Part.originNote` | carsrc (донор) | B→A, текстом | Bazon | позже |
| 10 | сотрудник (`User` staff) | user (`manager_id`) | сопоставление | каждая своя | позже |
| 11 | история продаж клиента | sales не из нашего сайта | B→A в CRM | Bazon | позже |
| 12 | `SupplierOrder` / приёмка | income | **не синхронизируем** | — | нет |
| 13 | `Service` | product `type=service` | не синхронизируем | — | нет |
| 14 | возвраты, списания, перемещения | returns, writeoffs, movings | только как подсказки к перечитыванию остатка | Bazon | A |
| 15 | фискальные чеки | receipts | чтение по ссылке (для M4) | Bazon | позже |

### 6.1 Склады: `Warehouse` ↔ storage

| Параметр | Значение |
|---|---|
| Локальная / Bazon | `Warehouse {id, code, name, isActive, isDefault}` ↔ `{id ≤50, name, is_hidden, is_income_point, is_issue_point}` |
| Направление | сопоставление в админке; автосоздания нет |
| Mapping | `ExternalLink(entityType=WAREHOUSE, localId=Warehouse.id, externalId=storage.id)`; имя не синхронизируется |
| SoT | своя у каждой стороны |
| Триггеры | подключение; ежесуточная проверка (`getStorages`) — новый или скрытый склад Bazon → задача в очереди разбора |
| CRUD | только чтение Bazon |
| Удаление / статусы | `is_hidden=true` → связь `ORPHANED`, остатки этого склада не применяются, задача разбора |
| Ограничения | несопоставленный склад Bazon: его остаток **не попадает** на витрину (безопасная сторона), но учитывается в отчёте сверки |

### 6.2 Товар: `Part` ↔ product

| Параметр | Значение |
|---|---|
| Направление | B→A; A→B только для полей, которыми владеем мы (этап 4) |
| Идентификаторы | `ExternalLink(PART, Part.id ↔ product.id)`, уникально в обе стороны в пределах арендатора |
| Сопоставление при первой загрузке | NEW: `normalize(chars_part.mfrnumber)` = `Part.article` при `condition=NEW` → кандидат; совпадение единственное → связь; иначе — задача разбора. Б/у: автосопоставления **нет** (экземпляры уникальны) — создаётся новый `Part` `USED` со `sku = <article>-U<N>` через `lib/part-sku.ts` |
| Триггеры | поток `products` (`min_updated_at`), поток архива, точечное перечитывание по подсказкам, ночная сверка |
| CRUD | Create/Update/Deactivate у нас; удаления нет ни там, ни здесь |
| Удаление | архив в Bazon → `Part.isActive=false`, связь остаётся; возврат из архива → `isActive=true`. Локальное удаление `Part` со связью `EXTERNAL` — **запрещено** (только «отвязать») |

Поля и владение:

| Поле Bazon | Поле у нас | Преобразование | SoT поля |
|---|---|---|---|
| `id` | `ExternalLink.externalId` | строка | Bazon |
| `chars_part.mfrnumber` | `Part.article` | нормализация как у `PartReference.oem` (верхний регистр, без пробелов, точек, дефисов) | Bazon |
| `used` | `Part.condition` | значения из `getCategoryChars` → `NEW`/`USED`; неизвестное значение → задача разбора, товар не публикуется | Bazon |
| `name` / `chars_part.partname_name` | `Part.name` | текст, обрезка до лимита, без разметки | Bazon **или** мы — **РЕШЕНИЕ ВЛАДЕЛЬЦА** (рекомендация: начальное значение из Bazon, затем владеем мы — витринное название SEO-значимо) |
| `price` | `Part.price` | double ₽ → Int ₽; **дробная цена не округляется молча** — товар публикуется с прежней ценой, задача разбора (тот же принцип, что PR #196) | **Bazon** |
| — | `Part.compareAtPrice` | — | мы |
| `pictures_urls[]` | `Part.photos[]` | только `https`, хост из allowlist Bazon; MVP — ссылки; позже — копия в `UploadedImage` | Bazon (MVP) |
| `chars.comment` / `comment_for_advert` | `Part.description` | только если у нас пусто; текст | мы (после первичного заполнения) |
| `chars.condition` / `note` | `Part.conditionNote` (б/у) | текст ≤1000 | Bazon |
| `chars_part.carsrc_*` | `Part.originNote` (б/у) | «Mercedes G 463, 2015, двигатель …» текстом ≤500 | Bazon |
| `chars.weight` | `Part.weightGrams` | строка → граммы, если число | Bazon, если у нас пусто |
| `chars_part.manufacturer` | (`PartReference.brand` — только чтение) | для поиска связи | — |
| `chars_part.partname_id` | `ExternalLink(PARTNAME)` (необязательно) | — | Bazon |
| `type ≠ part` | — | **не импортируется** в MVP | — |
| `amount`, `reserved`, `by_storages` | `StockItem` | см. 6.3 | Bazon |
| — | `slug`, `categoryId`, `isOEM`, SEO, `referenceId` | — | мы |

`referenceId`: связываем с **существующей** `PartReference` по нормализованному OEM. Создавать
новые строки глобального справочника из данных одного арендатора автоматически **не следует**
(§12.3); вместо этого — задача разбора «нет в справочнике».

Конфликт уникальности: Bazon допускает два NEW с одним `mfrnumber` (через `force_similar` или
UI), у нас — частичный уникальный индекс `Part_article_new_uq`. Второй такой товар → задача
разбора «дубль NEW в Bazon», не публикуется.

### 6.3 Остатки: `StockItem` ↔ `by_storages`

| Параметр | Значение |
|---|---|
| Направление | только B→A |
| SoT | Bazon для товаров со связью `stockAuthority=EXTERNAL` |
| Формула | для каждого сопоставленного склада: `target.quantity = by_storages.amount`; `target.reserved = by_storages.reserved + pendingLocalReservations` (§10.4); `moving_*` в доступный остаток **не входит** (товар в пути не продаётся) |
| Применение | дельта к текущему значению записывается через `recordMovement` с новой причиной `EXTERNAL_SYNC` и источником `bazon:<productId>:<storageId>:<snapshotSeq>` — журнал остаётся единственным путём изменения остатка, аудит и отчёты сохраняются |
| Ячейки | положительная дельта — в «неразмещённое»; отрицательная — по правилу `consumeStock` (сначала неразмещённое, затем старые ячейки) |
| Защиты | `quantity ≥ 0` (CHECK уже есть); локальные операции изменения остатка (приёмка, корректировка, инвентаризация, правка количества в `updatePart`, импорт) для товаров `EXTERNAL` **запрещены в слое хоста** (`lib/wms-host`), а не в ядре `lib/wms` |
| Триггеры | подсказки: `getInventoryChanges`, `getMovings`, `getSalesItems`; плюс ночная полная сверка |

### 6.4 Клиент: `User` ↔ contractor

> **Вне текущего объёма** (решение 2026-12-21: сайт в Bazon не пишет). Сохранено как задел.

| Параметр | Значение |
|---|---|
| Направление | A→B (найти или создать при первой продаже); B→A — только `contractor.id` в связь |
| SoT | приложение (имя, телефон, email); `balance`, `manager_comment` — Bazon, не синхронизируются |
| Идентификаторы | `ExternalLink(CUSTOMER, User.id ↔ contractor.id)` |
| Сопоставление | 1) связь уже есть → она; 2) `getContractors?phone=<последние 10 цифр>` (подстрока) → нормализовать телефоны у себя → ровно один совпавший → связать; 3) по email (точное, в кавычках) → один → связать; 4) иначе `setContractor` без `id`; `422` «телефон занят» → повтор шага 2; несколько кандидатов → задача разбора |
| Mapping | `name` ≤255, `type=person` (юрлица у нас нет — при появлении `organisation` + `legal_data`), `phone` в формате `+7XXXXXXXXXX`, `email` |
| Триггеры | только задание `ensureContractor` перед `saleCreate`; массовой выгрузки клиентов **нет** (минимизация ПДн, §12.6) |
| Обновления | изменение имени/телефона у нас → задание `updateContractor` (A→B, `setContractor` с `id`) — этап после MVP |
| Удаление | у нас мягкое удаление/стирание (`customer-erase`) → связь `UNLINKED`; в Bazon удаления нет — **РЕШЕНИЕ ВЛАДЕЛЬЦА**: обезличивать ли контрагента (`setContractor` с заменой имени/телефона) при праве на забвение |
| Ограничения | обратного потока изменений нет (`getContractors` без `min_updated_at`); P5.1 (международный формат телефона) поменяет нормализацию; P1.9 может перенести клиента в `Account/Membership` — связь ведём на клиентскую запись арендатора |

### 6.5 Розничный заказ: `PartShipment` ↔ sale

> **Вне текущего объёма** (решение 2026-12-21). В объёме — только локальная бронь заказа (§9.6).

| Параметр | Значение |
|---|---|
| Направление | A→B: создание с резервом, отмена; B→A: состояние, оплата, состав |
| SoT | у нас до подтверждения создания; после — **Bazon** для состояния и денег; состав меняется только через Bazon (менеджер в Bazon) |
| Идентификаторы | `ExternalLink(PART_ORDER, PartShipment.id ↔ sale.id)`, `externalNumber = sale.number`; в Bazon: `source = "<код коннектора арендатора>"`, `source_id = PartShipment.id`, `source_data = {orderNumber}` (без ПДн) |
| Создание | `saleCreate {contractor_id, storage_id, sale_source_id?, source, source_id, comment: "Заказ <PO-NNNN> с сайта", reserve: true, items: [{product_id, amount, storage_id, cost: null}]}` — `cost` не передаём, цена = розничная Bazon (нет права скидки — нет 403) |
| Маппинг состояний B→A | `draft, reserve, readytoissue, packed` → `PROCESSING`; `goingtotc, issuedtotc` → `SHIPPED`; `issued, complete` → `COMPLETED`; `canceled` → `CANCELLED` [С: семантика состояний не описана] |
| Отмена A→B | `PartShipment → CANCELLED` у нас → задание `saleCancel`; `409` (есть оплата, выдано) → задача разбора, у нас статус **не** откатывается молча |
| Отмена B→A | `canceled` в Bazon → `CANCELLED`, освобождение локального резерва, событие сотрудникам |
| Позиции | `items_errors[]` при HTTP 200 → частичный успех: позиции с ошибкой → задача разбора; сделка остаётся связанной |
| Ограничения | ≤200 позиций (§4.8 п.3); режим «ручной учёт» → `409` → вся интеграция продаж в паузу с алертом |

### 6.6 Оплата: `Deal.paymentStatus` ↔ paid sources

> **Вне текущего объёма** (решение 2026-12-21).

| Параметр | Значение |
|---|---|
| Направление | только B→A в MVP (`salePay` из приложения появится только вместе с M4) |
| Источник | `getDocumentPaidSources(document_id)` → Σ`sum`; сумма сделки — `getSales` |
| Маппинг | `paid = 0` → `UNPAID`; `0 < paid < sum` → `PARTIAL`; `paid ≥ sum` → `PAID`; был `PAID`, стало `0` после `saleRefund` → `REFUNDED` |
| Ограничения | `Deal` может содержать не только запчасти (услуги, аренда); статус оплаты сделки CRM меняем, только если у `Deal` единственный исполнитель — этот заказ; иначе — пометка на заказе |

### 6.7 Справочники

`getSaleSources` → выбор «наш источник» в настройках соединения (создаётся вручную в Bazon —
API создания нет); `getPaysources` → пока только для отображения; `getUsers` → сопоставление
`manager_id` (позже) и определение id нашего API-пользователя для подавления эха (§10.3);
`getCompanySettings` → проверка подключения и часовой пояс.

---

## 7. Architecture Options and Trade-offs

### 7.1 Источник истины по каталогу и остаткам — **РЕШЕНО 2026-12-21: Bazon (S1)**

| Вариант | Суть | Реализуемость через API | Цена | Риски |
|---|---|---|---|---|
| **S1. Bazon — SoT для товаров, которые в нём ведутся** | Bazon — учёт запчастей; приложение — витрина, CRM, сервис; остаток и цена из Bazon | **полная** [В] | ~20–28 дн. MVP | для товаров Bazon не работают наши приёмка, инвентаризация, ячейки сканером — они живут в Bazon |
| **S2. Приложение — SoT, Bazon — зеркало** | наш WMS главный, Bazon получает изменения | **нереализуемо** [В]: нет списаний и корректировок; уменьшить остаток можно только сделкой; товар — только через поступление | — | фиктивные сделки ради списания искажают учёт и чеки — недопустимо |
| **S3. Разделение по товару** | у каждого товара один владелец: например, б/у и доноры — Bazon, новые импортные (с себестоимостью ввоза) — наш WMS | **полная** (это S1 с флагом на товаре) | S1 + ~2 дня на правила отбора | двойной учёт, если владельца поменять «на лету» — смену владельца делать только операцией с полной сверкой |

**Рекомендация: S1 с механизмом S3** — флаг `stockAuthority` на связи товара. По умолчанию
все импортированные из Bazon товары — `EXTERNAL`; товары, заведённые у нас и не связанные, — по
старым правилам `LOCAL`. Это не навязывает владельцу выбор между системами и не ломает наш WMS
для того, что в Bazon не заведено.

**Решение 2026-12-21:** владелец выбрал Bazon. Все товары, пришедшие из Bazon, — `EXTERNAL`.

### 7.2 Механизм интеграции

| Вариант | Сложность | Надёжность | Масштаб | Сопровождение | Совместимость с кодом |
|---|---|---|---|---|---|
| **A. Синхронные вызовы из server actions** (`createPartOrder` → `saleCreate`) | низкая | **низкая**: заказ зависит от доступности Bazon; таймаут → дубль сделки; нет повторов | плохо | дёшево, пока не сломалось | противоречит паттерну outbox уже в кодовой базе |
| **B. Outbox + задания в БД + опрос, воркер в процессе** | средняя | высокая: транзакционная запись, лизы, повторы, DLQ, сверка | десятки арендаторов и тысячи товаров — с запасом | среднее: всё в одной кодовой базе | **полная**: повторяет `StaffNotificationDelivery`, `MailboxSyncCursor`, цикл из `instrumentation.ts` |
| **C. Брокер (Redis/BullMQ, RabbitMQ) + отдельный воркер** | высокая | высокая | высокая | новый сервис, бэкапы, мониторинг, сеть до Timeweb | Timeweb App Platform — один процесс; новая инфраструктура **не обоснована** объёмом (сотни–тысячи операций в сутки) |
| **D. Отдельный сервис-интеграция** (по образцу `tg-relay` на Railway) | высокая | средняя: ещё одна точка отказа и межсервисная авторизация | высокая | два деплоя, два набора секретов | `tg-relay` существует из-за блокировки, здесь блокировки нет — довода нет |
| **E. iPaaS (n8n, Make)** | низкая на старте | средняя | средняя | данные клиентов уходят третьей стороне; логика вне репозитория и тестов | противоречит модели безопасности (§12) |

**Рекомендация: B.** Объём (каталог в тысячах, заказы в десятках в сутки) далёк от пределов
Postgres как очереди; все нужные примитивы уже написаны и прошли бой.

### 7.3 Получение изменений из Bazon

| Подход | Плюсы | Минусы |
|---|---|---|
| Событийный (вебхуки) | мгновенно | **в API нет** [В] |
| Опрос с применением дельт (`getInventoryChanges` как журнал) | точно повторяет историю | нет сортировки, нет перемещений, время до секунды — пропуски и повторы на границах; ошибка накапливается |
| **Опрос-подсказка + перечитывание абсолютного состояния + сходимость** | устойчив к повторам, пропускам и порядку: каждое применение приводит к значению Bazon | лишние запросы на перечитывание (смягчается `ids` до 100 и `/batch`) |
| Только полная сверка по расписанию | просто | задержка в часы; нагрузка |

**Рекомендация:** подсказки + сходимость, плюс ночная полная сверка как сеть безопасности.

---

## 8. Proposed Integration Architecture

### 8.1 Компоненты

```mermaid
flowchart TB
  subgraph App["Next.js процесс (Timeweb)"]
    direction TB
    SA["Server actions<br/>createPartOrder, cancel, admin"]
    Guard["wms-host: guard владения остатком"]
    subgraph Core["lib/integrations/core (без знания о Bazon)"]
      Jobs["Job queue<br/>claim SKIP LOCKED, backoff, DLQ"]
      Cur["Cursors<br/>лизы, окна, перекрытие"]
      Links["ExternalLink store"]
      Vault["Secret vault<br/>AES-256-GCM"]
      Issues["Issue queue"]
      RL["Rate limiter + circuit breaker"]
    end
    subgraph BZ["lib/integrations/bazon (адаптер)"]
      Auth["Auth: single-flight refresh"]
      Client["HTTP-клиент + типовые парсеры"]
      Streams["Pull streams<br/>products, archive, inventory, movings, sales"]
      Ops["Push ops<br/>ensureContractor, saleCreate, saleCancel"]
      Map["Mappers и правила владения полей"]
    end
    Worker["Integration worker loop<br/>(instrumentation.ts)"]
    Cron["POST /api/internal/integrations/tick<br/>(страховка)"]
    Diag["Диагностика + /admin/integrations"]
  end
  DB[("PostgreSQL<br/>RLS + шов")]
  BazonAPI["Bazon External API v2<br/>geleoteka.baz-on.ru"]
  BazonAuth["Bazon Auth<br/>a.baz-on.ru"]
  SN["staff-notifications<br/>(алерты в Telegram)"]

  SA -->|"тот же tx: заказ + задание"| Jobs
  SA --> Guard
  Worker --> Jobs & Cur
  Cron --> Worker
  Jobs --> Ops
  Cur --> Streams
  Ops & Streams --> Client
  Client --> RL
  Client --> Auth
  Auth --> Vault
  Auth --> BazonAuth
  Client --> BazonAPI
  Streams --> Map --> Links
  Map -->|"recordMovement EXTERNAL_SYNC"| DB
  Core --> DB
  Issues --> SN
  Diag --> Core
```

### 8.2 Размещение кода и границы

```
lib/integrations/
  core/                    # провайдер-нейтрально; НЕ импортирует bazon/, app/*
    jobs.ts                # enqueue (в tx), claim, complete, retry, dead, unknown-outcome
    cursors.ts             # lease, window, advance
    links.ts               # ExternalLink CRUD, authority
    issues.ts              # открыть/закрыть задачу разбора, дедуп по ключу
    vault.ts               # encrypt/decrypt, keyId, ротация
    rate-limit.ts          # token bucket на соединение (в памяти + бюджет тика)
    backoff.ts             # full jitter
    worker.ts              # цикл, heartbeat, бюджет, перебор соединений
    registry.ts            # provider → { streams, ops }
  bazon/
    client.ts              # fetch + таймауты + классификация ошибок
    auth.ts                # login/refresh/revoke, single-flight через lease
    schemas.ts             # ручные парсеры ответов (по образцу lib/settings-validation.ts)
    streams/*.ts           # products, archive, inventory, movings, sales, reconcile
    ops/*.ts               # ensure-contractor, sale-create, sale-cancel
    mappers/*.ts           # product→Part, sale state→PartOrderStatus, …
    index.ts               # регистрирует провайдера в core/registry
app/api/internal/integrations/tick/route.ts         # Bearer, как mail-sync
app/api/internal/integrations/diagnostics/route.ts  # безопасная проекция
app/actions/integrations.ts                          # админ-действия (requirePermission)
app/(admin)/admin/integrations/...                   # подключение, сопоставления, разбор
```

ESLint-границы по образцу `lib/wms`: `lib/integrations/core/**` не импортирует
`lib/integrations/bazon/**` и `app/*`; `lib/integrations/bazon/**` не импортирует `app/*`. Ядро
склада (`lib/wms`) об интеграции **не знает** — guard владения живёт в `lib/wms-host` и в
вызывающих действиях.

### 8.3 Воркер

- **Отдельный цикл** `startIntegrationWorker()` в `instrumentation.ts`, рядом с
  `startTelegramPollWorker`, а не ещё один тик в том же цикле. Причина: тик Bazon может
  длиться до бюджета (20 с), а текущий цикл однопоточен — каждые 2 мин он задерживал бы приём
  Telegram и dispatch уведомлений сотрудникам. Устройство цикла копируется
  (`poll-worker.ts:109-145`): однократный старт, «не имеет права умереть», heartbeat.
- Каденции (по умолчанию, настраиваются на соединение): задания push — каждые 10 с; потоки
  `inventory`, `movings`, `sales` — 120 с; `products`, `archive` — 300 с; полная сверка — раз в
  сутки в 03:30 по поясу арендатора; проверка справочников — раз в сутки.
- Бюджет тика — 20 с и ≤ 40 HTTP-запросов; недоделанное продолжается в следующем тике (курсор
  двигается только по завершённым окнам).
- Каждый тик — по соединениям в статусе, отличном от `OFF/PAUSED`; на соединение берётся лиза
  (`IntegrationCursor.leaseOwner/leaseUntil`), поэтому перекрытие процессов при деплое безопасно.
- Контекст арендатора: сегодня соединение БД несёт `app.tenant_id` установки, и воркер видит
  только её соединения (RLS). Когда P1 переведёт арендатора в контекст запроса, воркер оборачивает
  обработку каждого соединения в `runWithTenant(connection.tenantId, …)` — точка ровно одна
  (`core/worker.ts`).
- Страховка: `POST /api/internal/integrations/tick` с Bearer-секретом (новый
  `INTEGRATIONS_CRON_SECRET`, сравнение `constantTimeSecretEqual` из
  `lib/security/constant-time.ts`), GitHub-cron каждые 5 мин — по образцу `mail-sync-cron.yml`.

### 8.4 Режимы соединения (feature flags)

```mermaid
stateDiagram-v2
  [*] --> OFF
  OFF --> SHADOW: подключить, проверка чтения прошла
  SHADOW --> READ_APPLY: сверка просмотрена, владелец разрешил
  READ_APPLY --> FULL: продажи включены
  SHADOW --> OFF
  READ_APPLY --> PAUSED: кнопка или автопредохранитель
  FULL --> PAUSED: кнопка или автопредохранитель
  PAUSED --> READ_APPLY
  PAUSED --> FULL
  PAUSED --> OFF: отключить (данные и связи сохраняются)
```

| Режим | Чтение Bazon | Запись у нас | Запись в Bazon |
|---|---|---|---|
| `OFF` | нет | нет | нет |
| `SHADOW` | да | только служебные таблицы интеграции (связи-кандидаты, задачи разбора) | нет |
| `READ_APPLY` | да | `Part`, `StockItem` (через журнал) | нет; заказы на товары Bazon ставятся в очередь заданий, но не исполняются |
| `FULL` | да | да | да |
| `PAUSED` | нет | нет | нет; задания копятся |

**С 2026-12-21 режим `FULL` не используется:** записи в Bazon нет, рабочий режим — `READ_APPLY`.
Значение остаётся в перечислении как задел, переход в него из админки скрыт.

Дополнительно на соединении — флаги потоков и операций (`settings.streams.*`,
`settings.ops.*`), чтобы, например, выключить только `saleCancel`. Аварийный выключатель
без деплоя — статус `PAUSED` из админки (срабатывает ≤ 1 тика). Резервный выключатель —
env `INTEGRATIONS_DISABLED=1` (требует передеплоя, см. §2.1).

---

## 9. Bidirectional Synchronization Flows

### 9.1 Первичная загрузка (initial sync)

```mermaid
sequenceDiagram
  autonumber
  actor Admin as Администратор
  participant UI as /admin/integrations/bazon
  participant W as Worker
  participant BZ as Bazon
  participant DB as Postgres
  Admin->>UI: логин/пароль API-пользователя
  UI->>DB: зашифровать и сохранить, mode=OFF
  UI->>W: проверить подключение
  W->>BZ: login → getCompanySettings, getStorages?limit=1
  BZ-->>W: OK (иначе — понятная ошибка, без деталей ответа)
  Admin->>UI: сопоставить склады, выбрать источник сделок
  Admin->>UI: включить SHADOW
  loop keyset по min_id, limit 500, with=chars_full, category_id=1
    W->>BZ: getProducts?min_id=last+1&order_by=id&order=asc
    BZ-->>W: страница товаров
    W->>DB: кандидаты связей + задачи разбора (без записи в Part/StockItem)
  end
  W->>DB: отчёт сверки: совпало / новое / конфликт / дробная цена / неизвестное состояние
  Admin->>UI: просмотреть отчёт, решить конфликты
  Admin->>UI: включить READ_APPLY
  W->>DB: создать/обновить Part, связи EXTERNAL, остатки через журнал
  W->>DB: курсоры потоков = время начала полной выгрузки − перекрытие
```

Правила:

- Перед полной выгрузкой фиксируется `T0` (UTC). Курсоры дельта-потоков стартуют с
  `T0 − 10 мин`: всё, что изменилось во время выгрузки, будет перечитано.
- Существующий тестовый каталог (память проекта: «все товары в магазине — тестовые») **не
  удаляется**: несвязанные `Part` остаются `LOCAL`; что с ними делать — **РЕШЕНИЕ ВЛАДЕЛЬЦА**
  (рекомендация: снять с витрины отдельным действием после включения `READ_APPLY`).
- Контрагенты при первичной загрузке **не импортируются** (§6.4).

### 9.2 Дельта Bazon → приложение: «подсказка → перечитать → сойтись»

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker (тик потока)
  participant C as IntegrationCursor
  participant BZ as Bazon
  participant J as IntegrationJob (PULL)
  participant DB as Part/StockItem
  W->>C: взять лизу потока inventory
  W->>BZ: getInventoryChanges?min_created_at=cursor−overlap&max_created_at=now−lag (offset-пагинация)
  BZ-->>W: changes[] {product_id, storage_id, …}
  W->>J: enqueue refreshProduct(product_id) — слияние по ключу, пока не выполнено
  W->>C: cursor = max_created_at окна (только если окно прочитано целиком)
  Note over W,J: тот же приём для movings (items), sales (items), products (min_updated_at)
  W->>J: claim до 100 refreshProduct
  W->>BZ: getProducts?ids=…(≤100)&with=chars_full
  BZ-->>W: абсолютное состояние
  W->>DB: tx: Part (поля Bazon), для каждого склада Δ = target − current → recordMovement(EXTERNAL_SYNC)
  W->>J: complete
```

| Поток | Метод | Окно | Что даёт |
|---|---|---|---|
| `products` | `getProducts?min_updated_at&order_by=updated_at&order=asc&with=chars_full&category_id=1` | `[cursor−5 мин, now−60 с]` | полное состояние товаров — применяется сразу, без перечитывания |
| `archive` | `getProducts?only_archived=true&min_updated_at` | то же | снятие с витрины |
| `inventory` | `getInventoryChanges?min_created_at&max_created_at` | то же | id товаров → `refreshProduct` |
| `movings` | `getMovings?min_updated_at&with=items` | то же | id товаров в перемещениях (их нет в `inventory`) → `refreshProduct` |
| `sales` | `getSales?source=<наш код>&min_updated_at&with=items` | то же | состояния наших сделок → `PartShipment` |
| `sales_items` | `getSalesItems?min_updated_at&with_removed_items=true` | то же | товары, у которых изменился резерв из-за продаж в Bazon → `refreshProduct` |
| `reconcile` | полный обход `getProducts` по `min_id` | раз в сутки | расхождения → исправление + отчёт |

Перекрытие окон (5 мин) и отставание правой границы (60 с) защищают от точности времени до
секунды, расхождения часов и транзакций Bazon, видимых с задержкой. Повторно прочитанное
безвредно: применение идемпотентно (абсолютное значение, а не дельта). Если страница вернула
`found > offset + limit` и `offset` подходит к 500 000 — окно делится пополам.

### 9.3 Приложение → Bazon: заказ из магазина (MVP-B) — вне текущего объёма

> Снято решением 2026-12-21. Действующий порядок для заказов — §9.6.

```mermaid
sequenceDiagram
  autonumber
  actor Cust as Покупатель
  participant SA as createPartOrder
  participant DB as Postgres
  participant W as Worker
  participant BZ as Bazon
  participant SN as Уведомления сотрудникам
  Cust->>SA: оформить заказ
  SA->>DB: tx: Deal, PartShipment, FOR UPDATE StockItem, проверка доступного
  Note over SA,DB: товар EXTERNAL: не списываем, а RESERVATION<br/>источник bazon-pending:{order}:{part}
  SA->>DB: tx: IntegrationJob ensureContractor → saleCreate (зависимость), idempotencyKey=sale:{orderId}
  SA-->>Cust: заказ принят (как сегодня)
  W->>DB: claim ensureContractor
  W->>BZ: getContractors?phone=… / setContractor
  W->>DB: ExternalLink(CUSTOMER), complete
  W->>DB: claim saleCreate (attempts>0 → сначала сверка)
  W->>BZ: saleCreate(reserve=true, source, source_id=orderId)
  alt 200, reservation.reserved=true
    W->>DB: ExternalLink(PART_ORDER, sale.id), job SUCCEEDED, refreshProduct(ids)
  else 409 нехватка / ручной учёт
    W->>DB: job DEAD, Issue «не удалось зарезервировать»
    W->>SN: событие менеджеру
  else таймаут / 5xx / обрыв
    W->>DB: job UNKNOWN_OUTCOME
    W->>BZ: getSales?source=…&min_created_at=job.createdAt−5мин → найти source_id
    alt найдено
      W->>DB: связать, SUCCEEDED
    else не найдено и прошло ≥ 2 мин
      W->>DB: RETRY (безопасно)
    else неоднозначно (≥2 совпадения)
      W->>DB: Issue, нужен человек
    end
  end
```

Резерв у нас (`RESERVATION`, источник `bazon-pending:<orderId>:<partId>`) закрывает окно
перепродажи между оформлением и созданием сделки. После подтверждения резерва в Bazon
локальный ожидающий резерв снимается (`RELEASE` с тем же источником), а `reserved` приходит из
Bazon при перечитывании (§10.4). Списания у нас при продаже товара `EXTERNAL` нет: остаток
уменьшится, когда менеджер выдаст товар в Bazon, и придёт подсказкой.

### 9.4 Отмена и состояния — вне текущего объёма

- **Мы → Bazon:** отмена заказа → задание `saleCancel` (зависит от успешного `saleCreate`; если
  `saleCreate` ещё не выполнен — задание создания переводится в `CANCELLED`, а локальный резерв
  освобождается). `409` от Bazon (есть оплата, позиции выданы) → задача разбора; наш статус
  остаётся «отменяется», пока человек не решит.
- **Bazon → мы:** поток `sales` → маппинг §6.5. Переход назад по нашему enum (например,
  `COMPLETED → PROCESSING`) не применяется автоматически → задача разбора.

### 9.5 Event-driven против polling — итог

Bazon не даёт событий → для B→A только опрос. Для A→B событийный путь есть **внутри
приложения**: задание создаётся в транзакции бизнес-операции (транзакционный outbox), воркер
забирает его за ≤ 10 с. Если Bazon когда-нибудь добавит вебхуки, они станут ещё одним
источником **подсказок** (`refreshProduct`), не меняя модели сходимости.

### 9.6 Заказ на сайте при ручном оформлении в Bazon (текущий объём, 2026-12-21)

**Почему нельзя оставить как есть.** Сегодня `createPartOrder` сразу списывает остаток
(`consumeStock`, причина `CONSUMPTION`, `app/actions/part-orders.ts:171-185`), а отмена в
`updatePartOrderStatus` (`app/actions/part-order-admin.ts`) остаток не возвращает [В]. Для товара
`EXTERNAL` это ломается дважды:

- следующее применение снимка вернёт наш остаток к значению Bazon, где продажи ещё нет, и деталь
  снова станет доступна второму покупателю;
- когда менеджер внесёт продажу в Bazon, остаток уменьшится ещё раз — двойной учёт.

```mermaid
sequenceDiagram
  autonumber
  actor Cust as Покупатель
  participant SA as createPartOrder
  participant DB as Postgres
  actor Mgr as Менеджер
  participant BZ as Bazon
  participant W as Worker
  Cust->>SA: оформить заказ
  SA->>DB: tx: FOR UPDATE StockItem, доступно = quantity − reserved
  Note over SA,DB: товар EXTERNAL: RESERVATION вместо CONSUMPTION<br/>источник site-order:{order}:{part}
  SA->>DB: событие сотрудникам (как сегодня)
  SA-->>Cust: заказ принят
  Mgr->>BZ: вносит продажу вручную
  W->>BZ: подсказка → перечитать товар
  W->>DB: quantity и reserved из Bazon + активные брони
  alt заказ выполнен
    Mgr->>DB: статус SHIPPED или COMPLETED → RELEASE брони
  else заказ отменён
    Mgr->>DB: статус CANCELLED → RELEASE брони
  end
```

Правила для товаров `EXTERNAL` (товары `LOCAL` работают как сегодня):

1. **Бронь вместо списания.** `recordMovement(RESERVATION)` с источником
   `site-order:{orderId}:{partId}`; снятие — `RELEASE` с тем же источником при переходе заказа в
   `SHIPPED`, `COMPLETED` или `CANCELLED`. Повторы безопасны благодаря существующему уникальному
   индексу журнала. Проверка доступности под `FOR UPDATE` остаётся как есть
   (`part-orders.ts:158-169`).
2. **Окно двойного учёта безопасно.** Пока бронь активна, а продажа уже внесена в Bazon, деталь
   учтена дважды, и витрина показывает **меньше**, чем есть. Перепродажи нет; окно закрывается
   сменой статуса заказа.
3. **Регламент менеджера — подтвердить владельцу (§19.1 п.10).** Сначала внести продажу в Bazon,
   затем перевести заказ на сайте в «Отправлен» или «Выполнен». Если сделать наоборот, деталь до
   ближайшего опроса снова доступна на витрине — окно перепродажи.
4. **Забытые брони.** Сверка выводит брони старше 7 дней (порог настраивается) задачей разбора,
   автоматически их не снимает.
5. **Б/у экземпляры.** Сегодня `syncSoldOutUsedPart` (`lib/parts/sold-out.ts:49`) снимает деталь
   с витрины по нулевому физическому остатку. У товара `EXTERNAL` под бронью физический остаток
   остаётся 1, поэтому видимость считается по **доступному** остатку (`quantity − reserved`) и
   пересчитывается после каждого применения снимка и каждой смены брони. Архив в Bazon имеет
   приоритет. Иначе после отмены заказа б/у деталь не вернулась бы на витрину.
6. **Позже, по желанию владельца:** поле «номер сделки Bazon» в заказе. Приложение находит сделку
   чтением и снимает бронь само [Н: фильтр `getSales` по номеру не проверен].

---

## 10. Conflict Resolution and Consistency Model

### 10.1 Модель согласованности

- **Итоговая согласованность** с ограниченной задержкой (NFR-1, NFR-2) и ежесуточной сверкой.
- **Сильная согласованность внутри приложения**: заказ, резерв и задание пишутся одной
  транзакцией; движение склада и счётчики — атомарно (`recordMovement`).
- **Владение на уровне поля**: у каждого поля ровно одна сторона-источник (§6). Поэтому
  классический конфликт «оба изменили одно поле» возможен только для `Part.name/description`,
  если владелец выберет общий режим, — там правило «последний источник по времени не
  используется; побеждает назначенный владелец поля».

### 10.2 Типы конфликтов и правила

| Конфликт | Пример | Правило |
|---|---|---|
| Поле Bazon изменено у нас | менеджер правит цену товара Bazon в `/admin/parts` | запрещено на входе: поле заблокировано в форме, server action отвергает (guard); правка — в Bazon |
| Остаток изменён у нас | приёмка/инвентаризация/корректировка товара `EXTERNAL` | запрещено guard'ом в `lib/wms-host`; сообщение «остаток ведётся в Bazon» |
| Расхождение остатка | наш журнал ≠ Bazon после сверки | Bazon побеждает; `EXTERNAL_SYNC` движение + запись в отчёт сверки; при |Δ| больше порога — задача разбора |
| Подозрительное изменение | цена упала > 50% или выросла > 300%; > 20% каталога за тик | **карантин**: не применять, задача разбора, при массовом — пауза соединения и алерт (§12.4) |
| Дубль NEW в Bazon | два товара с одним `mfrnumber` | второй не публикуется, задача разбора |
| Сделка изменена в Bazon после создания | менеджер убрал позицию | Bazon — SoT после создания: обновляем состав и сумму заказа у нас, событие сотрудникам |
| Отмена у нас и выдача в Bazon одновременно | — | `saleCancel` → `409` → задача разбора; автоматического выбора нет |
| Связь потеряна | товар Bazon удалён/недоступен (`404`) | связь `ORPHANED`, товар снимается с витрины, задача разбора |

### 10.3 Предотвращение петель синхронизации

1. **Конструктивно:** поле течёт в одну сторону, поэтому изменение, пришедшее из Bazon, не
   может породить задание в Bazon. Мапперы B→A пишут в БД напрямую, не через server actions,
   которые ставят задания A→B.
2. **Происхождение записи:** все записи воркера помечены (`StockMovement.sourceType =
   "bazon"`, `actorUserId = null`, `AuditLog.actorRole = "integration"`). Триггеры A→B
   (этап 4: фото, контрагенты) срабатывают только на изменения с человеческим актором.
3. **Эхо для полей, которые пишем мы (этап 4+):** при отправке сохраняем
   `ExternalLink.lastPushedHash` по нормализованным значениям; при чтении изменение с тем же
   хешем, автором `updated_by = apiUserId` или `source = "api-интеграция"` в
   `getProductFieldLog/PriceLog` считается эхом и не применяется.

### 10.4 Резерв: формула без двойного учёта

Действующая формула (с 2026-12-21, записи в Bazon нет):

```
target.reserved(товар, склад) =
    bazon.by_storages.reserved
  + Σ активные брони site-order:* по этому товару и складу (§9.6)
```

Брони читаются в той же транзакции, что и применение снимка, под `FOR UPDATE` строки
`StockItem`. Поэтому одновременное оформление заказа или снятие брони не теряется.

Формула для отложенного сценария автоматических продаж (§9.3):

```
target.reserved(товар, склад) =
    bazon.by_storages.reserved
  + Σ локальные RESERVATION с источником bazon-pending:*, чьё задание saleCreate
      ещё не подтверждено ИЛИ подтверждено ПОЗЖЕ момента чтения снимка (fetchedAt)
```

Без второго условия существует гонка: снимок прочитан до подтверждения сделки, применён после →
резерв заказа исчез бы на один цикл и товар мог бы уйти второму покупателю. Поэтому снимок
несёт `fetchedAt`, а подтверждение — `confirmedAt`.

### 10.5 Порядок обработки

- **Push:** задания одного агрегата (`aggregateKey`, например `PART_ORDER:<id>`) исполняются
  строго по порядку: захват берёт задание, только если нет более раннего незавершённого с тем же
  ключом; явные зависимости (`dependsOnJobId`: `ensureContractor → saleCreate → saleCancel`).
- **Pull:** порядок не важен благодаря сходимости к абсолютному значению; от «старого снимка
  поверх нового» защищает `ExternalLink.lastAppliedFetchAt` — снимок старше не применяется.

### 10.6 Гонки и конкурентные обновления

| Гонка | Защита |
|---|---|
| Два процесса воркера (перекрытие при деплое) | лизы на курсорах и заданиях, `FOR UPDATE SKIP LOCKED` |
| Два обновления токена | single-flight через лизу на соединении (§12.1) |
| Покупка у нас и продажа в Bazon последней штуки | окно ≤ интервала опроса; менеджер видит нехватку при внесении продажи в Bazon и связывается с покупателем; опционально — синхронное перечитывание товара перед оформлением (таймаут 2 с, при ошибке — по зеркалу) |
| Две покупки у нас одного товара | `FOR UPDATE` по `StockItem` (уже есть, `part-orders.ts:158-169`) + локальный резерв |
| Сверка и применение снимка одновременно | лиза на потоке `reconcile` и проверка `lastAppliedFetchAt` |

---

## 11. Database and API Changes

### 11.1 Новые таблицы (все TENANT, под RLS, в классификации)

Набор сознательно минимальный: пять таблиц покрывают соединение, связи, очередь, курсоры и
разбор. Отдельные таблицы под «входящие события» и «телеметрию вызовов» не вводятся: событий
нет, а история заданий и счётчики курсоров дают достаточно данных (§14).

```mermaid
erDiagram
  IntegrationConnection ||--o{ ExternalLink : has
  IntegrationConnection ||--o{ IntegrationJob : has
  IntegrationConnection ||--o{ IntegrationCursor : has
  IntegrationConnection ||--o{ IntegrationIssue : has
  IntegrationJob }o--o| IntegrationJob : dependsOn
  ExternalLink }o--|| Part : "localId (PART)"
  ExternalLink }o--|| Warehouse : "localId (WAREHOUSE)"
  ExternalLink }o--|| User : "localId (CUSTOMER)"
  ExternalLink }o--|| PartShipment : "localId (PART_ORDER)"
```

Эскиз Prisma (имена и типы окончательно — в PR-1):

```prisma
enum IntegrationProvider { BAZON }
enum IntegrationMode { OFF SHADOW READ_APPLY FULL PAUSED }
enum IntegrationJobStatus { PENDING PROCESSING RETRY UNKNOWN_OUTCOME SUCCEEDED DEAD CANCELLED }
enum ExternalLinkState { CANDIDATE ACTIVE CONFLICT ORPHANED UNLINKED }
enum StockAuthority { LOCAL EXTERNAL }

model IntegrationConnection {
  tenantId          String
  id                String              @id @default(cuid())
  provider          IntegrationProvider
  mode              IntegrationMode     @default(OFF)
  baseUrl           String              // проверяется по allowlist https://*.baz-on.ru
  /// Учётные данные и токены — шифротекст "v<keyId>:<iv>:<tag>:<data>" (§12.1).
  credentialsEnc    String?
  accessTokenEnc    String?
  refreshTokenEnc   String?
  accessExpiresAt   DateTime?
  tokenGeneration   Int                 @default(0)
  authLeaseOwner    String?
  authLeaseUntil    DateTime?
  lastLoginAt       DateTime?           // защита от частых login (брутфорс-защита Bazon)
  externalApiUserId String?             // для подавления эха
  settings          Json                @default("{}") // склады, источник сделок, флаги потоков/операций, пороги
  circuitOpenUntil  DateTime?
  lastHealthyAt     DateTime?
  lastErrorCode     String?
  createdAt         DateTime            @default(now())
  updatedAt         DateTime            @updatedAt
  @@unique([tenantId, provider])
  @@index([tenantId])
}

model ExternalLink {
  tenantId          String
  id                String            @id @default(cuid())
  connectionId      String
  entityType        String            // WAREHOUSE | PART | PARTNAME | CUSTOMER | PART_ORDER
  localId           String
  externalId        String
  externalNumber    String?           // человекочитаемый номер (сделка)
  state             ExternalLinkState @default(ACTIVE)
  stockAuthority    StockAuthority?   // только для PART
  lastAppliedFetchAt DateTime?
  lastPushedHash    String?
  lastPulledHash    String?
  createdAt         DateTime          @default(now())
  updatedAt         DateTime          @updatedAt
  @@unique([connectionId, entityType, externalId])
  @@unique([connectionId, entityType, localId])
  @@index([tenantId])
}

model IntegrationJob {
  tenantId        String
  id              String               @id @default(cuid())
  connectionId    String
  direction       String               // PUSH | PULL
  operation       String               // ensureContractor | saleCreate | saleCancel | refreshProduct | …
  aggregateKey    String               // PART_ORDER:<id>, PRODUCT:<externalId>
  idempotencyKey  String
  payload         Json                 // только идентификаторы и неперсональные поля
  status          IntegrationJobStatus @default(PENDING)
  attempts        Int                  @default(0)
  nextAttemptAt   DateTime             @default(now())
  leaseOwner      String?
  leaseUntil      DateTime?
  dependsOnJobId  String?
  externalRef     String?              // id созданного объекта Bazon
  lastErrorCode   String?              // класс ошибки, без сырого текста ответа
  lastHttpStatus  Int?
  createdAt       DateTime             @default(now())
  completedAt     DateTime?
  @@unique([connectionId, idempotencyKey])
  @@index([connectionId, status, nextAttemptAt])
  @@index([connectionId, aggregateKey, createdAt])
  @@index([tenantId])
}

model IntegrationCursor {
  tenantId      String
  id            String    @id @default(cuid())
  connectionId  String
  stream        String    // products | archive | inventory | movings | sales | sales_items | reconcile | dictionaries
  position      String?   // ISO UTC или min_id — по виду потока
  lastWindowEnd DateTime?
  lastSuccessAt DateTime?
  lastErrorCode String?
  itemsLastRun  Int       @default(0)
  leaseOwner    String?
  leaseUntil    DateTime?
  updatedAt     DateTime  @updatedAt
  @@unique([connectionId, stream])
  @@index([tenantId])
}

model IntegrationIssue {
  tenantId     String
  id           String    @id @default(cuid())
  connectionId String
  kind         String    // PRICE_FRACTIONAL | PRICE_SPIKE | DUPLICATE_NEW | UNKNOWN_CONDITION | RESERVE_FAILED | UNKNOWN_OUTCOME | CANCEL_REJECTED | STOCK_DRIFT | UNMAPPED_STORAGE | CONTRACTOR_AMBIGUOUS | …
  dedupeKey    String
  entityType   String?
  localId      String?
  externalId   String?
  jobId        String?
  details      Json      @default("{}") // без ПДн
  openedAt     DateTime  @default(now())
  resolvedAt   DateTime?
  resolvedById String?
  resolution   String?
  @@unique([connectionId, dedupeKey])
  @@index([connectionId, resolvedAt, openedAt])
  @@index([tenantId])
}
```

Сырые SQL-части миграции (Prisma их не выражает; документировать в schema.prisma комментарием,
как сделано для `Part_article_new_uq`):

- политики RLS `tenant_isolation` с FORCE на всех пяти таблицах — генерировать тем же способом,
  что `20260902100000_row_level_security`;
- составные внешние ключи `(connectionId, tenantId)` → `IntegrationConnection(id, tenantId)` по
  образцу `20260902040000_tenant_id_on_children`;
- частичный уникальный индекс для слияния PULL-заданий:
  `UNIQUE (connectionId, idempotencyKey) WHERE status IN ('PENDING','RETRY')` — вместо полного
  уникального индекса для PULL (для PUSH уникальность полная: повтор операции никогда не
  создаёт второе задание).

`tenantId` в новых таблицах — **обязательный** (без фазы expand: таблицы новые).

### 11.2 Изменения существующей схемы

| Изменение | Зачем | Совместимость |
|---|---|---|
| `enum StockMovementReason` + `EXTERNAL_SYNC` | движения сходимости с Bazon отличимы в отчётах и журнале | аддитивно; требует правки `lib/wms/internal/counters.ts` (дельты: подписанная, как `ADJUSTMENT`), подписей в 4 местах (`StockHistory`, `WarehouseMovementsFeed`, отчёт движений, `lib/warehouse/movement-csv.ts`) — те же файлы, что PR #185 |
| `lib/tenant/model-classification.ts` + 5 моделей `T(...)` | сторож классификации | обязательно, иначе тесты падают |
| Ничего на `Part` | владение остатком хранится в `ExternalLink.stockAuthority`, чтобы ядро магазина не знало об интеграциях | — |

### 11.3 Изменения API и контрактов приложения

Публичных API-контрактов нет и не появляется (входящих вебхуков нет).

| Новое | Тип | Доступ |
|---|---|---|
| `POST /api/internal/integrations/tick` | внутренний роут, страховка цикла | Bearer `INTEGRATIONS_CRON_SECRET` (constant-time), 503 без секрета; ответ — только счётчики |
| `POST /api/internal/integrations/diagnostics` | диагностика | тот же секрет; без токенов, ПДн и сырых ошибок |
| `app/actions/integrations.ts` | server actions: сохранить учётные данные, проверить подключение, режим, сопоставить склады, ресинхронизация, разрешить задачу, повторить/отменить задание, связать вручную | `requirePermission("integrations.manage")`; разбор задач — `parts.manage` |
| `lib/permissions.ts` + `"integrations.manage"` | новое разрешение; по умолчанию только ADMIN | расширяет каталог из 14 |
| `lib/audit.ts` + действия `integration.connect`, `.credentials_update`, `.mode_change`, `.mapping_change`, `.resync`, `.issue_resolve`, `.job_retry`, `.job_cancel`, `.link_manual`, `.unlink` | аудит | аддитивно |
| `lib/staff-notifications/types.ts` + `INTEGRATION_DEGRADED`, `INTEGRATION_ORDER_NEEDS_ATTENTION` | алерты | аддитивно; маршрутизация по разрешению |
| Изменённые действия: `createPartOrder`, отмена заказа (`app/actions/part-order-admin.ts` `updatePartOrderStatus`), `createPart/updatePart`, приёмка/корректировка/инвентаризация, импорт CSV | guard владения + постановка заданий | поведение для товаров `LOCAL` не меняется |
| `instrumentation.ts` | старт `startIntegrationWorker` | без соединений воркер простаивает |

Новые env: `INTEGRATION_SECRETS_KEY` (32 байта base64, ключ шифрования), необязательный
`INTEGRATION_SECRETS_KEY_PREVIOUS` (ротация), `INTEGRATIONS_CRON_SECRET`,
`INTEGRATIONS_DISABLED` (аварийный). Менять **одним PATCH** (каждый PATCH передеплоит
приложение — правило проекта).

---

## 12. Security and Threat Model

### 12.1 Учётные данные и токены

| Требование | Решение |
|---|---|
| Хранение | логин и пароль API-пользователя, AT и RT — **AES-256-GCM** с ключом из `INTEGRATION_SECRETS_KEY`; формат `v<keyId>:<iv>:<tag>:<ciphertext>`; AAD = `tenantId:connectionId:field` (шифротекст нельзя пересадить в чужую строку) |
| Почему не `Setting` | там открытый текст и кэш без арендатора (§2.6); RT ротируется и всё равно обязан жить в БД |
| Почему не только env | env — на установку, а не на арендатора (противоречит платформенному правилу «ключи — данные арендатора»); RT в env не сохранить |
| Ввод | форма только на запись: значения никогда не отдаются обратно в UI, показывается «задано / не задано» и дата смены |
| Использование | расшифровка только в `bazon/auth.ts` на время запроса; в логах, исключениях, ответах роутов, `payload` заданий и `details` задач — никогда |
| Обновление AT | превентивно на 80% TTL; single-flight: лиза `authLeaseOwner/Until` на соединении (UPDATE … WHERE lease истекла RETURNING) → победитель делает refresh и сохраняет новую пару с `tokenGeneration+1` одним UPDATE; остальные ждут новое поколение; AT предыдущего поколения валиден до TTL, поэтому идущие запросы не падают |
| RT потерян (refresh в Bazon прошёл, процесс умер до записи) | следующий refresh → `403` → **login**, не чаще одного раза в 10 мин (`lastLoginAt`); при `401/429` login → circuit breaker 30 мин + алерт |
| Ротация пароля | новый пароль в форме → login → при успехе старый RT аннулирован самим Bazon; аудит `integration.credentials_update` |
| Ротация ключа шифрования | новый ключ → `INTEGRATION_SECRETS_KEY`, прежний → `..._PREVIOUS`; фоновое перешифрование; затем удалить прежний |
| Выключение | «Отключить» = `POST /revoke/user/logout` + стирание токенов; учётные данные — по отдельной кнопке |
| Разные окружения | **у разработки и прода — разные API-пользователи Bazon** (иначе login одного аннулирует RT другого); в dev по умолчанию `mode=OFF` |

### 12.2 Наименьшие привилегии

- **С 2026-12-21:** интеграции нужны **только права чтения**: товары, остатки, склады, журнал
  движения, перемещения, позиции сделок (для подсказок), справочники. Ни создания, ни
  редактирования. При утечке токена злоумышленник сможет только читать, но не менять учёт.
- *Прежний вариант для автоматизации продаж (задел):* отдельный пользователь (например,
  `c1_geleoteka_site`) только с правами: просмотр
  товаров и справочников, создание и редактирование контрагентов, создание, резерв и отмена
  сделок. **Без**: приёма и возврата оплаты, управления ценами, просмотра себестоимости (`with=cost`
  не запрашиваем), поступлений. Права расширяются по этапам (§16). Точный набор прав в Bazon не
  описан в спецификации [Н] — согласовать с владельцем аккаунта.
- **В приложении:** `integrations.manage` только у ADMIN; разбор задач — `parts.manage`;
  воркер — системный актор без сессии.

### 12.3 Изоляция арендаторов

- Все новые таблицы — TENANT, `tenantId NOT NULL`, RLS с FORCE, составные ключи на соединение;
  проверка добавляется в `tests/tenant/rls-policies.test.ts` и
  `tests/tenant/isolation.integration.test.ts`.
- Воркер обрабатывает соединение строго в контексте его арендатора (§8.3).
- Данные одного арендатора **не пишутся в GLOBAL-таблицы** (`PartReference`, справочник
  моделей) автоматически; только связывание с существующими строками.
- Идемпотентные ключи и `source` в Bazon содержат код коннектора арендатора — сделки двух
  арендаторов в общем (гипотетически) аккаунте Bazon не перепутаются.

### 12.4 Модель угроз (STRIDE)

| Угроза | Сценарий | Меры |
|---|---|---|
| **S**poofing | подделка ответа Bazon (MITM, DNS) | только `https`, проверка сертификата Node по умолчанию, `baseUrl` из allowlist (`*.baz-on.ru`), без редиректов на чужой хост (`redirect: "error"`) |
| **T**ampering | изменение данных в Bazon злоумышленником или ошибкой (цена 1 ₽, массовый архив) | карантин аномалий (§10.2), предохранитель массовых изменений → `PAUSED`, ночная сверка с отчётом, цены сделки — по Bazon, а не из нашего кэша |
| **T**ampering | подмена задания в БД для создания чужой сделки | запись в `IntegrationJob` — только из server actions и воркера; `payload` содержит только id, данные перечитываются из БД при исполнении |
| **R**epudiation | «кто включил, кто отменил» | `AuditLog` на все действия администратора; задания и задачи хранят историю; в Bazon сделки помечены `source/source_id` |
| **I**nformation disclosure | утечка токенов/ПДн в логи | логирование только кодов ошибок и id; явный запрет `console.log(payload)` (анти-образец `lib/splus.ts`); роуты отдают счётчики; тест-сторож на отсутствие токена/телефона в выводе логгера |
| **I**nformation disclosure | Bazon отдаёт лишнее (себестоимость) | не запрашивать `with=cost`; API-пользователь без права видеть себестоимость |
| **D**enial of service | Bazon медленный/недоступен → наш процесс зависает | таймауты (чтение 10 с, запись 20 с), бюджет тика, отдельный цикл, circuit breaker; заказы принимаются независимо |
| **D**enial of service | мы перегружаем Bazon | ограничитель 2 запр/с, пакетирование, адаптация на `429`/`5xx` |
| **E**levation of privilege | менеджер включает интеграцию или меняет сопоставление складов | отдельное разрешение `integrations.manage` |
| **E**levation of privilege | XSS/инъекция через тексты Bazon на витрине | тексты сохраняются как plain text, React экранирует; JSON-LD уже экранирует `<` (`lib/seo-jsonld.ts:17-18`); URL фото — только `https` и allowlist |
| Компрометация приложения | у злоумышленника токен Bazon | минимальные права API-пользователя (нет оплат и возвратов), ревокация из админки, мониторинг `getOperations` по нашему пользователю (позже) |
| Компрометация Bazon | см. Tampering | ограничение последствий: наша сторона только читает каталог и не исполняет команды из Bazon; деньги и ПДн клиентов из Bazon не импортируются в MVP |

### 12.5 Валидация данных

- **Входящие:** ручные парсеры на каждую используемую схему (`bazon/schemas.ts`) — тип, длина
  строк (обрезка с отметкой), числа конечные и неотрицательные, перечисления — по белому списку,
  неизвестное значение → задача разбора, а не исключение на весь поток. Вызовы `/batch` и
  `items_errors` разбираются поштучно.
- **Исходящие:** длины по спецификации (`name ≤255`, `comment ≤1000`, `source ≤100`, `source_id
  ≤100`), телефон в нормализованном формате, суммы с двумя знаками; тело ≤5 МиБ.
- Защита от replay/подлинность вебхуков — **неприменимо** (вебхуков нет; модель pull). Если
  появятся: HMAC + метка времени ±5 мин + дедуп по id события, и событие — только подсказка.

### 12.6 Персональные данные (152-ФЗ) — **владелец разрешил 2026-12-21; в текущем объёме не передаются**

В текущем объёме ПДн покупателей в Bazon не уходят. Текст ниже относится к автоматизации продаж,
если её включат позже.

Передача имени, телефона и email покупателя в Bazon — передача ПДн обработчику. Минимизация в
плане: только покупатели товаров Bazon, только при оформлении заказа, без массовой выгрузки CRM;
в `source_data`, комментариях и `payload` заданий — без ПДн. Нужно подтвердить основание
(исполнение договора купли-продажи) и договор/поручение на обработку с Bazon, а также порядок
обезличивания контрагента при удалении клиента у нас.

### 12.7 Audit trail

| Что | Где |
|---|---|
| Действия администратора | `AuditLog` (новые `integration.*`) |
| Каждая операция в Bazon | `IntegrationJob` (операция, статус, попытки, `externalRef`, код ошибки), хранение 180 дней |
| Изменения остатка | `StockMovement` с `EXTERNAL_SYNC` и источником `bazon:…` |
| Расхождения и решения | `IntegrationIssue` (кто и как решил) |
| Сторона Bazon | `source/source_id` сделок, журнал `getOperations` |

---

## 13. Failure Handling and Recovery

### 13.1 Классификация ошибок

| Ответ | Класс | Действие |
|---|---|---|
| сеть, таймаут на **чтении** | транзиентная | RETRY с backoff |
| сеть, таймаут на **неидемпотентной записи** (`saleCreate`, `setContractor` без id) | неизвестный исход | `UNKNOWN_OUTCOME` → сверка → SUCCEEDED / RETRY / задача разбора |
| `401` | токен | refresh → один повтор; повторный `401` → login (с ограничением) |
| `403` | права/биллинг | DEAD + задача разбора + алерт (повтор бессмыслен) |
| `404` | нет объекта | DEAD (PUSH) / связь `ORPHANED` (PULL) |
| `409` статус/резерв/ручной учёт | бизнес-отказ | DEAD + задача разбора; «ручной учёт» → пауза продаж на соединении |
| `409 PAYMENT_ALREADY_EXISTS` | уже сделано | SUCCEEDED (идемпотентный успех) |
| `409 SALE_PAID_MISMATCH` | гонка CAS | перечитать `paid` → повтор |
| `409` документ заблокирован (`isDocumentLocked`) | транзиентная | RETRY |
| `413`, `422` | ошибка нашей стороны | DEAD + задача разбора + алерт (баг маппера) |
| `429` | лимит | RETRY с `Retry-After` (если есть) или backoff; снизить скорость соединения |
| `5xx` | транзиентная | RETRY; серия → circuit breaker |
| HTTP 200 с `items_errors` / ошибкой в `/batch` | частичный успех | успешные части применяются, неуспешные — задача разбора |

### 13.2 Повторы, backoff, jitter, DLQ

- Задержка: **full jitter** `delay = random(0, min(cap, base · 2^attempt))`, `base = 15 с` для
  PUSH, `30 с` для PULL, `cap = 1 ч`; `MAX_ATTEMPTS = 10` (как `STAFF_DELIVERY_MAX_ATTEMPTS`).
- **DLQ** — статус `DEAD` + открытая задача разбора. Повторная обработка — кнопка «Повторить»
  (сбрасывает `attempts`, `nextAttemptAt=now`, аудит) или «Отменить» (CANCELLED + компенсация:
  например, освобождение локального резерва).
- Истёкшая лиза у `PROCESSING` → задание снова доступно; если попытки исчерпаны — `DEAD` с
  кодом `LEASE_EXPIRED_MAX_ATTEMPTS` (поведение диспетчера уведомлений).
- `UNKNOWN_OUTCOME` **никогда** не повторяется без сверки.

### 13.3 Circuit breaker

Пять подряд транзиентных отказов или три `401` после login → `circuitOpenUntil = now + 5 мин`
(далее ×2 до 30 мин); в это время запросов к Bazon нет, задания не захватываются, алерт
`INTEGRATION_DEGRADED`. Полуоткрытое состояние — один проверочный `getStorages?limit=1`.

### 13.4 Частичные сбои и недоступность

| Сценарий | Поведение | Восстановление |
|---|---|---|
| Bazon недоступен часы | сайт и CRM работают; заказы принимаются (резерв у нас), задания копятся; витрина показывает «наличие уточняется», если зеркало старше порога (по умолчанию 30 мин) — **РЕШЕНИЕ ВЛАДЕЛЬЦА** о тексте и пороге | после восстановления — задания по порядку, потоки догоняют от курсоров (перекрытие), внеплановая сверка |
| Наша БД недоступна | ничего не пишется, цикл переживает (как сегодня) | курсоры не двигались — повторное чтение окон |
| Процесс умер посреди задания | лиза истекает | повтор; неидемпотентное — через сверку |
| Bazon принял сделку, мы не записали связь | при повторе сверка по `source_id` находит сделку | связывание без дубля |
| Bazon в «ручном учёте» | все продажи → 409 | пауза продаж, алерт; чтение работает |
| Ошибка маппера на одном товаре | товар → задача разбора | поток не останавливается |

### 13.5 Сверка и ресинхронизация

- **Автоматическая:** ночью полный обход товаров (`getProducts` keyset, `with=chars_full`):
  отсутствующие у нас → создать (в `READ_APPLY`), расхождения полей и остатков → применить и
  записать в отчёт, у нас есть, в Bazon нет и не в архиве → `ORPHANED`. Сделки: все незакрытые
  `PartShipment` со связью → `getSales?ids=` → сверка состояния и оплаты. Задания
  `PENDING > 1 ч` и `UNKNOWN_OUTCOME` → алерт.
- **Ручная:** «Перечитать товар», «Перечитать заказ», «Полная ресинхронизация каталога»
  (ставит задание `reconcile` с приоритетом), «Сбросить курсор потока на дату» — всё под
  `integrations.manage` с аудитом.
- Отчёт сверки хранится как задачи разбора (`STOCK_DRIFT` и т.д.) + сводка последнего прогона в
  курсоре `reconcile`.

### 13.6 Соблюдение лимитов

Лимиты не опубликованы [В] → консервативно: token bucket 2 запр/с (всплеск 4), один
одновременный запрос на соединение, ≤ 40 запросов за тик; `ids` до 100 и `/batch` до 100
GET-вызовов вместо поштучных; login не чаще 1 раза в 10 мин. На `429` скорость соединения
временно делится на 2. Запросить у Bazon реальные лимиты через форму обратной связи (§19).

---

## 14. Observability and Monitoring

### 14.1 Метрики (из таблиц, без внешнего APM)

| Метрика | Источник | Порог алерта |
|---|---|---|
| Отставание потока (`now − lastWindowEnd`) | `IntegrationCursor` | > 15 мин (рабочие часы) |
| Время с последнего успешного тика соединения | `IntegrationConnection.lastHealthyAt` | > 10 мин |
| Задания по статусам; возраст старейшего `PENDING` | `IntegrationJob` | `PENDING` > 5 мин при `FULL`; любое `DEAD`; любое `UNKNOWN_OUTCOME` > 10 мин |
| Открытые задачи разбора по видам | `IntegrationIssue` | рост > N за сутки |
| Ошибки по классам и HTTP-статусам | `IntegrationJob.lastErrorCode/lastHttpStatus` | доля 5xx > 20% за час |
| Состояние токена | `accessExpiresAt`, `lastLoginAt`, `circuitOpenUntil` | открыт breaker; > 2 login за сутки |
| Расхождения сверки | задачи `STOCK_DRIFT` | любое после стабилизации |
| Heartbeat цикла | память процесса, как у `readBackgroundWorkerHeartbeat` | нет итераций > 2 мин |

### 14.2 Логи

Структурированные `console.error/info` с префиксом `integration.bazon.*`: `{connection,
stream|operation, outcome, httpStatus, errorCode, durationMs, count}`. **Никогда:** токены,
пароли, телефоны, email, имена, тела ответов. Повторяющаяся ошибка с тем же кодом — не чаще
раза в 5 мин (как `FAILURE_DIAGNOSTIC_WINDOW_MS` в цикле Telegram).

### 14.3 Интерфейсы

- `/admin/integrations/bazon` — режим, здоровье, отставание потоков, очередь заданий, кнопки
  паузы/ресинхронизации; `/admin/integrations/bazon/issues` — разбор.
- В карточке товара — плашка «Ведётся в Bazon», ссылка на товар в Bazon, время последней
  синхронизации, заблокированные поля.
- В заказе — номер сделки Bazon и её состояние.
- Алерты — через существующий конвейер уведомлений сотрудникам (Telegram через прокси) новыми
  типами событий `INTEGRATION_DEGRADED` и `INTEGRATION_ORDER_NEEDS_ATTENTION`; дедуп по
  `dedupeKey` уже встроен.
- Диагностика для операторов — `POST /api/internal/integrations/diagnostics` (по образцу
  `/api/internal/staff-notifications/diagnostics`).

---

## 15. Testing Strategy

Правило проекта: зелёная сборка — ещё не работающий сайт, проверка в браузере обязательна
перед «готово»; сторожа проверяются мутантом (память проекта).

| Уровень | Что | Как |
|---|---|---|
| Unit | мапперы товара и состояний сделки, нормализация артикула и телефона, формула резерва (§10.4), backoff, классификатор ошибок, парсеры ответов, шифрование (AAD, неверный ключ) | vitest, фейковые часы |
| Контрактные | парсеры против спецификации: фикстуры генерируются из примеров и схем `external-api-v2.json`, зафиксированной в репозитории (PR-0); тест падает, если спецификация обновлена, а парсер — нет | vitest |
| Интеграционные на живом Postgres | захват заданий двумя «воркерами» (`SKIP LOCKED`), слияние PULL-заданий, порядок по `aggregateKey`, идемпотентное применение снимка, `EXTERNAL_SYNC` и Σ ячеек, guard владения, RLS и шов на новых таблицах (чужой арендатор не видит задания и связи) | `TEST_DATABASE_URL`, как `tests/tenant/isolation.integration.test.ts` |
| Фейковый Bazon | in-process HTTP-заглушка со сценариями: истечение AT, refresh → 403 → login, 429, 5xx серии, таймаут после фактического создания сделки, частичные `items_errors`, `/batch` с ошибкой элемента, пагинация на границе окна, повтор записей в перекрытии, «ручной учёт» → 409, расхождение часов | vitest |
| Сторожа | (1) ни одна запись в `StockItem` для товара `EXTERNAL` не проходит мимо `EXTERNAL_SYNC`; (2) лог-вывод интеграции не содержит токенов и телефонов; (3) новые модели классифицированы; (4) действия интеграции используют `requirePermission` | каждый — с проверкой мутантом |
| Теневой прогон | `SHADOW` на боевом Bazon (только чтение) ≥ 3 суток: отчёт расхождений, отставание, число запросов | прод, режим `SHADOW` |
| E2E в браузере | витрина показывает товар Bazon с остатком; заказ → резерв в Bazon → статус возвращается; отмена; пауза → витрина «наличие уточняется» | Claude in Chrome / Playwright на прод после включения |
| Запрет | реальные оплаты и возвраты в тестах — **никогда** (скилл Bazon); проверка `saleCreate` на боевой компании — только с тестовым контрагентом и с последующей `saleCancel`, по согласованию с владельцем (песочницы нет, §19) | — |

---

## 16. Implementation Roadmap

```mermaid
flowchart LR
  subgraph S0["Этап 0 — решения и подготовка"]
    D["Решения владельца §19<br/>API-пользователь Bazon<br/>лимиты от Bazon"]
    PR0["PR-0 спецификация в репо"]
  end
  subgraph S1["Этап 1 — фундамент"]
    PR1["PR-1 схема"]
    PR2["PR-2 vault, connection, права, аудит"]
    PR3["PR-3 клиент и auth"]
    PR4["PR-4 очередь и воркер"]
  end
  subgraph S2["Этап 2 — MVP-A чтение"]
    PR5["PR-5 каталог SHADOW"]
    PR6["PR-6 применение + guard"]
  end
  subgraph S3["Этап 3 — заказы сайта и эксплуатация"]
    PR7["PR-7 бронь заказов сайта"]
    PR8["PR-8 сверка, алерты, панель"]
  end
  subgraph S4["Этап 4+ — расширения, вне объёма"]
    PR9["фото и наши поля A→B"]
    PR10["детали заказ-нарядов через сделки"]
    PR11["продажи Bazon в CRM"]
    PR12["оплаты/чеки — вместе с M4"]
  end
  S0 --> S1 --> S2 --> S3 --> S4
```

| Этап | Цель | Результат для бизнеса | Критерий перехода |
|---|---|---|---|
| 0 | закрыть развилки, получить доступы | — | вопросы 1, 2, 6 §19.1 закрыты 2026-12-21; осталось: API-пользователь только на чтение, регламент менеджера (п.10), тестовый каталог (п.3) |
| 1 | фундамент без видимых изменений | — | подключение проверено из админки, воркер крутится вхолостую, все тесты зелёные |
| 2 (MVP-A) | каталог и остатки Bazon на витрине | реальные запчасти продаются с сайта с верным наличием | ≥ 3 суток `SHADOW` без необъяснённых расхождений → `READ_APPLY` |
| 3 | бронь заказов сайта, сверка, алерты | витрина не продаёт деталь, которую уже заказали, но ещё не провели в Bazon | ≥ 2 недели `READ_APPLY` без перепродаж и без забытых броней |
| 4+ | расширения по решениям владельца | — | — |

Границы MVP (с 2026-12-21): **входит** — товары категории «запчасти», остатки по сопоставленным
складам, цена, состояние, фото-ссылки, архив; локальная бронь заказов сайта; разбор и сверка.
**Не входит** — любая запись в Bazon (сделки, резервы, отмены, контрагенты, фото, тексты); колёса,
шины, услуги; поступления; оплаты; детали в заказ-нарядах; импорт продаж Bazon в CRM; доноры
как сущность.

---

## 17. PR Breakdown and Dependencies

```mermaid
flowchart TD
  PR196["PR 196 цены parts.ts"]:::open
  PR198["PR 198 гонка телефона"]:::open
  PR192["PR 192 импорт и экспорт"]:::open
  PR185["PR 185 подписи причин, конфликт"]:::open
  PR0["PR-0 docs + спецификация"]
  PR1["PR-1 схема + RLS + классификация"]
  PR2["PR-2 vault + connection + permission + audit"]
  PR2a["PR-2a кэш getSetting по арендатору"]
  PR3["PR-3 Bazon client + auth"]
  PR4["PR-4 job queue + worker + cron-роут"]
  PR5["PR-5 каталог SHADOW + сопоставление складов"]
  PR6["PR-6 READ_APPLY + EXTERNAL_SYNC + guard"]
  PR7["PR-7 бронь заказов сайта"]
  PR8["PR-8 сверка + алерты + панель"]
  PR0 --> PR1 --> PR2 --> PR3 --> PR4 --> PR5 --> PR6 --> PR7 --> PR8
  PR6 --> PR8
  PR196 --> PR6
  PR192 --> PR6
  PR185 -. перебазировать или закрыть .-> PR6
  PR198 --> PR7
  PR2a -. независим .-> PR2
  classDef open fill:#555,color:#fff
```

| PR | Цель и задачи | Файлы и модули | Схема / API | Зависит от | Приёмка | Тесты | Риски | Объём | Откат |
|---|---|---|---|---|---|---|---|---|---|
| **PR-0** | зафиксировать спецификацию и план | `docs/integrations/bazon-integration-plan.md`, `docs/integrations/bazon/spec/{auth.json,external-api-v2.json}` (копия скилла, секретов нет — проверено) | — | — | документ принят | — | — | XS | revert |
| **PR-1** | пять таблиц, enum'ы, RLS, составные ключи, классификация | `prisma/schema.prisma`, миграция `…_integrations_core`, `lib/tenant/model-classification.ts` | +5 таблиц, +5 enum | PR-0 | миграция прогнана на копии боевой схемы; RLS-тест и классификация зелёные | `rls-policies`, `classification`, `tenant-column`, изоляция | ошибка в SQL политик | S (1–2 дн.) | таблицы пустые и не используются; откат — следующей миграцией `DROP` |
| **PR-2** | шифрование, хранилище соединения, разрешение `integrations.manage`, аудит, страница подключения в режиме `OFF` | `lib/integrations/core/{vault,links}.ts`, `lib/permissions.ts`, `lib/audit.ts`, `app/actions/integrations.ts`, `app/(admin)/admin/integrations/bazon/page.tsx`, `lib/admin-nav.ts` | env `INTEGRATION_SECRETS_KEY` | PR-1 | секрет сохраняется зашифрованным, не читается из UI; аудит пишется | vault (AAD, неверный ключ, ротация), права, сторож логов | потеря ключа = повторный ввод учётных данных (данные бизнеса не теряются) | M (1–2 дн.) | скрыть пункт меню; данные инертны |
| **PR-2a** | ключ кэша `getSetting` = арендатор + ключ | `lib/settings.ts` | — | — | тест: два арендатора не видят значения друг друга | unit + мутант | минимальный | XS | revert |
| **PR-3** | HTTP-клиент, auth single-flight, парсеры, ограничитель, классификатор ошибок; кнопка «Проверить подключение» (только чтение) | `lib/integrations/bazon/{client,auth,schemas}.ts`, `core/{rate-limit,backoff}.ts` | — | PR-2 | проверка проходит на боевом Bazon (`getCompanySettings`, `getStorages?limit=1`); токены в БД зашифрованы | контрактные, фейковый Bazon (refresh/login/429/таймаут) | неизвестные права/лимиты | M (2–3 дн.) | режим `OFF` |
| **PR-4** | очередь заданий, курсоры, цикл воркера, cron-роут и workflow, диагностика | `core/{jobs,cursors,worker,issues,registry}.ts`, `instrumentation.ts`, `app/api/internal/integrations/{tick,diagnostics}/route.ts`, `.github/workflows/integrations-cron.yml` | env `INTEGRATIONS_CRON_SECRET` | PR-3 | цикл крутится вхолостую, heartbeat виден, двойной воркер не берёт одно задание | живой PG: `SKIP LOCKED`, лизы, слияние, порядок по агрегату, DEAD | лишняя нагрузка на БД при пустом цикле (смягчение: при отсутствии соединений — сон 5 мин) | M (2–3 дн.) | `INTEGRATIONS_DISABLED=1` или откат PR (воркер изолирован) |
| **PR-5** | сопоставление складов и источника сделок; потоки `products`, `archive`, первичная загрузка в `SHADOW`; отчёт сверки | `bazon/streams/{products,archive,initial}.ts`, `bazon/mappers/product.ts`, страницы сопоставления и отчёта | — | PR-4 | в `SHADOW` полная выгрузка проходит, отчёт объясним владельцу, в `Part/StockItem` — ноль записей | маппер (NEW/USED, дробная цена, дубль NEW, неизвестное состояние), keyset-пагинация, окна | объём каталога, неизвестные значения `used` | L (3–4 дн.) | `mode=OFF` |
| **PR-6** | применение: `Part` и связи `EXTERNAL`, `EXTERNAL_SYNC`, потоки `inventory`/`movings`/`sales_items`, перечитывание по подсказкам, guard владения во всех местах изменения остатка и в формах, карантин аномалий, «наличие уточняется» | `lib/wms/internal/counters.ts`, `prisma` (+enum значение), `lib/wms-host/index.ts`, `app/actions/{parts,warehouse,stocktake,supplier-orders}.ts`, `lib/warehouse/{receive,adjust}.ts`, `app/api/parts/import/route.ts`, `components/admin/{StockHistory,WarehouseMovementsFeed}.tsx`, `lib/warehouse/movement-csv.ts`, отчёт движений, карточка товара в админке, витрина | +`EXTERNAL_SYNC` | PR-5, #196, #192, #185 | после `READ_APPLY` витрина = Bazon по наличию и цене; любые локальные изменения остатка товара Bazon отвергаются с понятным сообщением; Σ ячеек = остаток | сторож (1) с мутантом, Σ ячеек, карантин, браузер | конфликт с #185; пропущенное место изменения остатка (смягчение — сторож на уровне `recordMovement`-вызовов в хосте) | L (4–6 дн.) | `PAUSED`/`SHADOW`: товары остаются с последним зеркалом; enum-значение не удаляется |
| **PR-7** (с 2026-12-21) | бронь заказов сайта на товары `EXTERNAL`: `RESERVATION` вместо `CONSUMPTION` при оформлении, `RELEASE` при `SHIPPED`/`COMPLETED`/`CANCELLED`, учёт броней в формуле применения снимка (§10.4), видимость б/у по доступному остатку, забытые брони — в сверку, подпись брони в истории движений и в карточке заказа | `app/actions/{part-orders,part-order-admin}.ts`, `lib/parts/sold-out.ts`, `bazon/mappers/stock.ts`, `components/admin/StockHistory.tsx`, экран заказа | — | PR-6, #198 | заказ на товар Bazon не меняет `quantity`, увеличивает `reserved`; снимок Bazon не стирает бронь; смена статуса снимает бронь ровно один раз; б/у под бронью скрыт, после отмены виден | живой PG: гонка «снимок + заказ», повтор смены статуса, отмена; сторож с мутантом на «`CONSUMPTION` для `EXTERNAL` запрещён»; браузер | регламент менеджера не соблюдается (смягчение — задачи разбора о забытых бронях) | S–M (1–2 дн.) | revert PR: заказы снова списывают остаток — **только вместе** с `PAUSED` соединения (иначе снимок вернёт остаток и откроет перепродажу), см. §18 |
| ~~PR-7 продажи~~ | *вне объёма (2026-12-21); задел:* задания `ensureContractor`/`saleCreate`/`saleCancel`, сверка `UNKNOWN_OUTCOME`, поток `sales`, статусы и оплата назад | `bazon/ops/*.ts`, `bazon/streams/sales.ts` | +2 типа событий | — | §20.2-прежний | фейковый Bazon | 152-ФЗ; семантика состояний [С] | L (4–6 дн.) | — |
| **PR-8** | ночная сверка, алерты, панель здоровья, ручные ресинхронизации, хранение (ретеншн) заданий | `bazon/streams/reconcile.ts`, `core/issues.ts`, страницы, `lib/staff-notifications/*` | — | PR-7 (частично PR-6) | сверка находит подброшенное расхождение и исправляет; алерт приходит в Telegram | живой PG, фейковый Bazon | шум алертов | M (2–3 дн.) | выключить поток `reconcile` |

Итого MVP (с 2026-12-21): **PR-0…PR-8 ≈ 17–24 дня** одного инженера, плюс время теневого
прогона. Экономия — за счёт снятого этапа продаж; часть заданий PUSH в PR-1/PR-4 можно не
реализовывать, но значения перечислений стоит оставить: миграции у нас только аддитивные.

Этап 4+ (каждый — отдельный PR после решения владельца): фото A→B (`addProductPictures`,
`sharp`: JPEG ≤800 px ≤300 КиБ, эхо-хеш), витринные тексты A→B (`setProducts action=set`),
изменения контрагента A→B, детали заказ-нарядов как сделки Bazon, импорт продаж Bazon в историю
клиента, оплаты (`salePay` с `paysource_payment_id`) и чеки — вместе с M4, доноры, полный
переход воркера на контекст арендатора после P1.9–P1.11.

---

## 18. Deployment and Rollback Strategy

### 18.1 Порядок включения

1. Влить PR-1…PR-4: интеграция существует, но `mode=OFF` у всех; миграции аддитивные;
   выкатывать в тихие часы (деплой Timeweb не бесшовный).
2. Задать env одним PATCH (`INTEGRATION_SECRETS_KEY`, `INTEGRATIONS_CRON_SECRET`), секрет
   cron — в GitHub Actions.
3. В админке: учётные данные → «Проверить подключение» → сопоставить склады → `SHADOW`.
4. ≥ 3 суток `SHADOW`: ежедневно смотреть отчёт сверки, отставание, ошибки; разобрать
   конфликты; владелец решает судьбу тестового каталога.
5. `READ_APPLY` в рабочее время при владельце; проверить витрину в браузере; наблюдать сутки.
6. PR-7 (бронь заказов сайта) — влить **до** `READ_APPLY` или в один день с ним. После первого
   применения снимка списание при заказе на товар `EXTERNAL` уже недопустимо. Проверить одним
   тестовым заказом и его отменой: `quantity` не меняется, `reserved` растёт и возвращается.

### 18.2 Откат

| Что откатываем | Как | Последствия |
|---|---|---|
| Бронь заказов сайта (PR-7) | revert только вместе с `PAUSED`/`OFF` соединения | иначе снимок Bazon вернёт списанный остаток и откроет перепродажу |
| Продажи (`FULL` → `READ_APPLY`) — *задел* | режим в админке | новые заказы на товары Bazon копятся заданиями, не исполняются; менеджер видит их в очереди |
| Применение (`READ_APPLY` → `SHADOW`/`PAUSED`) | режим | витрина замирает на последнем зеркале; через порог — «наличие уточняется» |
| Полное отключение (`OFF`) | кнопка «Отключить»: revoke токенов | данные, связи и история сохраняются; товары `EXTERNAL` остаются в магазине с последним остатком |
| Вернуть товарам локальное владение | отдельное действие «Передать учёт приложению» на товар или пакетом: снимок остатка становится локальным, связь → `UNLINKED` (аудит) | после этого Bazon и наш остаток расходятся — делать только при отказе от Bazon |
| Код | revert PR; воркер стартует только при наличии соединений | миграции не откатываются (аддитивные, пустые таблицы безвредны); enum-значение `EXTERNAL_SYNC` остаётся |
| Аварийно без доступа к админке | `INTEGRATIONS_DISABLED=1` (PATCH → передеплой) | то же, что `PAUSED` |

**Важно:** выключение одних только продаж при включённом применении остатков допустимо (заказы
ждут в очереди), но **нельзя** вернуть старое поведение «списывать у нас при заказе» для
товаров `EXTERNAL` — это двойной учёт. Guard владения остаётся в силе в любом режиме, кроме
явной передачи учёта приложению.

### 18.3 Влияние на основные процессы

Запись на сервис, заказ-наряды, сметы с товарами `LOCAL`, аренда, CRM, почта и уведомления от
интеграции не зависят ни в одном режиме. Сметы с товарами Bazon в MVP только читают остаток и
цену (резерв по сметам — этап 4).

---

## 19. Risks and Open Questions

### 19.1 Решения владельца (блокируют соответствующий этап)

| # | Вопрос | Варианты | Рекомендация | Блокирует |
|---|---|---|---|---|
| 1 | Источник истины по каталогу и остаткам | S1 / S3 (§7.1); S2 нереализуем | S1 с флагом на товаре | **решено 2026-12-21: Bazon** |
| 2 | Ведётся ли в Bazon реальный учёт сейчас, какие склады, режим учёта (документный или «ручной») | — | — | **решено 2026-12-21:** учёт ведётся в Bazon вручную, сайт только читает → запись в Bazon вне объёма. Какие склады показывать на витрине — при сопоставлении в админке (PR-5) |
| 3 | Судьба тестового каталога приложения | снять с витрины / оставить / удалить | снять с витрины отдельным действием | этап 2 |
| 4 | Кто владеет витринным названием и описанием | Bazon / мы после первичного заполнения | мы | PR-5 |
| 5 | Текст и порог «наличие уточняется» при устаревшем зеркале | 15 / 30 / 60 мин | 30 мин | PR-6 |
| 6 | Правовое основание передачи ПДн покупателей в Bazon; обезличивание при удалении клиента | — | минимизация §12.6 + проверка юристом | **решено 2026-12-21: можно**; в текущем объёме ПДн не передаются |
| 7 | Детали из заказ-нарядов по товарам Bazon — сделками Bazon? | да / нет / позже | позже | этап 4 |
| 8 | Пересечение с M1 (прайс из файла), M2 (Avito/Drom), M4 (оплата, чеки): брать у Bazon или делать у себя | — | выгрузки на площадки и чеки — оценить через Bazon до старта M2/M4 | роадмап M |
| 9 | Расширять ли коннектор на других арендаторов (платформенная способность) | — | да, через P7.2, когда появится второй сервис с Bazon | P7 |
| 10 | Регламент заказа с сайта (§9.6): менеджер сначала вносит продажу в Bazon, затем меняет статус заказа на сайте | принять / другой порядок | принять; подсказка-напоминание в карточке заказа | PR-7 |
| 11 | Через сколько дней незакрытая бронь становится задачей разбора | 3 / 7 / 14 | 7 | PR-7 |
| 12 | Отдельный API-пользователь Bazon только на чтение (аккаунт компании есть, но нужен отдельный логин) | — | создать до PR-3 | PR-3 |

### 19.2 Вопросы к Bazon (через форму обратной связи из `AGENTS.md`)

1. Лимиты частоты External API v2 и поведение при превышении (`429`, `Retry-After`?).
2. Меняется ли `updated_at` товара (`min_updated_at`) при движении остатка, резерве, перемещении?
3. Порядок выдачи `getInventoryChanges` без параметра сортировки; монотонность `id`.
4. Что попадает в `source` документа при одновременной передаче `sale_source_id` и `source`;
   можно ли фильтровать `getSales` по `source_id`.
5. Есть ли тестовая компания / песочница для проверки сделок.
6. Минимальный набор прав API-пользователя **только на чтение**: товары, остатки, склады,
   `getInventoryChanges`, `getMovings`, `getSalesItems`, справочники (запись не нужна с
   2026-12-21).
7. Планируются ли вебхуки; есть ли идемпотентность `saleCreate` по `source_id`.
8. Противоречия спецификации: лимит позиций сделки 200 vs `maxItems 500`; `paid` «в getSales» при
   отсутствии поля в схеме.
9. Публичны ли URL фотографий (`pictures_urls`) и стабильны ли они (можно ли ссылаться с витрины).
10. Попадают ли правки остатка в режиме «ручного учёта» в `getInventoryChanges` и меняют ли они
    `updated_at` товара. Если ответа не будет, это проверяется в теневом режиме (§1).

### 19.3 Риски

| Риск | Вероятность | Влияние | Смягчение |
|---|---|---|---|
| Неизвестные лимиты → блокировка API-пользователя | средняя | высокое | консервативный ограничитель, `/batch`, вопрос к Bazon |
| `min_updated_at` не ловит изменения остатка | средняя | среднее | остаток из `inventory/movings/sales_items` + ночная сверка (не зависим от этого поведения) |
| Перепродажа последней штуки в окне опроса | средняя | среднее | резерв в Bazon при создании, задача разбора и уведомление менеджеру; синхронное перечитывание перед оформлением |
| Ручные правки остатка в Bazon не видны ни одному потоку | средняя | среднее | проверка в теневом режиме; при подтверждении — ежечасная полная сверка (§1) |
| Менеджер меняет статус заказа раньше, чем вносит продажу в Bazon, или забывает про заказ | средняя | среднее | регламент §9.6; задача разбора о брони старше порога; напоминание в карточке заказа |
| Дубль сделки после таймаута | — (вне объёма) | высокое | задел: `UNKNOWN_OUTCOME` + сверка по `source_id` |
| Потеря RT при сбое между refresh и записью | низкая | среднее | login с ограничением частоты; алерт |
| Окружение разработки выбивает прод | средняя без правила | высокое | разные API-пользователи; `OFF` в dev по умолчанию |
| Пропущенное место изменения остатка в коде | средняя | высокое | guard в `wms-host` + сторож с мутантом + сверка покажет |
| Конфликты с открытыми PR (#185, #196, #192, #198) | высокая | низкое | порядок влития §3.2 |
| P1.9 (Account/Membership) меняет идентичность клиента | средняя | среднее | связь по клиентской записи арендатора; миграция связей в P1.9 |
| P5.1 меняет нормализацию телефона | высокая | низкое | нормализация в одном месте (`bazon/mappers/contractor.ts`), пересопоставление по кнопке |
| Мобильное админское приложение (P3) пишет остаток мимо guard | средняя | высокое | guard в слое хоста, а не в UI — любой клиент проходит через него |
| Семантика состояний сделки понята неверно | средняя | среднее | маппинг [С] проверить на теневом прогоне; переход назад не применяется автоматически |
| Дробные цены в Bazon | средняя | низкое | карантин, не округлять молча |
| Отставание документации репозитория (роадмап от 02.09) | — | низкое | перед стартом — обновить роадмап строкой о Bazon |

### 19.4 Ограничения этого исследования

- Запросов к живому Bazon не было: объём каталога, реальные значения `used`, права, режим учёта,
  лимиты — неизвестны.
- Доступа к боевой БД не было (по правилам задачи и файрволу): число клиентов, заказов, товаров
  не замерено.
- Индекс codegraph для этой копии отсутствует — анализ кода выполнен чтением файлов и поиском.

### 19.5 Критический self-review

| Проверка | Вывод | Что изменено в плане |
|---|---|---|
| Избыточная сложность | первоначально планировались ещё таблицы входящих событий и телеметрии вызовов | убраны: событий нет; история заданий и курсоры дают телеметрию |
| Тик в общем цикле или отдельный цикл | общий цикл — больше переиспользования, но задерживает Telegram на бюджет тика | выбран отдельный цикл с тем же устройством (обосновано в §8.3) |
| Скрытая зависимость: один RT на пользователя | два окружения выбивают друг друга | правило «разные API-пользователи», `OFF` в dev |
| Скрытая зависимость: кэш `getSetting` | утечка между арендаторами | секреты интеграции не через `getSetting`; PR-2a исправляет кэш |
| Потеря данных: отключение интеграции | товары остаются, история остаётся; риск — двойной учёт при возврате локального списания | явный запрет и отдельное действие передачи учёта (§18.2) |
| Потеря данных: глобальные таблицы | автосоздание `PartReference` из данных арендатора | только связывание |
| Потеря данных: копейки | молчаливое округление | карантин |
| Конфликт с открытыми PR | #185 конфликтует уже сейчас; #196/#192/#198 трогают те же функции | порядок влития, PR-6/PR-7 обязаны работать и без них |
| Применимость к платформе | коннектор не в ядре, включается на арендатора, ядро склада о нём не знает | границы ESLint, `registry` провайдеров |
| Не выдуманы ли возможности Bazon | все методы и поля сверены со спецификацией; поведение, не описанное в ней, помечено [С]/[Н] и вынесено в §19.2 | — |

---

## 20. Acceptance Criteria

### 20.1 MVP-A (чтение)

- [ ] Подключение к Bazon из админки: учётные данные зашифрованы (проверка: в БД шифротекст, в UI
      «задано»), «Проверить подключение» проходит, в логах нет токенов.
- [ ] Обновление токена однопоточно: два воркера одновременно → ровно один refresh (тест).
- [ ] `SHADOW` ≥ 3 суток: ноль записей в `Part`/`StockItem` от интеграции; отчёт сверки
      объясним; отставание потоков ≤ 5 мин p95.
- [ ] `READ_APPLY`: для каждого связанного товара наличие и цена на витрине совпадают с Bazon
      (выборочная проверка 20 товаров + отчёт сверки без расхождений после стабилизации).
- [ ] Архив в Bazon снимает товар с витрины ≤ 5 мин.
- [ ] Любая попытка изменить остаток товара `EXTERNAL` у нас (приёмка, корректировка,
      инвентаризация, форма товара, импорт) отвергается; сторож проверен мутантом.
- [ ] Σ ячеек = остаток для всех товаров `EXTERNAL` после применения.
- [ ] Дробная цена, неизвестное состояние, дубль NEW → задача разбора, товар не публикуется с
      неверными данными.
- [ ] Новые таблицы под RLS: соединение без `app.tenant_id` видит ноль строк; чужой арендатор
      не читает задания и связи (живой тест).
- [ ] Пауза из админки останавливает обращения к Bazon за ≤ 1 тик; сайт работает.

### 20.2 Бронь заказов сайта (с 2026-12-21)

- [ ] Заказ на товар `EXTERNAL` не меняет `quantity` и увеличивает `reserved` на количество в
      заказе. Движение — `RESERVATION` с источником `site-order:{orderId}:{partId}`.
- [ ] Применение снимка Bazon во время активной брони сохраняет `reserved = Bazon + бронь`
      (живой тест гонки).
- [ ] Переход заказа в `SHIPPED`, `COMPLETED` или `CANCELLED` снимает бронь ровно один раз,
      повтор смены статуса ничего не меняет.
- [ ] Б/у деталь под бронью скрыта с витрины и возвращается после отмены заказа (если Bazon её не
      архивировал).
- [ ] Бронь старше порога (§19.1 п.11) — задача разбора.
- [ ] За весь срок работы в Bazon не отправлено ни одного изменяющего запроса (проверка по коду:
      клиент Bazon не содержит методов записи, кроме `login`/`refresh`/`revoke`).
- [ ] Товары `LOCAL` оформляются как сегодня (`CONSUMPTION`).

#### 20.2-прежний. MVP-B (продажи) — вне объёма, задел

- [ ] Заказ на товар Bazon → сделка Bazon с резервом, `source/source_id` заполнены, ≤ 1 мин p95.
- [ ] Таймаут после фактического создания сделки (фейковый Bazon) не создаёт дубль; на боевом —
      сверка за 2 недели: ноль дублей.
- [ ] Нехватка товара в Bazon → задача разбора + уведомление менеджеру, локальный резерв
      освобождается по решению.
- [ ] Отмена у нас → `saleCancel`; отмена в Bazon → `CANCELLED` у нас; конфликт → задача разбора.
- [ ] Состояние и оплата сделки отражаются в заказе и `Deal.paymentStatus`.
- [ ] Покупатель сопоставлен с существующим контрагентом по телефону без дубля; неоднозначность →
      задача разбора.
- [ ] В Bazon не передаётся ничего, кроме имени, телефона, email покупателя и состава заказа.

### 20.3 Эксплуатация

- [ ] Ночная сверка находит и исправляет подброшенное расхождение; алерт приходит в Telegram.
- [ ] Панель показывает режим, здоровье, отставание, очередь, задачи разбора.
- [ ] Каждое действие администратора — в `AuditLog`.
- [ ] Откат по §18.2 отрепетирован на копии: `OFF` не теряет данных.
- [ ] Тесты, `tsc`, `eslint` зелёные в CI; проверка в браузере выполнена и задокументирована.

---

*Документ подготовлен как результат аудита; код, конфигурация, БД, ветки и PR не изменялись.
Обновлён 2026-12-21 по ответам владельца (§1). Реализация начинается только после отдельного
подтверждения и закрытия оставшихся вопросов §19.1 (п.3, 4, 5, 10–12).*
