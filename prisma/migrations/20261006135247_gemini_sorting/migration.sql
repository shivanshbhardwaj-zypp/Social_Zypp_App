-- AlterTable
ALTER TABLE "Mention" ADD COLUMN     "category" TEXT,
ADD COLUMN     "classifiedAt" TIMESTAMP(3),
ADD COLUMN     "reason" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "aiContext" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "categories" JSONB NOT NULL DEFAULT '[]';

-- CreateIndex
CREATE INDEX "Mention_category_idx" ON "Mention"("category");
