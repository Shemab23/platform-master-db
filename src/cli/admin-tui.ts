import { execFile } from "node:child_process";
import { promisify, styleText } from "node:util";
import * as p from "@clack/prompts";
import { defaultSummarizer } from "../ai/summarizer.js";
import { controlPool } from "../db/control/client.js";
import {
  buildTenantReport,
  checkConnection,
  listAvailableFlags,
  listTenants,
  registerFeatureFlag,
  removeFeatureFlag,
  setFlag,
  setStatus,
  type TenantSummary,
} from "../services/tenants.js";

const execFileAsync = promisify(execFile);

function isCancelled(value: unknown): value is symbol {
  return p.isCancel(value);
}

function formatStatus(status: "ACTIVE" | "SUSPENDED"): string {
  return status === "ACTIVE"
    ? styleText("green", "● ACTIVE")
    : styleText("red", "● SUSPENDED");
}

function formatFlagState(enabled: boolean): string {
  return enabled ? styleText("green", "ON") : styleText("dim", "OFF");
}

function formatTenantBadge(tenant: TenantSummary): string {
  const activeFlags = Object.values(tenant.featureFlags).filter(Boolean).length;
  const tierBadge =
    tenant.planTier === "SILO"
      ? styleText("magenta", "SILO")
      : styleText("cyan", "POOL");

  return `${formatStatus(tenant.status)} · ${tierBadge} · ${styleText("yellow", `${activeFlags} flag(s)`)}`;
}

