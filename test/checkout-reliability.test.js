var test = require('node:test');
var assert = require('node:assert/strict');
var once = require('node:events').once;

var app = require('../server');
var config = require('../config');
var invoice = require('../lib/invoice');
var pricing = require('../lib/pricing');
var store = require('../lib/store');

function fixture() {
  return {
    products: [{ id: 1, sku: 'TEST-001', name: 'Test rice', hsn: '1006', price: 100, stock: 10 }],
    orders: [],
    customers: [{ id: 1, name: 'Test customer', creditLimit: 5000, totalBilled: 0, totalSettled: 0 }],
    settlements: [],
    nextOrderId: 1001,
    nextSettlementId: 501
  };
}

async function startApi(t, initialDb) {
  var db = structuredClone(initialDb);
  t.mock.method(store, 'read', function () { return structuredClone(db); });
  t.mock.method(store, 'write', function (updatedDb) { db = structuredClone(updatedDb); });

  var server = app.listen(0, '127.0.0.1');
  t.after(function () {
    return new Promise(function (resolve) { server.close(resolve); });
  });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function getJson(base, path) {
  var response = await fetch(base + path);
  assert.equal(response.status, 200);
  return response.json();
}

function post(base, path, body, key) {
  return fetch(base + path, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'Idempotency-Key': key } : {}),
    body: JSON.stringify(body)
  });
}

async function postJson(base, path, body, status, key) {
  var response = await post(base, path, body, key);
  assert.equal(response.status, status);
  return response.json();
}

test('replayed checkout keys create one order, charge and stock deduction', async function (t) {
  var base = await startApi(t, fixture());
  var payload = { items: [{ id: 1, qty: 1 }], customerId: 1, paymentMode: 'khata' };
  var responses = await Promise.all([
    postJson(base, '/api/orders', payload, 201, 'checkout-1'),
    postJson(base, '/api/orders', payload, 201, 'checkout-1')
  ]);

  assert.deepEqual(responses[0], responses[1]);
  assert.equal(responses[0].total, 105);
  await postJson(base, '/api/orders', { items: [{ id: 1, qty: 2 }] }, 409, 'checkout-1');
  var db = store.read();
  assert.equal(db.orders.length, 1);
  assert.equal(db.customers[0].totalBilled, 105);
  assert.equal(db.customers[0].balance, 105);
  assert.equal(db.products[0].stock, 9);
});

test('preview and checkout reject the same invalid quantities', async function (t) {
  var base = await startApi(t, fixture());
  for (var qty of [0, -1, 1.5, '2x']) {
    var payload = { items: [{ id: 1, qty: qty }] };
    var preview = await postJson(base, '/api/pricing/preview', payload, 400);
    assert.match(preview.error, /quantity/i);
    assert.deepEqual(await postJson(base, '/api/orders', payload, 400), preview);
  }
  assert.equal(store.read().products[0].stock, 10);
  assert.equal(store.write.mock.callCount(), 0);
});

test('checkout rejects a cancelled initial status without touching Khata or stock', async function (t) {
  var base = await startApi(t, fixture());
  var rejected = await postJson(base, '/api/orders', {
    items: [{ id: 1, qty: 1 }], status: 'cancelled', customerId: 1, paymentMode: 'khata'
  }, 400);
  var summary = (await getJson(base, '/api/reports/dashboard')).summary;
  var reconciliation = await getJson(base, '/api/reports/gst-reconciliation');

  assert.match(rejected.error, /status/i);
  assert.equal(store.read().products[0].stock, 10);
  assert.equal(store.read().customers[0].totalBilled, 0);
  assert.equal(summary.totalOrders, 0);
  assert.equal(summary.cancelledCount, 0);
  assert.equal(summary.grossRevenue, 0);
  assert.equal(summary.totalTaxCollected, 0);
  assert.equal(reconciliation.totalChecked, 0);
});

test('the displayed zero credit limit is enforced at checkout', async function (t) {
  var db = fixture();
  db.customers[0].creditLimit = 0;
  db.products[0].price = 5714.29;
  var base = await startApi(t, db);
  var listed = (await getJson(base, '/api/customers')).customers[0];
  var rejected = await postJson(base, '/api/orders', {
    items: [{ id: 1, qty: 1 }], customerId: 1, paymentMode: 'khata'
  }, 409);

  assert.equal(listed.creditLimit, 0);
  assert.match(rejected.error, /Limit: ₹0, Projected: ₹6000\.00/);
  assert.equal(store.read().customers[0].creditLimit, 0);
  assert.equal(store.read().customers[0].totalBilled, 0);
  assert.equal(store.write.mock.callCount(), 0);
});

