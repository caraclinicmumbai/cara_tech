-- AlterTable
ALTER TABLE "BillingEntity" ADD COLUMN     "invoicePrefix" TEXT;

-- CreateTable
CREATE TABLE "InvoiceSeries" (
    "id" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "financialYear" TEXT NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "InvoiceSeries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPreview" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "quoteId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "billDiscountType" TEXT,
    "billDiscountValue" DECIMAL(14,2),
    "calcHash" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingPreview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPreviewLine" (
    "id" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "itemId" TEXT NOT NULL,
    "itemVersionId" TEXT NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "priceSource" TEXT NOT NULL,
    "quantity" DECIMAL(10,3) NOT NULL,
    "finalUnitPrice" DECIMAL(14,2),
    "finalPriceReason" TEXT,
    "discountType" TEXT,
    "discountValue" DECIMAL(14,2),
    "stockConfirmed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "BillingPreviewLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPreviewFunding" (
    "id" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "recordId" TEXT,
    "portionId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "BillingPreviewFunding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingApproval" (
    "id" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "calcHash" TEXT NOT NULL,
    "approvedById" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingInvoice" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "quoteId" TEXT,
    "financialYear" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'issued',
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "taxProfile" TEXT NOT NULL,
    "taxableValue" DECIMAL(14,2) NOT NULL,
    "cgst" DECIMAL(14,2) NOT NULL,
    "sgst" DECIMAL(14,2) NOT NULL,
    "igst" DECIMAL(14,2) NOT NULL,
    "roundOff" DECIMAL(14,2) NOT NULL,
    "grandTotal" DECIMAL(14,2) NOT NULL,
    "calcHash" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "operationKey" TEXT NOT NULL,
    "issuedById" TEXT,

    CONSTRAINT "BillingInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingInvoiceLine" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL,
    "itemId" TEXT NOT NULL,
    "itemVersionId" TEXT NOT NULL,
    "itemCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "hsnSac" TEXT NOT NULL,
    "quantity" DECIMAL(10,3) NOT NULL,
    "priceMode" TEXT NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "finalUnitPrice" DECIMAL(14,2),
    "referenceBase" DECIMAL(14,2) NOT NULL,
    "discount" DECIMAL(14,2) NOT NULL,
    "taxableValue" DECIMAL(14,2) NOT NULL,
    "gstRate" DECIMAL(5,2) NOT NULL,
    "cgst" DECIMAL(14,2) NOT NULL,
    "sgst" DECIMAL(14,2) NOT NULL,
    "igst" DECIMAL(14,2) NOT NULL,
    "gross" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "BillingInvoiceLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceFunding" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "portionId" TEXT NOT NULL,
    "recordId" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceFunding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceSeries_entityId_financialYear_key" ON "InvoiceSeries"("entityId", "financialYear");

-- CreateIndex
CREATE INDEX "BillingPreview_leadId_status_idx" ON "BillingPreview"("leadId", "status");

-- CreateIndex
CREATE INDEX "BillingPreviewLine_previewId_idx" ON "BillingPreviewLine"("previewId");

-- CreateIndex
CREATE INDEX "BillingPreviewFunding_previewId_idx" ON "BillingPreviewFunding"("previewId");

-- CreateIndex
CREATE INDEX "BillingApproval_previewId_idx" ON "BillingApproval"("previewId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoice_number_key" ON "BillingInvoice"("number");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoice_previewId_key" ON "BillingInvoice"("previewId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvoice_operationKey_key" ON "BillingInvoice"("operationKey");

-- CreateIndex
CREATE INDEX "BillingInvoice_leadId_idx" ON "BillingInvoice"("leadId");

-- CreateIndex
CREATE INDEX "BillingInvoice_entityId_issuedAt_idx" ON "BillingInvoice"("entityId", "issuedAt");

-- CreateIndex
CREATE INDEX "BillingInvoiceLine_invoiceId_idx" ON "BillingInvoiceLine"("invoiceId");

-- CreateIndex
CREATE INDEX "InvoiceFunding_invoiceId_idx" ON "InvoiceFunding"("invoiceId");

-- CreateIndex
CREATE INDEX "InvoiceFunding_portionId_idx" ON "InvoiceFunding"("portionId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingEntity_invoicePrefix_key" ON "BillingEntity"("invoicePrefix");

-- AddForeignKey
ALTER TABLE "InvoiceSeries" ADD CONSTRAINT "InvoiceSeries_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPreview" ADD CONSTRAINT "BillingPreview_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPreviewLine" ADD CONSTRAINT "BillingPreviewLine_previewId_fkey" FOREIGN KEY ("previewId") REFERENCES "BillingPreview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPreviewFunding" ADD CONSTRAINT "BillingPreviewFunding_previewId_fkey" FOREIGN KEY ("previewId") REFERENCES "BillingPreview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingApproval" ADD CONSTRAINT "BillingApproval_previewId_fkey" FOREIGN KEY ("previewId") REFERENCES "BillingPreview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "BillingEntity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoice" ADD CONSTRAINT "BillingInvoice_previewId_fkey" FOREIGN KEY ("previewId") REFERENCES "BillingPreview"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvoiceLine" ADD CONSTRAINT "BillingInvoiceLine_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceFunding" ADD CONSTRAINT "InvoiceFunding_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "BillingInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceFunding" ADD CONSTRAINT "InvoiceFunding_portionId_fkey" FOREIGN KEY ("portionId") REFERENCES "FundingPortion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

