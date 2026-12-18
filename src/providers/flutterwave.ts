import { timingSafeEqual } from 'node:crypto';

import { majorToMinor, minorToMajor } from '../money.ts';
import {
  asRecord,
  callJson,
  header,
  isNotFound,
  ProviderError,
  type FetchLike,
  type InitializeInput,
  type InitializeResult,
  type PaymentProvider,
  type VerifiedCharge,
  type WebhookEvent,
} from './types.ts';

export interface FlutterwaveConfig {
  secretKey: string;
  /** The "secret hash" set in the dashboard. Flutterwave sends it back in `verif-hash`. */
  webhookHash: string;
  /** Where Flutterwave returns the customer after checkout. Required by its API. */
  redirectUrl: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/**
 * Flutterwave, v3 API. Unlike Paystack it speaks major units ("1500.50"), so
 * every amount is converted at this boundary and nowhere else. Webhooks carry
 * a shared secret in `verif-hash` instead of a signature of the body.
 */
export function createFlutterwave(config: FlutterwaveConfig): PaymentProvider {
  const baseUrl = config.baseUrl ?? 'https://api.flutterwave.com/v3';
  const fetchImpl: FetchLike = config.fetch ?? ((url, init) => fetch(url, init));
  const headers = {
    Authorization: `Bearer ${config.secretKey}`,
    'Content-Type': 'application/json',
  };

  return {
    name: 'flutterwave',

    async initialize(input: InitializeInput): Promise<InitializeResult> {
      const body = await callJson('flutterwave', fetchImpl, `${baseUrl}/payments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          tx_ref: input.reference,
          amount: minorToMajor(input.amountMinor),
          currency: input.currency,
          redirect_url: config.redirectUrl,
          customer: { email: input.customerEmail },
        }),
      });
      const link = asRecord(body.data).link;
      if (body.status !== 'success' || typeof link !== 'string') {
        throw new ProviderError('flutterwave', 'initialize did not return a checkout link');
      }
      return { checkoutUrl: link };
    },

    isAuthentic(_rawBody, requestHeaders): boolean {
      const given = header(requestHeaders, 'verif-hash');
      if (!given || !config.webhookHash) return false;
      const a = Buffer.from(given, 'utf8');
      const b = Buffer.from(config.webhookHash, 'utf8');
      return a.length === b.length && timingSafeEqual(a, b);
    },

    parseWebhook(body): WebhookEvent {
      const event = asRecord(body);
      const data = asRecord(event.data);
      const type = typeof event.event === 'string' ? event.event : 'unknown';
      const reference = typeof data.tx_ref === 'string' ? data.tx_ref : null;
      return {
        eventId: `${type}:${String(data.id ?? reference ?? 'none')}`,
        isCharge: type === 'charge.completed',
        reference,
      };
    },

    async verify(reference: string): Promise<VerifiedCharge | null> {
      // Flutterwave only has a transaction once the customer attempts to pay.
      let body: Record<string, unknown>;
      try {
        body = await callJson(
          'flutterwave',
          fetchImpl,
          `${baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
          { method: 'GET', headers },
        );
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const data = asRecord(body.data);
      if (body.status !== 'success' || typeof data.status !== 'string') {
        throw new ProviderError('flutterwave', 'verify returned no transaction');
      }
      return {
        reference: String(data.tx_ref ?? reference),
        status: mapStatus(data.status),
        amountMinor: majorToMinor(data.amount as string | number),
        currency: String(data.currency ?? ''),
        feeMinor: data.app_fee == null ? 0n : majorToMinor(data.app_fee as string | number),
      };
    },
  };
}

function mapStatus(status: string): VerifiedCharge['status'] {
  if (status === 'successful') return 'succeeded';
  if (status === 'failed') return 'failed';
  return 'pending';
}