test('sub-paisa settlements cannot record receipts with zero credit', async function (t) {
  var db = fixture();
  db.customers[0].totalBilled = 100;
  var base = await startApi(t, db);
  var rejected = await postJson(base, '/api/customers/1/settle', { amount: 0.004 }, 400);
  var listed = await getJson(base, '/api/customers');

  assert.match(rejected.error, /amount/i);
  assert.deepEqual(listed.settlements, []);
  assert.equal(listed.customers[0].balance, 100);
  var result = await postJson(base, '/api/customers/1/settle', { amount: 1.235 }, 201);
  assert.equal(result.settlement.amount, 1.24);
  assert.equal(result.customer.totalSettled, 1.24);
  assert.equal(result.customer.balance, 98.76);
});

test('replayed settlement keys record and credit only one payment', async function (t) {
  var db = fixture();
  db.customers[0].totalBilled = 100;
  var base = await startApi(t, db);
  var payload = { amount: '25', note: 'Same payment reference' };
  var responses = await Promise.all([
    postJson(base, '/api/customers/1/settle', payload, 201, 'payment-1'),
    postJson(base, '/api/customers/1/settle', payload, 201, 'payment-1')
  ]);

  assert.deepEqual(responses[0], responses[1]);
  await postJson(base, '/api/customers/1/settle', { amount: '26' }, 409, 'payment-1');
  var listed = await getJson(base, '/api/customers');
  assert.deepEqual(listed.settlements.map(function (r) { return r.amount; }), [25]);
  assert.equal(listed.customers[0].totalSettled, 25);
  assert.equal(listed.customers[0].balance, 75);
});

test('catalog, preview and checkout agree on an explicit GST rate', async function (t) {
  var db = fixture();
  db.products[0].gstRate = 12;
  var base = await startApi(t, db);
  var catalog = await getJson(base, '/api/products');
  var payload = { items: [{ id: 1, qty: 1 }] };
  var preview = await postJson(base, '/api/pricing/preview', payload, 200);
  var order = await postJson(base, '/api/orders', payload, 201);

  assert.equal(catalog[0].gstPercent, 12);
  assert.equal(preview.totals.lines[0].gstPercent, 12);
  assert.equal(preview.totals.total, 112);
  assert.equal(order.items[0].hsn, '1006');
  assert.equal(order.items[0].gstRate, 0.12);
  assert.equal(order.tax, 12);
  assert.equal(order.total, 112);
});

test('coupon line discounts add up to the order discount', function () {
  var totals = pricing.computeTotals([
    { id: 1, hsn: '1006', price: 50.05, qty: 1 },
    { id: 2, hsn: '1006', price: 50.05, qty: 1 }
  ], 'WELCOME');
  var lineDiscounts = totals.lines.map(function (line) { return line.discount; });

  assert.equal(totals.discount, 5.01);
  assert.deepEqual(lineDiscounts, [2.51, 2.5]);
  assert.equal(pricing.round2(lineDiscounts[0] + lineDiscounts[1]), totals.discount);
});

test('invoices for orders saved before balanced coupon allocation keep their legacy totals', function () {
  var items = [
    { id: 1, hsn: '1006', price: 3.05, qty: 1 },
    { id: 2, hsn: '1006', price: 3.05, qty: 1 }
  ];
  var legacy = invoice.computeInvoiceFigures({ items: items, coupon: 'WELCOME' });
  var current = invoice.computeInvoiceFigures({ items: items, coupon: 'WELCOME', pricingVersion: 2 });

  assert.deepEqual([legacy.discount, legacy.tax, legacy.total], [0.31, 0.28, 6.07]);
  assert.deepEqual([current.discount, current.tax, current.total], [0.31, 0.29, 6.08]);
});

test('dispatch completes a pending order without another stock deduction', async function (t) {
  var base = await startApi(t, fixture());
  var order = await postJson(base, '/api/orders', { items: [{ id: 1, qty: 1 }], status: 'pending' }, 201);
  var path = '/api/orders/' + order.id;
  var dispatched = await postJson(base, path + '/dispatch', {}, 200);
  assert.equal(dispatched.status, 'completed');
  assert.equal((await getJson(base, path)).status, 'completed');
  await postJson(base, path + '/dispatch', {}, 400);
  assert.equal(store.read().products[0].stock, 9);
});

test('a billed invoice retains its GST after the HSN configuration changes', async function (t) {
  var base = await startApi(t, fixture());
  var order = await postJson(base, '/api/orders', { items: [{ id: 1, qty: 1 }] }, 201);
  var invoicePath = base + '/orders/' + order.id + '/invoice';
  var original = await fetch(invoicePath);
  assert.equal(original.status, 200);
  assert.match(await original.text(), /Invoice Total<\/td><td class="r">₹105\.00/);

  var oldRate = config.tax.hsnSlabs['1006'];
  t.after(function () { config.tax.hsnSlabs['1006'] = oldRate; });
  config.tax.hsnSlabs['1006'] = 12;

  var revised = await fetch(invoicePath);
  assert.equal(revised.status, 200);
  var html = await revised.text();
  assert.match(html, /\(Total GST\)<\/td><td class="r">₹5\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹105\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
  assert.equal(store.read().orders[0].tax, 5);
  assert.equal(store.read().orders[0].total, 105);
});
