-- AlterTable
ALTER TABLE "Limit" ADD COLUMN     "overrideUntil" TIMESTAMP(3),
ADD COLUMN     "paused" BOOLEAN NOT NULL DEFAULT false;
