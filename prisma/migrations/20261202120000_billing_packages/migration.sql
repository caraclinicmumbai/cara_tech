-- AlterTable
ALTER TABLE "BillingInvoiceLine" ADD COLUMN     "packageGroup" TEXT,
ADD COLUMN     "packageVersionId" TEXT;

-- AlterTable
ALTER TABLE "BillingPreviewLine" ADD COLUMN     "packageGroup" TEXT,
ADD COLUMN     "packageVersionId" TEXT,
ADD COLUMN     "priceMode" TEXT;

-- CreateTable
CREATE TABLE "BillingPackage" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingPackage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPackageVersion" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "name" TEXT NOT NULL,
    "description" TEXT,
    "validityDays" INTEGER,
    "cancellationTerms" TEXT,
    "branchIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "BillingPackageVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingPackageComponent" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "units" INTEGER NOT NULL,
    "allocatedUnitBase" DECIMAL(14,2) NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BillingPackageComponent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PatientPackage" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "packageGroup" TEXT NOT NULL,
    "packageVersionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "sellingBranchId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "validFrom" DATE NOT NULL,
    "validUntil" DATE,
    "originalValidUntil" DATE,
    "cancellationTerms" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PatientPackage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PatientPackageItem" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "itemVersionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "unitsGranted" INTEGER NOT NULL,
    "totalValue" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "PatientPackageItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PackageUnitEvent" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "units" INTEGER NOT NULL,
    "appointmentId" TEXT,
    "encounterId" TEXT,
    "branchId" TEXT,
    "value" DECIMAL(14,2),
    "signedById" TEXT,
    "reversesId" TEXT,
    "reason" TEXT,
    "sourceKey" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PackageUnitEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PatientPackageChange" (
    "id" TEXT NOT NULL,
    "packageId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "newValidUntil" DATE,
    "reason" TEXT NOT NULL,
    "requestedById" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,

    CONSTRAINT "PatientPackageChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingPackage_code_key" ON "BillingPackage"("code");

-- CreateIndex
CREATE INDEX "BillingPackageVersion_status_effectiveFrom_idx" ON "BillingPackageVersion"("status", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "BillingPackageVersion_packageId_version_key" ON "BillingPackageVersion"("packageId", "version");

-- CreateIndex
CREATE INDEX "BillingPackageComponent_versionId_idx" ON "BillingPackageComponent"("versionId");

-- CreateIndex
CREATE INDEX "PatientPackage_leadId_idx" ON "PatientPackage"("leadId");

-- CreateIndex
CREATE UNIQUE INDEX "PatientPackage_invoiceId_packageGroup_key" ON "PatientPackage"("invoiceId", "packageGroup");

-- CreateIndex
CREATE INDEX "PatientPackageItem_packageId_idx" ON "PatientPackageItem"("packageId");

-- CreateIndex
CREATE INDEX "PatientPackageItem_itemId_idx" ON "PatientPackageItem"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "PackageUnitEvent_reversesId_key" ON "PackageUnitEvent"("reversesId");

-- CreateIndex
CREATE UNIQUE INDEX "PackageUnitEvent_sourceKey_key" ON "PackageUnitEvent"("sourceKey");

-- CreateIndex
CREATE INDEX "PackageUnitEvent_itemId_idx" ON "PackageUnitEvent"("itemId");

-- CreateIndex
CREATE INDEX "PackageUnitEvent_appointmentId_idx" ON "PackageUnitEvent"("appointmentId");

-- CreateIndex
CREATE INDEX "PatientPackageChange_packageId_status_idx" ON "PatientPackageChange"("packageId", "status");

-- AddForeignKey
ALTER TABLE "BillingPackageVersion" ADD CONSTRAINT "BillingPackageVersion_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "BillingPackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingPackageComponent" ADD CONSTRAINT "BillingPackageComponent_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "BillingPackageVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PatientPackage" ADD CONSTRAINT "PatientPackage_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PatientPackageItem" ADD CONSTRAINT "PatientPackageItem_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "PatientPackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageUnitEvent" ADD CONSTRAINT "PackageUnitEvent_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "PatientPackageItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PatientPackageChange" ADD CONSTRAINT "PatientPackageChange_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "PatientPackage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

