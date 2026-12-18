import { timingSafeEqual } from 'node:crypto';

import { majorToMinor, minorToMajor } from '../money.ts';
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

      // Refund notifications use their own field names (AmountRefunded,
      // TransactionId) and may arrive bare or wrapped in `data`.
      const refund = 'AmountRefunded' in event ? event : 'AmountRefunded' in data ? data : null;
      if (refund || type.toLowerCase().includes('refund')) {
        const source = refund ?? data;
        return {
          // The state is part of the id: "processing" then "completed" are two events.
          eventId: `refund:${String(source.id ?? 'none')}:${String(source.status ?? 'none')}`,
          kind: 'refund',
          reference: typeof source.tx_ref === 'string' ? source.tx_ref : null,
          providerRefundId: idOf(source.id),
          providerTransactionId: idOf(source.TransactionId ?? source.tx_id),
        };
      }

      const reference = typeof data.tx_ref === 'string' ? data.tx_ref : null;
      return {
        eventId: `${type}:${String(data.id ?? reference ?? 'none')}`,
        kind: type === 'charge.completed' ? 'charge' : 'other',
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
        providerTransactionId: idOf(data.id),
      };
    },

    async refund(input: RefundInput): Promise<ProviderRefund> {
      if (!input.providerTransactionId) {
        throw new ProviderError('flutterwave', 'payment has no Flutterwave transaction id');
      }
      // A full refund sends no amount. A partial one is sent in naira; the
      // caller has already checked it is a whole number of naira.
      const payload = input.full ? {} : { amount: Number(input.amountMinor / 100n) };
      const body = await callJson(
        'flutterwave',
        fetchImpl,
        `${baseUrl}/transactions/${encodeURIComponent(input.providerTransactionId)}/refund`,
        { method: 'POST', headers, body: JSON.stringify(payload) },
      );
      return toRefund(body);
    },

    async getRefund(providerRefundId: string): Promise<ProviderRefund | null> {
      let body: Record<string, unknown>;
      try {
        body = await callJson(
          'flutterwave',
          fetchImpl,
          `${baseUrl}/refunds/${encodeURIComponent(providerRefundId)}`,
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

/** Flutterwave partial refunds are whole naira: its `amount` field is an integer. */
export function flutterwaveCanRefund(amountMinor: bigint, full: boolean): boolean {
  return full || amountMinor % 100n === 0n;
}

function toRefund(body: Record<string, unknown>): ProviderRefund {
  const data = asRecord(body.data);
  const id = idOf(data.id);
  if (body.status !== 'success' || id === null || typeof data.status !== 'string') {
    throw new ProviderError('flutterwave', 'refund response had no id or status');
  }
  return {
    providerRefundId: id,
    status: mapRefundStatus(data.status),
    amountMinor:
      data.amount_refunded == null ? null : majorToMinor(data.amount_refunded as string | number),
  };
}

function mapRefundStatus(status: string): ProviderRefund['status'] {
  // completed, completed-bank-transfer, completed-momo, ...
  if (status === 'completed' || status.startsWith('completed-')) return 'succeeded';
  if (status === 'failed') return 'failed';
  // processing, pending-* and anything new: not finished yet.
  return 'pending';
}

function mapStatus(status: string): VerifiedCharge['status'] {
  if (status === 'successful') return 'succeeded';
  if (status === 'failed') return 'failed';
  return 'pending';
}
