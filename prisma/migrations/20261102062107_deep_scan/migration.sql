-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "deepPosts" INTEGER NOT NULL DEFAULT 5;

-- CreateTable
CREATE TABLE "ScannedPost" (
    "url" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScannedPost_pkey" PRIMARY KEY ("url")
);
