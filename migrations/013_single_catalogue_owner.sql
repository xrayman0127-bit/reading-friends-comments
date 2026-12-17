-- Enforce exactly one primary owner for the Reading Friends catalogue.
-- The owner account is created only through the secret-gated one-time bootstrap route.
CREATE UNIQUE INDEX IF NOT EXISTS idx_rf_single_catalogue_owner
  ON rf_admin_users(role)
  WHERE role = 'owner';
