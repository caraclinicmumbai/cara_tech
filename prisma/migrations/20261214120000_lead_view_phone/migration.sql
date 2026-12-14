-- `leads.viewPhone` (lib/rbac.ts): seeing a patient's full phone number is now a
-- capability, so telecallers can only reach a patient through Cara. Every role but
-- telecaller holds it by default. Roles an admin has customised keep their own list
-- verbatim, so the new capability is added to those that get it by default — the same
-- thing scripts/backfillRoleCapabilities.ts does, done here so the deploy needs no extra
-- step. Without this, a customised manager role would suddenly see masked numbers.
UPDATE "RolePermission"
SET "capabilities" = "capabilities" || '["leads.viewPhone"]'::jsonb
WHERE "role" IN ('front_desk', 'telecalling_head', 'branch_manager', 'sales_head',
                 'doctor', 'ot_team', 'post_sales_consultant', 'accounts')
  AND jsonb_typeof("capabilities") = 'array'
  AND NOT ("capabilities" ? 'leads.viewPhone');
