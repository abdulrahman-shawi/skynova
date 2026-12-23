-- AlterTable
ALTER TABLE "Order" ADD COLUMN "usdToSypRateAtOrder" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "WholesaleOrder" ADD COLUMN "usdToSypRateAtOrder" DOUBLE PRECISION;
