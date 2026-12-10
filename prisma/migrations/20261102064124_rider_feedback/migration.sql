-- AlterTable
ALTER TABLE "Mention" ADD COLUMN     "intent" TEXT,
ADD COLUMN     "isRider" BOOLEAN,
ADD COLUMN     "topic" TEXT;

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "ownPosts" INTEGER NOT NULL DEFAULT 5,
ADD COLUMN     "ownProfiles" TEXT[] DEFAULT ARRAY[]::TEXT[];
