-- Whether a tenant's organization may place orders. TenantSuspended and TenantReactivated set it; status_version is the
-- version of the event that did (DM-04), and an event applies only with a higher one, so a late or repeated event
-- changes nothing. A tenant no event has touched is active at version 0.
ALTER TABLE shared.tenant_registry
  ADD COLUMN status         text    NOT NULL DEFAULT 'active',
  ADD COLUMN status_version integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT tenant_registry_status_valid CHECK (status IN ('active', 'suspended')),
  ADD CONSTRAINT tenant_registry_status_version_nonnegative CHECK (status_version >= 0);