async function runTask<T>(
  pendingMsg: string,
  task: () => Promise<T>,
  onSuccess?: (result: T) => string,
): Promise<T | undefined> {
  const spinner = p.spinner();
  spinner.start(pendingMsg);
  try {
    const result = await task();
    spinner.stop(onSuccess ? onSuccess(result) : "Done.");
    return result;
  } catch (err: unknown) {
    spinner.stop(styleText("red", "Action failed."));
    p.log.error(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

async function runTenantMigrationCli(slug: string): Promise<string> {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const { stdout, stderr } = await execFileAsync(
    npmCmd,
    ["run", "cli:tenant:migrate", "--", "--tenant", slug],
    { cwd: process.cwd() },
  );
  return [stdout, stderr].filter(Boolean).join("\n").trim();
}

async function manageFlagCatalog(): Promise<void> {
  while (true) {
    const flags = await listAvailableFlags();

    const choice = await p.select<"add" | "remove" | "back">({
      message: `${styleText("bold", "Feature Flag Catalog")} (${flags.length} registered)`,
      options: [
        {
          value: "add",
          label: `${styleText("green", "+")} Add a new feature flag`,
          hint: "Register a custom key available to all tenants",
        },
        {
          value: "remove",
          label: `${styleText("red", "−")} Remove a feature flag`,
          hint: "Deletes flag from catalog and strips it from all tenants",
        },
        { value: "back", label: "← Back to main menu" },
      ],
    });

    if (isCancelled(choice) || choice === "back") return;

    if (choice === "add") {
      const key = await p.text({
        message: "Flag key (lowercase letters, numbers, underscores)",
        placeholder: "pos_offline",
        validate(value = "") {
          const trimmed = value.trim().toLowerCase();
          if (!/^[a-z][a-z0-9_]{1,49}$/.test(trimmed)) {
            return "Use 2–50 lowercase letters, numbers, or underscores (must start with a letter).";
          }
          if (flags.some((f) => f.key === trimmed)) {
            return `Flag "${trimmed}" already exists.`;
          }
        },
      });
      if (isCancelled(key)) continue;

      const label = await p.text({
        message: "Human-readable label",
        placeholder: "Offline POS Mode",
        validate(value = "") {
          if (!value.trim()) return "Label is required.";
        },
      });
      if (isCancelled(label)) continue;

      const description = await p.text({
        message: "Short description (optional)",
        placeholder: "Allow local sales queueing without internet",
      });
      if (isCancelled(description)) continue;

      await runTask(
        "Registering feature flag...",
        () => registerFeatureFlag({ key, label, description }, "cli:admin-tui"),
        (created) => `Registered "${created.label}" (${created.key}).`,
      );
    } else if (choice === "remove") {
      if (flags.length === 0) {
        p.log.warn("No flags registered.");
        continue;
      }

      const targetKey = await p.select<string>({
        message: "Select a feature flag to delete permanently",
        options: [
          ...flags.map((f) => ({
            value: f.key,
            label: `${f.label} (${f.key})`,
            hint: f.description,
          })),
          { value: "__cancel__", label: "Cancel" },
        ],
      });
      if (isCancelled(targetKey) || targetKey === "__cancel__") continue;

      const confirmed = await p.confirm({
        message: `Delete "${targetKey}" from the catalog AND strip it from every tenant?`,
        initialValue: false,
      });
      if (isCancelled(confirmed) || !confirmed) {
        p.log.info("Removal cancelled.");
        continue;
      }

      await runTask(
        `Removing "${targetKey}" from catalog and tenants...`,
        () => removeFeatureFlag(targetKey, "cli:admin-tui"),
        (res) =>
          `Removed "${res.removedKey}" (stripped from ${res.affectedTenants} tenant(s)).`,
      );
    }
  }
}

async function manageTenant(tenantId: string): Promise<void> {
  while (true) {
    const allTenants = await listTenants();
    const tenant = allTenants.find((t) => t.id === tenantId);

    if (!tenant) {
      p.log.error("Tenant no longer exists.");
      return;
    }

    const action = await p.select<
      "details" | "check" | "status" | "flag" | "migrate" | "back"
    >({
      message: `${styleText("bold", tenant.name)} (${tenant.slug}) — ${formatTenantBadge(tenant)}`,
      options: [
        { value: "details", label: "View details & audit summary" },
        { value: "check", label: "Check database connection" },
        {
          value: "status",
          label:
            tenant.status === "ACTIVE"
              ? styleText("red", "Suspend tenant")
              : styleText("green", "Reactivate tenant"),
        },
        { value: "flag", label: "Toggle a feature flag" },
        { value: "migrate", label: "Run migrations for this tenant" },
        { value: "back", label: "← Back to tenant list" },
      ],
    });

    if (isCancelled(action) || action === "back") return;

    if (action === "details") {
      const summary = await runTask(
        "Building tenant report...",
        async () => {
          const report = await buildTenantReport(tenant.id, "cli:admin-tui");
          return await defaultSummarizer.summarize(report);
        },
        () => "Report ready.",
      );
      if (summary) p.note(summary, `${tenant.name} — Report`);
    } else if (action === "check") {
      const res = await runTask(
        `Pinging ${tenant.slug} database...`,
        () => checkConnection(tenant.id, "cli:admin-tui"),
        (r) =>
          r.ok
            ? `Connection healthy (${r.latencyMs}ms).`
            : styleText("red", `Connection failed (${r.latencyMs}ms).`),
      );
      if (res && !res.ok) {
        p.log.error(res.error ?? "Unknown database connection error");
      }
    } else if (action === "status") {
      const nextStatus = tenant.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";

      if (nextStatus === "SUSPENDED") {
        const confirmed = await p.confirm({
          message: `Suspend "${tenant.name}" (${tenant.slug})? Active users will be blocked within 30s.`,
          initialValue: false,
        });
        if (isCancelled(confirmed) || !confirmed) {
          p.log.info("Suspension cancelled.");
          continue;
        }
      }

      await runTask(
        `Updating status to ${nextStatus}...`,
        () => setStatus(tenant.id, nextStatus, "cli:admin-tui"),
        () => `Tenant status set to ${nextStatus}.`,
      );
    } else if (action === "flag") {
      const availableFlags = await listAvailableFlags();

      const chosenFlag = await p.select<string>({
        message: "Select a feature flag to toggle",
        options: [
          ...availableFlags.map((f) => {
            const currentVal = tenant.featureFlags[f.key] === true;
            return {
              value: f.key,
              label: `${f.label} (${f.key}) — ${formatFlagState(currentVal)}`,
              hint: f.description,
            };
          }),
          { value: "__cancel__", label: "Cancel" },
        ],
      });
      if (isCancelled(chosenFlag) || chosenFlag === "__cancel__") continue;

      const nextEnabled = !(tenant.featureFlags[chosenFlag] === true);

      await runTask(
        `Setting "${chosenFlag}" to ${nextEnabled ? "ON" : "OFF"}...`,
        () => setFlag(tenant.id, chosenFlag, nextEnabled, "cli:admin-tui"),
        () => `Flag "${chosenFlag}" is now ${nextEnabled ? "ON" : "OFF"}.`,
      );
    } else if (action === "migrate") {
      const output = await runTask(
        `Running migrations for ${tenant.slug}...`,
        () => runTenantMigrationCli(tenant.slug),
        () => "Migration finished.",
      );
      if (output) p.note(output, "Migration Output");
    }
  }
}

async function main(): Promise<void> {
  p.intro(
    styleText(["bgCyan", "black"], " Platform Master DB — Admin Console "),
  );

  const [initialTenants, initialFlags] = await Promise.all([
    listTenants(),
    listAvailableFlags(),
  ]);
  const activeCount = initialTenants.filter(
    (t) => t.status === "ACTIVE",
  ).length;
  const suspendedCount = initialTenants.length - activeCount;

  p.note(
    [
      `Tenants: ${styleText("bold", String(initialTenants.length))} total (${styleText("green", `${activeCount} active`)}, ${styleText("red", `${suspendedCount} suspended`)})`,
      `Flags:   ${styleText("bold", String(initialFlags.length))} registered in catalog`,
    ].join("\n"),
    "Platform Overview",
  );

  while (true) {
    const allTenants = await listTenants();

    const selectedId = await p.select<string>({
      message: "Select a tenant or platform action",
      options: [
        ...allTenants.map((t) => ({
          value: t.id,
          label: `${t.name} (${t.slug})`,
          hint: formatTenantBadge(t),
        })),
        {
          value: "__flags__",
          label: `${styleText("cyan", "⚙")} Manage Feature Flag Catalog (Add / Remove)`,
          hint: "Register new flags or remove obsolete ones across all tenants",
        },
        { value: "__exit__", label: styleText("dim", "Exit Admin Console") },
      ],
    });

    if (isCancelled(selectedId) || selectedId === "__exit__") break;

    if (selectedId === "__flags__") {
      await manageFlagCatalog();
      continue;
    }

    await manageTenant(selectedId);
  }

  p.outro("Admin console closed.");
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await controlPool.end();
  });
