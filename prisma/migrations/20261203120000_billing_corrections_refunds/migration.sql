-- AlterTable
ALTER TABLE "BillingInvoice" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "replacesInvoiceId" TEXT;

-- AlterTable
ALTER TABLE "BillingPreview" ADD COLUMN     "correctionId" TEXT;

-- AlterTable
ALTER TABLE "InvoiceFunding" ADD COLUMN     "replacementFundingId" TEXT;

-- CreateTable
CREATE TABLE "InvoiceCorrection" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "reason" TEXT NOT NULL,
    "evidence" TEXT,
    "requestedById" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "externalTaxRef" TEXT,
    "deliveryReviewed" BOOLEAN NOT NULL DEFAULT false,
    "replacementInvoiceId" TEXT,
    "residualAmount" DECIMAL(14,2),

    CONSTRAINT "InvoiceCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReplacementFunding" (
    "id" TEXT NOT NULL,
    "correctionId" TEXT NOT NULL,
    "originalApplicationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "portionId" TEXT NOT NULL,
    "recordId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReplacementFunding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundRequest" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "method" TEXT NOT NULL,
    "beneficiaryName" TEXT NOT NULL,
    "beneficiaryDetail" TEXT,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "holdOperationKey" TEXT,
    "operationKey" TEXT NOT NULL,
    "requestedById" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "executedById" TEXT,
    "executedAt" TIMESTAMP(3),
    "providerRef" TEXT,
    "outcomeNote" TEXT,

    CONSTRAINT "RefundRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RefundAllocation" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "recordId" TEXT,
    "portionId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "RefundAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PortionDeduction" (
    "id" TEXT NOT NULL,
    "portionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT,
    "refId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PortionDeduction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReversal" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "removed" DECIMAL(14,2) NOT NULL,
    "uncovered" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "exceptionId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentReversal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountsException" (
    "id" TEXT NOT NULL,
    "leadId" TEXT,
    "kind" TEXT NOT NULL,
    "amount" DECIMAL(14,2),
    "refType" TEXT,
    "refId" TEXT,
    "summary" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "resolution" TEXT,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountsException_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceCorrection_replacementInvoiceId_key" ON "InvoiceCorrection"("replacementInvoiceId");

-- CreateIndex
CREATE INDEX "InvoiceCorrection_invoiceId_status_idx" ON "InvoiceCorrection"("invoiceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ReplacementFunding_originalApplicationId_key" ON "ReplacementFunding"("originalApplicationId");

-- CreateIndex
CREATE INDEX "ReplacementFunding_correctionId_idx" ON "ReplacementFunding"("correctionId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundRequest_holdOperationKey_key" ON "RefundRequest"("holdOperationKey");

-- CreateIndex
CREATE UNIQUE INDEX "RefundRequest_operationKey_key" ON "RefundRequest"("operationKey");

-- CreateIndex
CREATE INDEX "RefundRequest_leadId_status_idx" ON "RefundRequest"("leadId", "status");

-- CreateIndex
CREATE INDEX "RefundAllocation_refundId_idx" ON "RefundAllocation"("refundId");

-- CreateIndex
CREATE INDEX "RefundAllocation_portionId_idx" ON "RefundAllocation"("portionId");

-- CreateIndex
CREATE INDEX "PortionDeduction_portionId_idx" ON "PortionDeduction"("portionId");

-- CreateIndex
CREATE INDEX "PaymentReversal_sourceId_idx" ON "PaymentReversal"("sourceId");

-- CreateIndex
CREATE INDEX "AccountsException_status_createdAt_idx" ON "AccountsException"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoice_replacesInvoiceId_key" ON "BillingInvoice"("replacesInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingPreview_correctionId_key" ON "BillingPreview"("correctionId");

-- AddForeignKey
ALTER TABLE "InvoiceCorrection" ADD CONSTRAINT "InvoiceCorrection_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReplacementFunding" ADD CONSTRAINT "ReplacementFunding_correctionId_fkey" FOREIGN KEY ("correctionId") REFERENCES "InvoiceCorrection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundAllocation" ADD CONSTRAINT "RefundAllocation_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "RefundRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

