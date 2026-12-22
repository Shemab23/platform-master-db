import * as p from "@clack/prompts";
import { eq } from "drizzle-orm";
import { hashPassword } from "../auth/password.js";
import { controlDb, controlPool } from "../db/control/client.js";
import { globalUsers, platformAuditLogs } from "../db/control/schema.js";
import { listTenants } from "../services/tenants.js";

function abortIfCancelled<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    p.cancel("User creation cancelled.");
    process.exit(0);
  }
  return value as Exclude<T, symbol>;
}

async function main(): Promise<void> {
  p.intro("Create Platform or Tenant User");

  const role = abortIfCancelled(
    await p.select<"SUPER_ADMIN" | "TENANT_USER">({
      message: "Which kind of user do you want to create?",
      options: [
        {
          value: "TENANT_USER",
          label: "Tenant User",
          hint: "Belongs to a specific tenant and can log into the API",
        },
        {
          value: "SUPER_ADMIN",
          label: "Platform Super Admin",
          hint: "is_super_admin = true, no default tenant",
        },
      ],
    }),
  );

  let defaultTenantId: string | null = null;
  let tenantSlugLabel = "none (super admin)";

  if (role === "TENANT_USER") {
    const allTenants = await listTenants();
    if (allTenants.length === 0) {
      p.log.error(
        "No tenants exist yet. Run `npm run cli:tenant:create` first.",
      );
      process.exitCode = 1;
      return;
    }

    const chosenTenantId = abortIfCancelled(
      await p.select<string>({
        message: "Select the tenant this user belongs to",
        options: allTenants.map((t) => ({
          value: t.id,
          label: `${t.name} (${t.slug})`,
          hint: `${t.status} · ${t.planTier}`,
        })),
      }),
    );

    const chosenTenant = allTenants.find((t) => t.id === chosenTenantId);
    defaultTenantId = chosenTenantId;
    tenantSlugLabel = chosenTenant
      ? `${chosenTenant.name} (${chosenTenant.slug})`
      : chosenTenantId;
  }

  const rawEmail = abortIfCancelled(
    await p.text({
      message: "User email address",
      placeholder:
        role === "TENANT_USER" ? "user@tenant.com" : "admin@yourdomain.com",
      validate(value = "") {
        const normalized = value.trim().toLowerCase();
        if (!normalized) return "Email is required.";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
          return "Enter a valid email address.";
        }
      },
    }),
  );

  const email = rawEmail.trim().toLowerCase();

  const existing = await controlDb
    .select({ id: globalUsers.id })
    .from(globalUsers)
    .where(eq(globalUsers.email, email))
    .limit(1);

  if (existing.length > 0) {
    p.log.error(`A user with email "${email}" already exists.`);
    process.exitCode = 1;
    return;
  }

  const password = abortIfCancelled(
    await p.password({
      message: "Password (min 8 characters, input hidden)",
      validate(value = "") {
        if (value.length < 8) {
          return "Password must be at least 8 characters long.";
        }
      },
    }),
  );

  const confirmPassword = abortIfCancelled(
    await p.password({
      message: "Confirm password",
      validate(value = "") {
        if (value !== password) {
          return "Passwords do not match.";
        }
      },
    }),
  );

  void confirmPassword;

  const isSuperAdmin = role === "SUPER_ADMIN";
  const spinner = p.spinner();
  spinner.start("Hashing password and saving user...");

  try {
    const passwordHash = await hashPassword(password);

    const created = await controlDb.transaction(async (tx) => {
      const [user] = await tx
        .insert(globalUsers)
        .values({
          email,
          passwordHash,
          defaultTenantId,
          isSuperAdmin,
        })
        .returning({
          id: globalUsers.id,
          email: globalUsers.email,
          defaultTenantId: globalUsers.defaultTenantId,
          isSuperAdmin: globalUsers.isSuperAdmin,
        });

      if (!user) {
        throw new Error("Failed to insert user");
      }

      await tx.insert(platformAuditLogs).values({
        actor: "cli:admin-create",
        action: isSuperAdmin ? "SUPER_ADMIN_CREATED" : "TENANT_USER_CREATED",
        tenantId: defaultTenantId,
        details: {
          userId: user.id,
          email: user.email,
          isSuperAdmin: user.isSuperAdmin,
        },
      });

      return user;
    });

    spinner.stop("User created successfully.");
    p.note(
      [
        `ID:          ${created.id}`,
        `Email:       ${created.email}`,
        `Tenant:      ${tenantSlugLabel}`,
        `Super Admin: ${created.isSuperAdmin}`,
      ].join("\n"),
      "User Summary",
    );
    p.outro("Done!");
  } catch (err: unknown) {
    spinner.stop("Failed to create user.");
    const msg = err instanceof Error ? err.message : String(err);
    p.log.error(msg);
    process.exitCode = 1;
  }
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await controlPool.end();
  });
