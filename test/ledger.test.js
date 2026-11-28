var test = require('node:test');
var assert = require('node:assert/strict');

var ledger = require('../lib/ledger');

function khataAccount() {
  return {
    customers: [{
      id: 1,
      name: 'Test Khata Customer',
      openingBalance: 450,
      totalBilled: 1982.01,
      totalSettled: 1200,
      balance: 1232.01
    }],
    settlements: [],
    nextSettlementId: 501
  };
}

test('a settlement amount from the form updates the running total numerically', function () {
  var db = khataAccount();
  assert.equal(ledger.listCustomers(db)[0].balance, 1232.01);

  var result = ledger.recordSettlement(db, '1', '500', 'upi', 'Test payment');

  assert.equal(result.ok, true);
  assert.equal(result.settlement.id, 501);
  assert.equal(result.settlement.amount, 500);
  assert.deepEqual(db.settlements, [result.settlement]);
  assert.equal(db.customers[0].totalSettled, 1700);
  assert.equal(db.customers[0].balance, 732.01);

  var listed = ledger.listCustomers(db)[0];
  assert.equal(listed.totalSettled, 1700);
  assert.equal(listed.balance, 732.01);
});

test('a new settlement adds numerically to a stored total represented as text', function () {
  var db = khataAccount();
  db.customers[0].totalSettled = '1200';

  var result = ledger.recordSettlement(db, '1', '0.50');

  assert.equal(result.ok, true);
  assert.equal(result.settlement.amount, 0.5);
  assert.equal(result.customer.totalSettled, 1200.5);
  assert.equal(result.customer.balance, 1231.51);
});

test('invalid settlement amounts leave the account and payment history untouched', function () {
  var db = khataAccount();
  var invalidAmounts = ['not a number', 'Infinity', '0', -1, true, [500]];

  invalidAmounts.forEach(function (amount) {
    assert.deepEqual(ledger.recordSettlement(db, '1', amount), {
      ok: false,
      error: 'Settlement amount must be greater than zero'
    });
    assert.deepEqual(db, khataAccount());
  });
});

test('a nonnumeric stored settlement total prevents a new payment from being saved', function () {
  var db = khataAccount();
  db.customers[0].totalSettled = '1200not a number';
  var before = structuredClone(db);

  assert.deepEqual(ledger.recordSettlement(db, '1', '500'), {
    ok: false,
    error: 'Customer settlement total or balance is invalid'
  });
  assert.deepEqual(db, before);
});

test('a numeric settlement adds to the numeric running total and reduces the balance', function () {
  var db = khataAccount();

  var result = ledger.recordSettlement(db, '1', 500, 'upi', 'Test payment');

  assert.equal(result.ok, true);
  assert.equal(result.settlement.amount, 500);
  assert.equal(result.customer.totalSettled, 1700);
  assert.equal(result.customer.balance, 732.01);
});
