-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "excludes" TEXT[] DEFAULT ARRAY[]::TEXT[];
