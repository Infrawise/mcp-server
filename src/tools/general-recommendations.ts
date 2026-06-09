import { getInfrawiseData } from "../client.js";
import { type GeneralRecommendation, type ToolRequestOptions, filterBySubscription } from "./types.js";

export async function getGeneralRecommendations(
  subscriptionFilter?: string,
  options: ToolRequestOptions = {},
): Promise<GeneralRecommendation[]> {
  const data = await getInfrawiseData<GeneralRecommendation[]>("/general-recommendations", options);
  const rows = Array.isArray(data) ? data : [];
  return filterBySubscription(rows, subscriptionFilter);
}
