import type { Context, Next } from "hono";

export interface TenantInfo { tenantId: string; name?: string; avatar?: string }
export async function tenantMiddleware(c: Context, next: Next) {
  const tenantId = c.req.header("x-dev-user") || "default";
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(tenantId)) return c.text("Invalid workspace", 400);
  c.set("tenant", { tenantId } satisfies TenantInfo);
  return next();
}

export function getTenant(c: Context): TenantInfo {
  return c.get("tenant") ?? { tenantId: "default" };
}
export function getTenantId(c: Context): string { return getTenant(c).tenantId; }
