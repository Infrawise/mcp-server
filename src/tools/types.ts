export interface IdleResource {
  resourceId?: string;
  resourceName?: string;
  resourceType?: string;
  monthlyCost?: number | null;
  annualCost?: number | null;
  lastActivityDays?: number | null;
  utilizationPercent?: number | null;
  recommendation?: string;
  reason?: string;
  riskLevel?: string;
  difficulty?: string;
}

export interface SkuOptimization {
  resourceId?: string;
  resourceName?: string;
  resourceType?: string;
  currentSku?: string;
  recommendedSku?: string;
  currentMonthlyCost?: number | null;
  projectedMonthlyCost?: number | null;
  monthlySavings?: number | null;
  annualSavings?: number | null;
  reason?: string;
  riskLevel?: string;
  difficulty?: string;
}

export interface GeneralRecommendation {
  resourceId?: string;
  resourceName?: string;
  resourceType?: string;
  category?: string;
  title?: string;
  reason?: string;
  estimatedMonthlySavings?: number | null;
  estimatedAnnualSavings?: number | null;
  impact?: string;
  riskLevel?: string;
  difficulty?: string;
}

export interface ToolFilterInput {
  subscription_filter?: string;
}

export interface ToolRequestOptions {
  accessToken?: string;
  skipTenantCheck?: boolean;
}

export function extractSubscriptionId(resourceId: string | undefined): string | null {
  if (!resourceId) {
    return null;
  }

  const match = resourceId.match(/\/subscriptions\/([^/]+)/i);
  return match?.[1]?.toLowerCase() ?? null;
}

export function filterBySubscription<T extends { resourceId?: string }>(
  items: T[],
  subscriptionFilter?: string,
): T[] {
  if (!subscriptionFilter) {
    return items;
  }
  const normalized = subscriptionFilter.trim().toLowerCase();
  return items.filter((item) => extractSubscriptionId(item.resourceId) === normalized);
}

export function toNumber(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
