import { createHmac, timingSafeEqual } from 'node:crypto';

import { minorToJson, toMinor } from '../money.ts';
import {
  asRecord,
  callJson,
  header,
  idOf,
  isNotFound,
  ProviderError,
  type FetchLike,
  type InitializeInput,
  type InitializeResult,
  type PaymentProvider,
  type ProviderRefund,
  type RefundInput,
  type VerifiedCharge,
  type WebhookEvent,
} from './types.ts';

export interface PaystackConfig {
  secretKey: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/**
 * Paystack. Amounts are integers in kobo. Webhooks are signed with
 * HMAC-SHA512 of the raw body, keyed by the secret key, in `x-paystack-signature`.
 */
export function createPaystack(config: PaystackConfig): PaymentProvider {
  const baseUrl = config.baseUrl ?? 'https://api.paystack.co';
  const fetchImpl: FetchLike = config.fetch ?? ((url, init) => fetch(url, init));
  const headers = {
    Authorization: `Bearer ${config.secretKey}`,
    'Content-Type': 'application/json',
  };

  return {
    name: 'paystack',

    async initialize(input: InitializeInput): Promise<InitializeResult> {
      const body = await callJson('paystack', fetchImpl, `${baseUrl}/transaction/initialize`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          reference: input.reference,
          amount: minorToJson(input.amountMinor),
          currency: input.currency,
          email: input.customerEmail,
        }),
      });
      const url = asRecord(body.data).authorization_url;
      if (body.status !== true || typeof url !== 'string') {
        throw new ProviderError('paystack', 'initialize did not return a checkout URL');
      }
      return { checkoutUrl: url };
    },

    isAuthentic(rawBody, requestHeaders): boolean {
      const given = header(requestHeaders, 'x-paystack-signature');
      if (!given) return false;
      const expected = createHmac('sha512', config.secretKey).update(rawBody).digest('hex');
      const a = Buffer.from(given, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      return a.length === b.length && timingSafeEqual(a, b);
    },

    parseWebhook(body): WebhookEvent {
      const event = asRecord(body);
      const data = asRecord(event.data);
      const type = typeof event.event === 'string' ? event.event : 'unknown';
      if (type.startsWith('refund.')) {
        // The event name carries the state (refund.pending, refund.processed, ...),
        // so each stage is a distinct event for the same refund.
        const reference =
          typeof data.transaction_reference === 'string' ? data.transaction_reference : null;
        return {
          eventId: `${type}:${String(data.id ?? data.refund_reference ?? reference ?? 'none')}`,
          kind: 'refund',
          reference,
          providerRefundId: idOf(data.id),
        };
      }
      const reference = typeof data.reference === 'string' ? data.reference : null;
      return {
        eventId: `${type}:${String(data.id ?? reference ?? 'none')}`,
        kind: type === 'charge.success' ? 'charge' : 'other',
        reference,
      };
    },

    async verify(reference: string): Promise<VerifiedCharge | null> {
      let body: Record<string, unknown>;
      try {
        body = await callJson(
          'paystack',
          fetchImpl,
          `${baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
          { method: 'GET', headers },
        );
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const data = asRecord(body.data);
      if (body.status !== true || typeof data.status !== 'string') {
        throw new ProviderError('paystack', 'verify returned no transaction');
      }
      return {
        reference: String(data.reference ?? reference),
        status: mapStatus(data.status),
        amountMinor: toMinor(data.amount),
        currency: String(data.currency ?? ''),
        feeMinor: data.fees == null ? 0n : toMinor(data.fees),
        providerTransactionId: idOf(data.id),
      };
    },

    async refund(input: RefundInput): Promise<ProviderRefund> {
      const body = await callJson('paystack', fetchImpl, `${baseUrl}/refund`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          transaction: input.reference,
          amount: minorToJson(input.amountMinor),
        }),
      });
      return toRefund(body);
    },

    async getRefund(providerRefundId: string): Promise<ProviderRefund | null> {
      let body: Record<string, unknown>;
      try {
        body = await callJson(
          'paystack',
          fetchImpl,
          `${baseUrl}/refund/${encodeURIComponent(providerRefundId)}`,
          { method: 'GET', headers },
        );
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      return toRefund(body);
    },
  };
}

function toRefund(body: Record<string, unknown>): ProviderRefund {
  const data = asRecord(body.data);
  const id = idOf(data.id);
  if (body.status !== true || id === null || typeof data.status !== 'string') {
    throw new ProviderError('paystack', 'refund response had no id or status');
  }
  return {
    providerRefundId: id,
    status: mapRefundStatus(data.status),
    amountMinor: data.amount == null ? null : toMinor(data.amount),
  };
}

function mapRefundStatus(status: string): ProviderRefund['status'] {
  if (status === 'processed') return 'succeeded';
  if (status === 'failed') return 'failed';
  // pending, processing, needs-attention and anything new: not finished yet.
  return 'pending';
}

function mapStatus(status: string): VerifiedCharge['status'] {
  if (status === 'success') return 'succeeded';
  if (status === 'failed' || status === 'reversed') return 'failed';
  // `abandoned` is what Paystack calls every checkout that has not been paid
  // yet, from the moment it is opened (confirmed against test mode). It is not
  // final: the customer can still pay. So it is pending, like `ongoing`.
  return 'pending';
}
