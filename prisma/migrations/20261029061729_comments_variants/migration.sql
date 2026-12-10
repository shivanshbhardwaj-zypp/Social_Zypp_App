-- AlterTable
ALTER TABLE "Entity" ADD COLUMN     "variants" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Mention" ADD COLUMN     "commentsScannedAt" TIMESTAMP(3),
ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'post',
ADD COLUMN     "parentUrl" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "commentPosts" INTEGER NOT NULL DEFAULT 10;
