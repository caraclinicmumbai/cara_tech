-- The EMI partners named in the billing PRD (§3.4 PAY08). Admin can add or deactivate
-- partners later; this only makes sure the three exist on every database.
INSERT INTO "EmiPartner" ("id", "code", "name", "active", "createdAt") VALUES
  ('emi_bajaj',      'BAJAJ',      'Bajaj EMI',  true, CURRENT_TIMESTAMP),
  ('emi_arthsutra',  'ARTHSUTRA',  'Arthsutra',  true, CURRENT_TIMESTAMP),
  ('emi_fatakpay',   'FATAKPAY',   'Fatakpay',   true, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
