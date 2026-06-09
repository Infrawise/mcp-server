import { getInfrawiseData } from "../client.js";
import { type SkuOptimization, type ToolRequestOptions, filterBySubscription } from "./types.js";

export async function getSkuOptimizations(subscriptionFilter?: string, options: ToolRequestOptions = {}): Promise<SkuOptimization[]> {
  const data = await getInfrawiseData<SkuOptimization[]>("/sku-optimizations", options);
  const rows = Array.isArray(data) ? data : [];
  return filterBySubscription(rows, subscriptionFilter);
}
