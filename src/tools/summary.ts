import { ensureTenantReady } from "../client.js";
import { getGeneralRecommendations } from "./general-recommendations.js";
import { getIdleResources } from "./idle-resources.js";
import { getSkuOptimizations } from "./sku-optimizations.js";
import { toNumber } from "./types.js";

interface SavingsBucket {
  count: number;
  totalMonthlySavings: number;
  totalAnnualSavings: number;
}

interface IdleSavingsBucket extends SavingsBucket {
  highRisk: number;
  mediumRisk: number;
  lowRisk: number;
}

export interface SavingsSummary {
  idleResources: IdleSavingsBucket;
  skuOptimizations: SavingsBucket;
  generalRecommendations: SavingsBucket;
  grandTotal: {
    totalMonthlySavings: number;
    totalAnnualSavings: number;
  };
  subscription: string;
  generatedAt: string;
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function getSavingsSummary(subscriptionFilter?: string): Promise<SavingsSummary> {
  const accessToken = await ensureTenantReady();
  const [idleResources, skuOptimizations, generalRecommendations] = await Promise.all([
    getIdleResources(subscriptionFilter, { accessToken, skipTenantCheck: true }),
    getSkuOptimizations(subscriptionFilter, { accessToken, skipTenantCheck: true }),
    getGeneralRecommendations(subscriptionFilter, { accessToken, skipTenantCheck: true }),
  ]);

  const idleMonthly = idleResources.reduce((sum, item) => sum + toNumber(item.monthlyCost), 0);
  const idleAnnual = idleResources.reduce((sum, item) => {
    const annual = toNumber(item.annualCost);
    if (annual > 0) {
      return sum + annual;
    }
    return sum + toNumber(item.monthlyCost) * 12;
  }, 0);

  const skuMonthly = skuOptimizations.reduce((sum, item) => sum + toNumber(item.monthlySavings), 0);
  const skuAnnual = skuOptimizations.reduce((sum, item) => {
    const annual = toNumber(item.annualSavings);
    if (annual > 0) {
      return sum + annual;
    }
    return sum + toNumber(item.monthlySavings) * 12;
  }, 0);

  const generalMonthly = generalRecommendations.reduce((sum, item) => sum + toNumber(item.estimatedMonthlySavings), 0);
  const generalAnnual = generalRecommendations.reduce((sum, item) => {
    const annual = toNumber(item.estimatedAnnualSavings);
    if (annual > 0) {
      return sum + annual;
    }
    return sum + toNumber(item.estimatedMonthlySavings) * 12;
  }, 0);

  const idleRiskCounts = idleResources.reduce(
    (acc, item) => {
      const risk = (item.riskLevel ?? "").toLowerCase();
      if (risk === "high") {
        acc.highRisk += 1;
      } else if (risk === "medium") {
        acc.mediumRisk += 1;
      } else if (risk === "low") {
        acc.lowRisk += 1;
      }
      return acc;
    },
    { highRisk: 0, mediumRisk: 0, lowRisk: 0 },
  );

  const grandMonthly = idleMonthly + skuMonthly + generalMonthly;
  const grandAnnual = idleAnnual + skuAnnual + generalAnnual;

  return {
    idleResources: {
      count: idleResources.length,
      totalMonthlySavings: roundCurrency(idleMonthly),
      totalAnnualSavings: roundCurrency(idleAnnual),
      highRisk: idleRiskCounts.highRisk,
      mediumRisk: idleRiskCounts.mediumRisk,
      lowRisk: idleRiskCounts.lowRisk,
    },
    skuOptimizations: {
      count: skuOptimizations.length,
      totalMonthlySavings: roundCurrency(skuMonthly),
      totalAnnualSavings: roundCurrency(skuAnnual),
    },
    generalRecommendations: {
      count: generalRecommendations.length,
      totalMonthlySavings: roundCurrency(generalMonthly),
      totalAnnualSavings: roundCurrency(generalAnnual),
    },
    grandTotal: {
      totalMonthlySavings: roundCurrency(grandMonthly),
      totalAnnualSavings: roundCurrency(grandAnnual),
    },
    subscription: subscriptionFilter ?? "all",
    generatedAt: new Date().toISOString(),
  };
}
