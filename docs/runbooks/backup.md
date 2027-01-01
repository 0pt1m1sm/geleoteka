# Резервная копия базы

**Что:** вся база `default_db` — клиенты, заказы, настройки, загруженные на сайт фото. Фото из Bazon остаются в Bazon, код — в GitHub.
**Когда:** раз в сутки, около 03:17 МСК; запасной запуск около 06:47 (`.github/workflows/backup-cron.yml`).
**Где:** Timeweb S3, хранилище `geleoteka-backup`, папка `daily/`. Хранятся три последние копии.
**Порядок:** снимок одной транзакцией → шифрование → загрузка в `pending/` → скачивание и сверка → `daily/` → удаление лишней старой копии. Сбой на любом шаге оставляет прежние копии.

Физические бэкапы Timeweb отключены 31.12.2026: с 24.12.2026 они не создавались (`409 Cannot add snapshot`).

**Фото из Bazon** копируются отдельно, раз в сутки: папка `bazon-photos/` того же хранилища, без шифрования (они и так публичны), без удаления. Тариф — 1 ГБ на всё; копирование само остановится с ошибкой на 900 МБ, чтобы не вытеснить копии базы. Запуск вручную: Actions → `bazon-photos-cron`.

## Ключ

Файлы зашифрованы. Ключ `BACKUP_ENCRYPTION_KEY` лежит в переменных приложения Timeweb и в Связке ключей на Mac владельца (`geleoteka-backup-key`). **Без ключа копии бесполезны**: при смене ключа старые копии открываются только старым.

```bash
security find-generic-password -s geleoteka-backup-key -w
```

## Проверить или сделать копию сейчас

GitHub → Actions → `backup-cron` → Run workflow. `done` — копия сделана, `already-done-today` — сегодняшняя уже есть. Красный прогон — копии нет, текст ошибки в журнале.

## Восстановить

Только в **пустую** базу, рабочую поверх не перезаписывать: на непустой файл сам откажется. Нужны Node, `psql` и код проекта.

1. Скачать и расшифровать. Доступы хранилища — в панели Timeweb, ключ — из Связки ключей.
   ```bash
   export BACKUP_S3_BUCKET=geleoteka-backup BACKUP_S3_ACCESS_KEY=… BACKUP_S3_SECRET_KEY=… BACKUP_ENCRYPTION_KEY=…
   npx tsx scripts/backup-restore.ts list
   npx tsx scripts/backup-restore.ts fetch latest ./restore.sql
   ```
   Если файл скачан из панели вручную: `npx tsx scripts/backup-restore.ts open ./файл.sql.gz.enc ./restore.sql`.
2. Создать новую пустую базу и код **на дату копии** (`git log --before=…`): схема берётся из миграций.
   ```bash
   # app.rls_bypass обязателен: без него миграции с данными упрутся в изоляцию арендаторов
   DATABASE_URL='postgresql://…/новая_база?options=-c%20app.rls_bypass%3Don' npx prisma migrate deploy
   psql 'postgresql://…/новая_база' -X -f ./restore.sql
   ```
   Файл выполняется одной транзакцией: либо `COMMIT`, либо база остаётся пустой. Количество строк в каждой таблице сверяется внутри.
3. Переключить `DATABASE_URL` приложения на новую базу. Параметр `?options=-c app.tenant_id=…` в адресе сохранить.
4. Удалить `restore.sql`: внутри данные клиентов в открытом виде.
