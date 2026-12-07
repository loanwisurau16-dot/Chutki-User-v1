-- Only one payment attempt may be active for a gateway + checkout's primary order.
-- Failed, expired, successful and disputed attempts remain in history, but cannot
-- race another still-active attempt into a double charge.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_active_gateway_attempt
  ON payments(UPPER(gateway),order_id)
  WHERE UPPER(gateway) IN ('PAYTM','FAMGATEWAY')
    AND LOWER(status) IN ('initiating','initiated','pending');
