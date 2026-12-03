-- CreateTable
CREATE TABLE "TransferRequest" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromEntityId" TEXT NOT NULL,
    "toEntityId" TEXT NOT NULL,
    "amount" DECIMAL(14,2),
    "selections" JSONB,
    "packageItemId" TEXT,
    "units" INTEGER,
    "reason" TEXT NOT NULL,
    "evidence" TEXT,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "holdOperationKey" TEXT,
    "requestedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceApprovedById" TEXT,
    "sourceApprovedAt" TIMESTAMP(3),
    "destApprovedById" TEXT,
    "destApprovedAt" TIMESTAMP(3),
    "arrangementRef" TEXT,
    "decisionNote" TEXT,
    "executedById" TEXT,
    "executedAt" TIMESTAMP(3),
    "exceptionId" TEXT,
    "operationKey" TEXT NOT NULL,

    CONSTRAINT "TransferRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadMergeAlias" (
    "id" TEXT NOT NULL,
    "survivingLeadId" TEXT NOT NULL,
    "mergedLeadId" TEXT NOT NULL,
    "mergedName" TEXT NOT NULL,
    "mergedPhone" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "moved" JSONB NOT NULL,
    "reviewedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadMergeAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceDelivery" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'whatsapp',
    "status" TEXT NOT NULL DEFAULT 'sending',
    "error" TEXT,
    "messageId" TEXT,
    "operationKey" TEXT NOT NULL,
    "sentById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TransferRequest_holdOperationKey_key" ON "TransferRequest"("holdOperationKey");

-- CreateIndex
CREATE UNIQUE INDEX "TransferRequest_operationKey_key" ON "TransferRequest"("operationKey");

-- CreateIndex
CREATE INDEX "TransferRequest_leadId_status_idx" ON "TransferRequest"("leadId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "LeadMergeAlias_mergedLeadId_key" ON "LeadMergeAlias"("mergedLeadId");

-- CreateIndex
CREATE INDEX "LeadMergeAlias_survivingLeadId_idx" ON "LeadMergeAlias"("survivingLeadId");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceDelivery_operationKey_key" ON "InvoiceDelivery"("operationKey");

-- CreateIndex
CREATE INDEX "InvoiceDelivery_invoiceId_idx" ON "InvoiceDelivery"("invoiceId");

