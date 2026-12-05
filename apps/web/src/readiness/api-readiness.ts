import { apiHealthSchema } from "@relaydesk/contracts";

export async function checkApiReadiness(signal: AbortSignal, request = fetch): Promise<boolean> {
  const response = await request("/api/v1/health/ready", {
    signal,
    cache: "no-store",
    headers: { Accept: "application/json" },
  });

  if (response.status !== 200) {
    return false;
  }

  const payload: unknown = await response.json();
  const result = apiHealthSchema.safeParse(payload);
  return result.success && result.data.status === "ok";
}
