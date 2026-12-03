-- AlterTable
ALTER TABLE "Branch" ADD COLUMN     "billingEntityId" TEXT;

-- CreateTable
CREATE TABLE "BillingEntity" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "legalName" TEXT NOT NULL,
    "gstin" TEXT NOT NULL,
    "stateCode" TEXT NOT NULL,
    "stateName" TEXT NOT NULL,
    "addressLine1" TEXT,
    "addressLine2" TEXT,
    "city" TEXT,
    "pincode" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingEntity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmiPartner" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmiPartner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingAttachment" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmiDeliveryOrder" (
    "id" TEXT NOT NULL,
    "partnerId" TEXT NOT NULL,
    "doNumber" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "leadId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "doDate" DATE NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "financedAmount" DECIMAL(14,2) NOT NULL,
    "useRestrictions" TEXT,
    "purpose" TEXT NOT NULL DEFAULT 'direct',
    "payerName" TEXT NOT NULL,
    "attachmentId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "rejectedReason" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmiDeliveryOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentSource" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "mode" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "payerName" TEXT NOT NULL,
    "payerRelation" TEXT,
    "businessDate" DATE NOT NULL,
    "reference" TEXT,
    "referenceKey" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "basis" TEXT,
    "evidenceNote" TEXT,
    "attachmentId" TEXT,
    "emiDoId" TEXT,
    "recordedById" TEXT,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "rejectedReason" TEXT,
    "settlementStatus" TEXT NOT NULL DEFAULT 'not_applicable',
    "expectedSettlementDate" DATE,
    "settledAt" TIMESTAMP(3),
    "idempotencyKey" TEXT NOT NULL,

    CONSTRAINT "PaymentSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FundingPortion" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "recordId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FundingPortion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrepaidRecord" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "businessDate" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PrepaidRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PrepaidQuoteLink" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedById" TEXT,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "PrepaidQuoteLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingHold" (
    "id" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "refType" TEXT,
    "refId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "BillingHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "portionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "holdId" TEXT,
    "refType" TEXT,
    "refId" TEXT,
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingEntity_code_key" ON "BillingEntity"("code");

-- CreateIndex
CREATE UNIQUE INDEX "BillingEntity_gstin_key" ON "BillingEntity"("gstin");

-- CreateIndex
CREATE UNIQUE INDEX "EmiPartner_code_key" ON "EmiPartner"("code");

-- CreateIndex
CREATE UNIQUE INDEX "EmiDeliveryOrder_idempotencyKey_key" ON "EmiDeliveryOrder"("idempotencyKey");

-- CreateIndex
CREATE INDEX "EmiDeliveryOrder_status_idx" ON "EmiDeliveryOrder"("status");

-- CreateIndex
CREATE INDEX "EmiDeliveryOrder_leadId_idx" ON "EmiDeliveryOrder"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "EmiDeliveryOrder_partnerId_doNumber_revision_key" ON "EmiDeliveryOrder"("partnerId", "doNumber", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSource_referenceKey_key" ON "PaymentSource"("referenceKey");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSource_emiDoId_key" ON "PaymentSource"("emiDoId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSource_idempotencyKey_key" ON "PaymentSource"("idempotencyKey");

-- CreateIndex
CREATE INDEX "PaymentSource_leadId_status_idx" ON "PaymentSource"("leadId", "status");

-- CreateIndex
CREATE INDEX "PaymentSource_status_mode_idx" ON "PaymentSource"("status", "mode");

-- CreateIndex
CREATE INDEX "PaymentSource_businessDate_idx" ON "PaymentSource"("businessDate");

-- CreateIndex
CREATE INDEX "FundingPortion_sourceId_idx" ON "FundingPortion"("sourceId");

-- CreateIndex
CREATE INDEX "FundingPortion_recordId_idx" ON "FundingPortion"("recordId");

-- CreateIndex
CREATE INDEX "PrepaidRecord_leadId_idx" ON "PrepaidRecord"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "PrepaidRecord_leadId_entityId_currency_businessDate_key" ON "PrepaidRecord"("leadId", "entityId", "currency", "businessDate");

-- CreateIndex
CREATE INDEX "PrepaidQuoteLink_recordId_idx" ON "PrepaidQuoteLink"("recordId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingHold_operationKey_key" ON "BillingHold"("operationKey");

-- CreateIndex
CREATE INDEX "LedgerEntry_recordId_idx" ON "LedgerEntry"("recordId");

-- CreateIndex
CREATE INDEX "LedgerEntry_portionId_idx" ON "LedgerEntry"("portionId");

-- CreateIndex
CREATE INDEX "LedgerEntry_holdId_idx" ON "LedgerEntry"("holdId");

-- AddForeignKey
ALTER TABLE "Branch" ADD CONSTRAINT "Branch_billingEntityId_fkey" FOREIGN KEY ("billingEntityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmiDeliveryOrder" ADD CONSTRAINT "EmiDeliveryOrder_partnerId_fkey" FOREIGN KEY ("partnerId") REFERENCES "EmiPartner"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmiDeliveryOrder" ADD CONSTRAINT "EmiDeliveryOrder_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmiDeliveryOrder" ADD CONSTRAINT "EmiDeliveryOrder_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmiDeliveryOrder" ADD CONSTRAINT "EmiDeliveryOrder_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "BillingAttachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentSource" ADD CONSTRAINT "PaymentSource_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentSource" ADD CONSTRAINT "PaymentSource_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentSource" ADD CONSTRAINT "PaymentSource_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentSource" ADD CONSTRAINT "PaymentSource_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "BillingAttachment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentSource" ADD CONSTRAINT "PaymentSource_emiDoId_fkey" FOREIGN KEY ("emiDoId") REFERENCES "EmiDeliveryOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FundingPortion" ADD CONSTRAINT "FundingPortion_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "PaymentSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FundingPortion" ADD CONSTRAINT "FundingPortion_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "PrepaidRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrepaidRecord" ADD CONSTRAINT "PrepaidRecord_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrepaidRecord" ADD CONSTRAINT "PrepaidRecord_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PrepaidQuoteLink" ADD CONSTRAINT "PrepaidQuoteLink_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "PrepaidRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "PrepaidRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_portionId_fkey" FOREIGN KEY ("portionId") REFERENCES "FundingPortion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_holdId_fkey" FOREIGN KEY ("holdId") REFERENCES "BillingHold"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

