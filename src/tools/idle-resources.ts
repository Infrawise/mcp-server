import { getInfrawiseData } from "../client.js";
import { type IdleResource, type ToolRequestOptions, filterBySubscription } from "./types.js";

export async function getIdleResources(subscriptionFilter?: string, options: ToolRequestOptions = {}): Promise<IdleResource[]> {
  const data = await getInfrawiseData<IdleResource[]>("/idle-resources", options);
  const rows = Array.isArray(data) ? data : [];
  return filterBySubscription(rows, subscriptionFilter);
}
