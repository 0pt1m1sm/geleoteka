-- Характеристики и видео товара из Bazon. Только добавление колонок,
-- без значений по умолчанию: на больших таблицах это мгновенно.
ALTER TABLE "Part" ADD COLUMN "attributes" JSONB;
ALTER TABLE "Part" ADD COLUMN "videoUrl" VARCHAR(1000);
