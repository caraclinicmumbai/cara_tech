-- AlterTable
ALTER TABLE "AccountsException" ADD COLUMN     "assignedToId" TEXT;

-- AlterTable
ALTER TABLE "BillingEntity" ADD COLUMN     "periodLockedThrough" DATE;

-- AlterTable
ALTER TABLE "PaymentSource" ADD COLUMN     "postedDate" DATE;

-- AlterTable
ALTER TABLE "RefundRequest" ADD COLUMN     "branchId" TEXT;

-- CreateTable
CREATE TABLE "SettlementMatch" (
    "id" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "bankDate" DATE NOT NULL,
    "bankReference" TEXT NOT NULL,
    "gross" DECIMAL(14,2) NOT NULL,
    "fee" DECIMAL(14,2) NOT NULL,
    "net" DECIMAL(14,2) NOT NULL,
    "unexplained" DECIMAL(14,2) NOT NULL,
    "note" TEXT,
    "operationKey" TEXT NOT NULL,
    "matchedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SettlementMatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SettlementLine" (
    "id" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "SettlementLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CashShift" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "openingFloat" DECIMAL(14,2) NOT NULL,
    "openedById" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'open',
    "closedById" TEXT,
    "closedAt" TIMESTAMP(3),
    "expectedCash" DECIMAL(14,2),
    "countedCash" DECIMAL(14,2),
    "variance" DECIMAL(14,2),
    "closeNote" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,

    CONSTRAINT "CashShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CashMovement" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "note" TEXT,
    "byId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashMovement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SettlementMatch_operationKey_key" ON "SettlementMatch"("operationKey");

-- CreateIndex
CREATE INDEX "SettlementMatch_entityId_bankDate_idx" ON "SettlementMatch"("entityId", "bankDate");

-- CreateIndex
CREATE UNIQUE INDEX "SettlementLine_sourceId_key" ON "SettlementLine"("sourceId");

-- CreateIndex
CREATE INDEX "CashShift_branchId_status_idx" ON "CashShift"("branchId", "status");

-- CreateIndex
CREATE INDEX "CashMovement_shiftId_idx" ON "CashMovement"("shiftId");

-- AddForeignKey
ALTER TABLE "SettlementLine" ADD CONSTRAINT "SettlementLine_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "SettlementMatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "CashShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

