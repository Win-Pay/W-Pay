-- Distinguish off-chain refund approval (APPROVED) from on-chain execution
-- (EXECUTED) so remaining refundable balance calculations never double-count
-- executed refunds and the indexer can finalize APPROVED rows on confirmation.
ALTER TYPE "RefundStatus" ADD VALUE IF NOT EXISTS 'EXECUTED';
