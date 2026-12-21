-- Review marks for phone numbers shared by several leads (/leads/shared-numbers).
-- A new table only; no existing row changes.
CREATE TABLE "PhoneGroupReview" (
    "phoneKey" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "leadIds" TEXT[],
    "note" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneGroupReview_pkey" PRIMARY KEY ("phoneKey")
);

CREATE INDEX "PhoneGroupReview_verdict_idx" ON "PhoneGroupReview"("verdict");
