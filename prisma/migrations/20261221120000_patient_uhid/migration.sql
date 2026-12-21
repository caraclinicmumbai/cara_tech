-- Permanent patient ID on every lead (Lead.uhid), e.g. CARA-2026-004812: the year the
-- record was created (IST) and a serial that never resets and is never reused.
--
-- Existing leads are numbered in the order they were created. New leads get the next
-- number from the database itself (next_patient_uhid()), so every path that creates a
-- lead — intake, WhatsApp, calls, bookings, imports — is covered without code changes.
-- The table is locked while the column is filled so a lead created mid-migration can't
-- be left without an ID or take a number twice.

CREATE SEQUENCE "patient_uhid_seq";

CREATE FUNCTION next_patient_uhid() RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT 'CARA-' || to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY') || '-'
         || lpad(n::text, greatest(6, length(n::text)), '0')
  FROM (SELECT nextval('patient_uhid_seq') AS n) s
$$;

LOCK TABLE "Lead" IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE "Lead" ADD COLUMN "uhid" TEXT;

WITH ordered AS (
  SELECT id, "createdAt", row_number() OVER (ORDER BY "createdAt", id) AS n FROM "Lead"
)
UPDATE "Lead" l
SET "uhid" = 'CARA-' || to_char(o."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata', 'YYYY') || '-'
             || lpad(o.n::text, greatest(6, length(o.n::text)), '0')
FROM ordered o
WHERE o.id = l.id;

SELECT setval('patient_uhid_seq', GREATEST((SELECT count(*) FROM "Lead"), 1), (SELECT count(*) FROM "Lead") > 0);

ALTER TABLE "Lead" ALTER COLUMN "uhid" SET DEFAULT next_patient_uhid();
ALTER TABLE "Lead" ALTER COLUMN "uhid" SET NOT NULL;

CREATE UNIQUE INDEX "Lead_uhid_key" ON "Lead"("uhid");
