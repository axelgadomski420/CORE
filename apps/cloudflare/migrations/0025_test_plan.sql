-- CF-23: the 15 PLN gross TEST plan + the 5 PLN number top-up.
--
-- core_test_plans: one row per test purchase. A test is a one-time
-- payment for a fixed window (30 days): the organization talks to
-- CORE without buying a 99 PLN agent, under a hard cap of 30 AI
-- queries a day (core_query_usage). The plan row also carries the
-- SEPARATE, voluntary learning consent of the test deal: with the
-- consent CORE may learn from this account's conversations (LEARN /
-- Failure Memory); without it the test works identically, but
-- src/learn.ts skips the organization (src/testplan.ts
-- learningAllowed). The number for the test is NOT stored here —
-- it goes through the CF-15 number workflow (number_orders /
-- phone_numbers); the plan only remembers the order id the
-- activation filed.
CREATE TABLE core_test_plans (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'cancelled')),
  price_pln_gross INTEGER NOT NULL DEFAULT 15,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  number_order_id TEXT,
  learning_consent INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'payment_unconfigured',
  activation TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX core_test_plans_org_idx ON core_test_plans (organization_id, status, ends_at DESC);

-- One row per verified 5 PLN top-up: +7 days of test (and number)
-- validity. The economics are in core-media/CF23_ANALIZA.md: 5 PLN
-- gross does NOT cover a month of number rental, so a top-up is a
-- week, never a month — the product copy says exactly that.
CREATE TABLE core_test_topups (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  test_plan_id TEXT NOT NULL,
  days_added INTEGER NOT NULL DEFAULT 7,
  price_pln_gross INTEGER NOT NULL DEFAULT 5,
  payment_status TEXT NOT NULL DEFAULT 'payment_unconfigured',
  activation TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL
);
CREATE INDEX core_test_topups_org_idx ON core_test_topups (organization_id, created_at DESC);

-- The daily AI-query counter of the test plan: one row per
-- (organization, Warsaw day). Chat and voice turns count together
-- (a turn is a turn, whatever the channel); only organizations
-- with an active test plan are counted at all.
CREATE TABLE core_query_usage (
  organization_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  queries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, day_key)
);
