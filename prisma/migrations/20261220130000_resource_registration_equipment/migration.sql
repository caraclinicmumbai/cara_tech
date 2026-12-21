-- Optional details on scheduling resources: a doctor's medical registration number, and an
-- equipment's serial number, servicing contract and next calibration date. New nullable
-- columns only; existing rows are unchanged.
ALTER TABLE "Resource" ADD COLUMN "registrationNo" TEXT,
ADD COLUMN "serialNumber" TEXT,
ADD COLUMN "serviceContract" TEXT,
ADD COLUMN "calibrationDueAt" DATE;
