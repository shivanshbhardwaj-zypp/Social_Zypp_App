-- AlterTable
ALTER TABLE "Mention" ADD COLUMN     "priority" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "fetchFrom" TIMESTAMP(3),
ADD COLUMN     "fetchTo" TIMESTAMP(3),
ADD COLUMN     "skipDupUrls" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "targets" TEXT[] DEFAULT ARRAY[]::TEXT[];
