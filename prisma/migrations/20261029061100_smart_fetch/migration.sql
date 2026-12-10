-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "fetchDays" INTEGER,
ADD COLUMN     "smartOn" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "smartTagLimit" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN     "smartTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "smartTagsAt" TIMESTAMP(3);
