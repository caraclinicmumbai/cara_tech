-- CreateTable
CREATE TABLE "BillingItem" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "catalogItemId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingItemVersion" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "surgeryCategory" TEXT,
    "unit" TEXT NOT NULL,
    "hsnSac" TEXT,
    "gstRate" DECIMAL(5,2),
    "zeroRateReference" TEXT,
    "priceMode" TEXT,
    "price" DECIMAL(14,2),
    "branchIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "stockTracked" BOOLEAN NOT NULL DEFAULT false,
    "completionSource" TEXT,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "BillingItemVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingBranchPrice" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "reason" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingBranchPrice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingItem_code_key" ON "BillingItem"("code");

-- CreateIndex
CREATE UNIQUE INDEX "BillingItem_catalogItemId_key" ON "BillingItem"("catalogItemId");

-- CreateIndex
CREATE INDEX "BillingItem_kind_idx" ON "BillingItem"("kind");

-- CreateIndex
CREATE INDEX "BillingItemVersion_status_effectiveFrom_idx" ON "BillingItemVersion"("status", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "BillingItemVersion_itemId_version_key" ON "BillingItemVersion"("itemId", "version");

-- CreateIndex
CREATE INDEX "BillingBranchPrice_itemId_branchId_effectiveFrom_idx" ON "BillingBranchPrice"("itemId", "branchId", "effectiveFrom");

-- AddForeignKey
ALTER TABLE "BillingItemVersion" ADD CONSTRAINT "BillingItemVersion_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "BillingItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingBranchPrice" ADD CONSTRAINT "BillingBranchPrice_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "BillingItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingBranchPrice" ADD CONSTRAINT "BillingBranchPrice_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

