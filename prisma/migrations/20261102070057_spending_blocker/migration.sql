-- CreateTable
CREATE TABLE "Limit" (
    "provider" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "daily" INTEGER,
    "monthly" INTEGER,
    "usdMonthly" DOUBLE PRECISION,

    CONSTRAINT "Limit_pkey" PRIMARY KEY ("provider")
);
