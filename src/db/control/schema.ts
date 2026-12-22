import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
// hy
export const tenantStatus = pgEnum("tenant_status", ["ACTIVE", "SUSPENDED"]);

export const planTier = pgEnum("plan_tier", ["SILO", "POOL"]);

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  status: tenantStatus("status").notNull().default("ACTIVE"),
  planTier: planTier("plan_tier").notNull().default("POOL"),
  featureFlags: jsonb("feature_flags")
    .$type<Record<string, boolean>>()
    .notNull()
    .default({}),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const tenantConnections = pgTable(
  "tenant_connections",
  {
    tenantId: uuid("tenant_id")
      .primaryKey()
      .references(() => tenants.id, { onDelete: "cascade" }),
    encryptedDbUrl: text("encrypted_db_url").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    urlFingerprint: text("url_fingerprint").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("tenant_connections_fingerprint_idx").on(table.urlFingerprint),
  ],
);

export const globalUsers = pgTable("global_users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  defaultTenantId: uuid("default_tenant_id").references(() => tenants.id, {
    onDelete: "set null",
  }),
  isSuperAdmin: boolean("is_super_admin").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const platformAuditLogs = pgTable(
  "platform_audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    tenantId: uuid("tenant_id").references(() => tenants.id, {
      onDelete: "set null",
    }),
    details: jsonb("details")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("platform_audit_logs_tenant_idx").on(table.tenantId),
    index("platform_audit_logs_created_at_idx").on(table.createdAt),
  ],
);

export const featureFlagsCatalog = pgTable("feature_flags", {
  key: text("key").primaryKey(),
  label: text("label").notNull(),
  description: text("description").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type FeatureFlagDefinition = typeof featureFlagsCatalog.$inferSelect;
export type NewFeatureFlagDefinition = typeof featureFlagsCatalog.$inferInsert;
export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;
export type TenantConnection = typeof tenantConnections.$inferSelect;
export type NewTenantConnection = typeof tenantConnections.$inferInsert;
export type GlobalUser = typeof globalUsers.$inferSelect;
export type NewGlobalUser = typeof globalUsers.$inferInsert;
export type PlatformAuditLog = typeof platformAuditLogs.$inferSelect;
export type NewPlatformAuditLog = typeof platformAuditLogs.$inferInsert;
