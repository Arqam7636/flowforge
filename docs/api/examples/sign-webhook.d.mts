export function signWebhook(secret: string, rawBody: string, timestamp?: number): string;
export function sendWebhook(
  url: string,
  secret: string,
  payload: unknown,
): Promise<{ status: number; body: unknown }>;
