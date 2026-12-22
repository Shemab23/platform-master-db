import type { TenantReport } from "../services/tenants.js";

export interface Summarizer {
  summarize(report: TenantReport): Promise<string> | string;
}

export class PlaceholderSummarizer implements Summarizer {
  summarize(report: TenantReport): string {
    const { tenant, connectionHealth, recentAuditActions } = report;

    const enabledFlags = Object.entries(tenant.featureFlags)
      .filter(([, enabled]) => enabled)
      .map(([key]) => key);

    const disabledFlags = Object.entries(tenant.featureFlags)
      .filter(([, enabled]) => !enabled)
      .map(([key]) => key);

    const healthLine = connectionHealth.ok
      ? `Healthy (${connectionHealth.latencyMs}ms)`
      : `Unreachable (${connectionHealth.error ?? "unknown error"})`;

    const auditLines =
      recentAuditActions.length === 0
        ? ["  - No recent audit events recorded"]
        : recentAuditActions.map(
            (item) =>
              `  - [${item.createdAt}] ${item.action} by ${item.actor} ${JSON.stringify(item.details)}`,
          );

    return [
      `=== Tenant Health & Activity Report ===`,
      `Tenant:      ${tenant.name} (${tenant.slug})`,
      `Status:      ${tenant.status} · Tier: ${tenant.planTier}`,
      `DB Health:   ${healthLine}`,
      `Enabled:     ${enabledFlags.length > 0 ? enabledFlags.join(", ") : "none"}`,
      `Disabled:    ${disabledFlags.length > 0 ? disabledFlags.join(", ") : "none"}`,
      `Recent Audit Log (last ${recentAuditActions.length}):`,
      ...auditLines,
    ].join("\n");
  }
}

export const defaultSummarizer: Summarizer = new PlaceholderSummarizer();
