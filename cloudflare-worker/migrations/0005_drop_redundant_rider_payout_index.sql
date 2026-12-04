-- rider_payout_allocations.earning_id is already UNIQUE, so SQLite maintains
-- an automatic index that services correlated allocation lookups.
-- Remove the redundant secondary index created by migration 0004.
DROP INDEX IF EXISTS idx_rider_payout_allocations_earning;
