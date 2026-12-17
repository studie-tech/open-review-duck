// Unit modules validate configuration at import time but must not reach a
// developer or CI database. Port 1 is deliberately unusable for PostgreSQL.
const unitDatabaseUrl =
  "postgresql://unit-test:unit-test@127.0.0.1:1/reviewduck-unit-test";

process.env.DATABASE_URL = unitDatabaseUrl;
process.env.MIGRATION_DATABASE_URL = unitDatabaseUrl;

// Unit tests stand in for the database with stubs of its unit-row lookups, so
// they read review units from their rows; the integration suites cover
// reading them from versions.
process.env.REVIEW_UNIT_STORAGE = "legacy";
