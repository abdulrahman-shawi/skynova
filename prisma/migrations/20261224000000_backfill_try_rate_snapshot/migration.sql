-- تعبئة لقطة سعر الصرف التركي للطلبات القديمة (قبل إضافة العمود)
-- حتى تُعرض وتُحسب دائمًا بالتركي وتبقى العملة المختارة يدويًا دولارًا صحيحة
UPDATE "Order"
SET "usdToTryRateAtOrder" = 44
WHERE "usdToTryRateAtOrder" IS NULL
  AND "warehouseId" IN (SELECT id FROM "Warehouse" WHERE "location" = 'تركيا');

UPDATE "WholesaleOrder"
SET "usdToTryRateAtOrder" = 44
WHERE "usdToTryRateAtOrder" IS NULL
  AND "warehouseId" IN (SELECT id FROM "Warehouse" WHERE "location" = 'تركيا');
