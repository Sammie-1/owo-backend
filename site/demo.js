/* The ledger demo. A small simulation of the rules the server enforces, so the
   page can be clicked through while explaining them. Amounts are whole kobo
   held as BigInt, as in the real code. */
(() => {
  'use strict';

  const AMOUNT = 150_000n; // NGN 1,500.00
  const FEE = 2_250n; // NGN 22.50
  const REFUND = 50_000n; // NGN 500.00

  const fresh = () => ({
    payment: null, // null | 'pending' | 'succeeded'
    paidAtProvider: false,
    providerCalls: 0,
    refunded: 0n,
    refundCount: 0,
    entries: [], // { group, account, why, debit, credit }
    groups: 0,
  });

  let state = fresh();

  const $ = (id) => document.getElementById(id);
  const naira = (kobo) => {
    const negative = kobo < 0n;
    const value = negative ? -kobo : kobo;
    const whole = (value / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const cents = (value % 100n).toString().padStart(2, '0');
    return `${negative ? '−' : ''}₦${whole}.${cents}`;
  };

  /** Posts one balanced transaction. Refuses anything that does not balance. */
  const post = (lines) => {
    const debits = lines.reduce((sum, l) => sum + (l.debit ?? 0n), 0n);
    const credits = lines.reduce((sum, l) => sum + (l.credit ?? 0n), 0n);
    if (debits !== credits) throw new Error('unbalanced transaction');
    state.groups += 1;
    for (const line of lines) state.entries.push({ ...line, group: state.groups });
    return state.groups;
  };

  const settle = () => {
    state.payment = 'succeeded';
    return post([
      { account: 'clearing:paystack', why: 'payment captured', debit: AMOUNT - FEE },
      { account: 'fees:provider', why: 'payment captured', debit: FEE },
      { account: 'merchant:payable', why: 'payment captured', credit: AMOUNT },
    ]);
  };

  // Each action returns what happened, the server's answer, and whether it was refused.
  const actions = {
    create() {
      if (state.payment) {
        return say('A second payment was requested with the same key.', '200', 'The first response is returned again. No new payment, no new provider call.');
      }
      state.payment = 'pending';
      state.providerCalls += 1;
      return say('Your backend asked for a payment.', '201 Created', 'Saved as pending first, then a checkout link was fetched from the provider.');
    },
    retry() {
      if (!state.payment) return say('There is no request to retry yet.', 'nothing sent', 'Create a payment first.', true);
      return say('The client timed out and sent the same request again.', '201, replayed', 'Same idempotency key, so the stored response is returned. The provider is not called again.');
    },
    pay() {
      if (!state.payment) return say('There is nothing to pay yet.', 'nothing sent', 'Create a payment first.', true);
      if (state.paidAtProvider) return say('The customer has already paid.', 'no change', 'The provider holds the money. Owo only learns of it from a webhook or the sweep.');
      state.paidAtProvider = true;
      return say('The customer paid on the provider’s page.', 'not told yet', 'The provider has the money. Owo still shows pending until it hears and checks.');
    },
    webhook() {
      if (!state.payment) return say('A webhook arrived for a reference Owo never issued.', '200, ignored', 'Acknowledged so the provider stops retrying. Nothing changes.', true);
      state.providerCalls += 1;
      if (!state.paidAtProvider) {
        return say('A signed webhook says the payment succeeded.', '503, send again', 'Owo asked the provider directly, and the provider says it is still pending. Nothing is posted.', true);
      }
      if (state.payment === 'succeeded') {
        state.providerCalls -= 1;
        return say('The same webhook was delivered again.', '200, duplicate', 'Already settled. The ledger is not touched a second time.');
      }
      const group = settle();
      return say('The provider’s webhook arrived.', '200, settled', 'Signature checked, charge fetched again from the provider, amount matched, ledger posted.', false, group);
    },
    forge() {
      return say('Someone sent a webhook with a made-up signature.', '401 Unauthorized', 'The signature does not match the raw body. Nothing is read, stored or changed.', true);
    },
    sweep() {
      if (state.payment !== 'pending') return say('The reconciliation sweep ran.', 'nothing to do', 'There are no payments left pending.');
      state.providerCalls += 1;
      if (!state.paidAtProvider) return say('The reconciliation sweep ran.', 'still pending', 'The provider has no completed charge, so the payment is left alone.');
      const group = settle();
      return say('The webhook never came, so the sweep asked the provider.', 'settled', 'Same settlement code as the webhook. If the webhook turns up later it is a duplicate.', false, group);
    },
    refund() {
      if (state.payment !== 'succeeded') return say('A refund was requested.', '409 Conflict', 'Only a payment that has been paid can be refunded.', true);
      if (state.refunded + REFUND > AMOUNT) {
        return say('A refund of ₦500 was requested.', '422, too much', `Only ${naira(AMOUNT - state.refunded)} is left to refund. The provider is not called.`, true);
      }
      state.refunded += REFUND;
      state.refundCount += 1;
      state.providerCalls += 1;
      const group = post([
        { account: 'merchant:payable', why: `refund ${state.refundCount}`, debit: REFUND },
        { account: 'clearing:paystack', why: `refund ${state.refundCount}`, credit: REFUND },
      ]);
      return say('A refund of ₦500 was requested.', '201, processed', 'Amount reserved under a lock, provider called once, ledger reversed. The fee is not returned.', false, group);
    },
    reset() {
      state = fresh();
      return say('Nothing has happened yet.', null, 'Start with “Create payment”.');
    },
  };

  function say(what, code, answer, refused = false, newGroup = null) {
    return { what, code, answer, refused, newGroup };
  }

  function render(result) {
    $('s-payment').textContent = state.payment ?? 'none yet';
    $('s-provider').textContent = !state.payment ? 'nothing' : state.paidAtProvider ? 'paid' : 'unpaid';
    $('s-calls').textContent = String(state.providerCalls);
    $('s-refunded').textContent = naira(state.refunded);

    const log = $('log');
    log.classList.toggle('log--refused', result.refused);
    log.replaceChildren();
    const what = document.createElement('p');
    what.className = 'log__what';
    what.textContent = result.what;
    const answer = document.createElement('p');
    answer.className = 'log__answer';
    if (result.code) {
      const code = document.createElement('code');
      code.textContent = result.code;
      answer.append(code, '  ');
    }
    answer.append(result.answer);
    log.append(what, answer);
    log.classList.remove('log--fresh');
    void log.offsetWidth; // restart the arrival animation
    log.classList.add('log--fresh');

    const body = $('ledger-rows');
    body.replaceChildren();
    if (state.entries.length === 0) {
      const row = body.insertRow();
      row.className = 'empty';
      const cell = row.insertCell();
      cell.colSpan = 3;
      cell.textContent = 'No entries. Money has to arrive before anything is posted.';
    }
    state.entries.forEach((entry, index) => {
      const row = body.insertRow();
      const next = state.entries[index + 1];
      if (!next || next.group !== entry.group) row.classList.add('entry--last');
      if (entry.group === result.newGroup) row.classList.add('entry--new');

      const account = document.createElement('th');
      account.scope = 'row';
      const code = document.createElement('code');
      code.textContent = entry.account;
      const why = document.createElement('span');
      why.className = 'why';
      why.textContent = entry.why;
      account.append(code, why);
      row.append(account);

      for (const side of ['debit', 'credit']) {
        const cell = row.insertCell();
        cell.className = 'amount';
        cell.textContent = entry[side] === undefined ? '' : naira(entry[side]);
      }
    });

    const sum = (side, account) =>
      state.entries.reduce(
        (total, e) => (account && e.account !== account ? total : total + (e[side] ?? 0n)),
        0n,
      );
    $('t-debits').textContent = naira(sum('debit'));
    $('t-credits').textContent = naira(sum('credit'));
    // Assets and expenses grow on the debit side; a liability grows on the credit side.
    $('b-clearing').textContent = naira(sum('debit', 'clearing:paystack') - sum('credit', 'clearing:paystack'));
    $('b-fees').textContent = naira(sum('debit', 'fees:provider') - sum('credit', 'fees:provider'));
    $('b-payable').textContent = naira(sum('credit', 'merchant:payable') - sum('debit', 'merchant:payable'));
  }

  document.querySelector('.demo__controls').addEventListener('click', (event) => {
    const button = event.target.closest('[data-do]');
    if (!button) return;
    const run = actions[button.dataset.do];
    if (run) render(run());
  });

  // Reveal sections as they enter the viewport, once.
  const revealed = document.querySelectorAll('[data-reveal]');
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-in');
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -10% 0px' },
    );
    revealed.forEach((element) => observer.observe(element));
  } else {
    revealed.forEach((element) => element.classList.add('is-in'));
  }
})();
