export type ProviderName = 'paystack' | 'flutterwave';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface InitializeInput {
  /** Our reference. The provider echoes it back in webhooks and verification. */
  reference: string;
  amountMinor: bigint;
  currency: string;
  customerEmail: string;
}

export interface InitializeResult {
  /** Where to send the customer to pay. */
  checkoutUrl: string;
}

/** What a webhook says happened. The payload is a hint, never the proof. */
export interface WebhookEvent {
  /** Stable per event, so a redelivery is recognised. */
  eventId: string;
  /** True when the event is about a charge reaching a final state. */
  isCharge: boolean;
  reference: string | null;
}

/** The provider's own answer, fetched from its API with our secret key. */
export interface VerifiedCharge {
  reference: string;
  status: 'succeeded' | 'failed' | 'pending';
  amountMinor: bigint;
  currency: string;
  feeMinor: bigint;
}

export interface PaymentProvider {
  readonly name: ProviderName;
  initialize(input: InitializeInput): Promise<InitializeResult>;
  /** Checks the webhook really came from the provider. Takes the raw bytes. */
  isAuthentic(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  parseWebhook(body: unknown): WebhookEvent;
  /** Null when the provider has no transaction for this reference (nobody tried to pay). */
  verify(reference: string): Promise<VerifiedCharge | null>;
}

/** The provider was unreachable or answered with something we cannot use. */
export class ProviderError extends Error {
  override name = 'ProviderError';
  constructor(
    readonly provider: ProviderName,
    message: string,
    readonly status?: number,
    /** The provider's own error text, when it sent one. */
    readonly providerMessage?: string,
  ) {
    super(`${provider}: ${message}`);
  }
}

export function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** JSON request with a timeout. Throws ProviderError on any failure. */
export async function callJson(
  provider: ProviderName,
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new ProviderError(provider, `request failed: ${(error as Error).message}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ProviderError(provider, 'response was not JSON', response.status);
  }
  if (!response.ok || typeof body !== 'object' || body === null) {
    const message = asRecord(body).message;
    throw new ProviderError(
      provider,
      `unexpected response (HTTP ${response.status})`,
      response.status,
      typeof message === 'string' ? message : undefined,
    );
  }
  return body as Record<string, unknown>;
}

/** True when a failed verify call means "no such transaction", not an outage. */
export function isNotFound(error: unknown): boolean {
  return (
    error instanceof ProviderError &&
    (error.status === 400 || error.status === 404) &&
    /not found|no transaction/i.test(error.providerMessage ?? '')
  );
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
