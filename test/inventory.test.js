var test = require('node:test');
var assert = require('node:assert/strict');
var once = require('node:events').once;

var app = require('../server');
var inventory = require('../lib/inventory');
var store = require('../lib/store');

async function startApp(t, products, initialOrder) {
  var db = {
    products: products,
    orders: initialOrder ? [initialOrder] : [],
    nextOrderId: initialOrder ? initialOrder.id + 1 : 1007
  };

  t.mock.method(store, 'read', function () {
    return structuredClone(db);
  });
  t.mock.method(store, 'write', function (updated) {
    db = structuredClone(updated);
  });

  var server = app.listen(0, '127.0.0.1');
  t.after(function () {
    return new Promise(function (resolve) { server.close(resolve); });
  });
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function postJson(url, body) {
  var response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function stockLevels(baseUrl) {
  var response = await fetch(baseUrl + '/api/products');
  assert.equal(response.status, 200);
  var products = await response.json();
  return products.map(function (product) {
    return [product.sku, product.stock, product.reserved, product.sellable];
  });
}

test('checkout sells the exact sellable quantity and preserves wholesale reservations', async function (t) {
  var products = [
    { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', price: 400, stock: 1, reserved: 0 },
    { id: 2, sku: 'SPC-001', name: 'Byadgi Kashmiri Chilli Powder 500g', price: 100, stock: 4, reserved: 3 },
    { id: 3, sku: 'TEST-OIL', name: 'Sunflower Oil', price: 150, stock: 7, reserved: 3 }
  ];
  var baseUrl = await startApp(t, products);
  var quantities = [1, 1, 4];

  for (var i = 0; i < products.length; i++) {
    var product = products[i];
    var quantity = quantities[i];
    var result = await postJson(baseUrl + '/api/orders', {
      items: [{ id: product.id, qty: quantity }]
    });

    assert.equal(result.status, 201, product.sku + ': ' + (result.body.error || ''));
    assert.equal(result.body.items[0].qty, quantity);
  }

  assert.deepEqual(await stockLevels(baseUrl), [
    ['DRY-001', 0, 0, 0],
    ['SPC-001', 3, 3, 0],
    ['TEST-OIL', 3, 3, 0]
  ]);
});

test('checkout rejects quantities above sellable stock, including across repeated SKU lines', async function (t) {
  var baseUrl = await startApp(t, [
    { id: 1, sku: 'SPC-001', name: 'Byadgi Kashmiri Chilli Powder 500g', price: 100, stock: 4, reserved: 3 }
  ]);
  var error = {
    status: 409,
    body: { error: 'Byadgi Kashmiri Chilli Powder 500g is out of stock (1 sellable available)' }
  };

  assert.deepEqual(await postJson(baseUrl + '/api/orders', {
    items: [{ id: 1, qty: 2 }]
  }), error);
  assert.deepEqual(await postJson(baseUrl + '/api/orders', {
    items: [{ id: 1, qty: 1 }, { id: 1, qty: 1 }]
  }), error);
  assert.equal(store.write.mock.callCount(), 0);
  assert.deepEqual(await stockLevels(baseUrl), [['SPC-001', 4, 3, 1]]);
});

test('cancelling a pending order restores physical and sellable stock once', async function (t) {
  var baseUrl = await startApp(t, [
    { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', price: 400, stock: 5, reserved: 0 },
    { id: 2, sku: 'TEST-OIL', name: 'Sunflower Oil', price: 150, stock: 8, reserved: 3 }
  ]);
  var initialStock = [
    ['DRY-001', 5, 0, 5],
    ['TEST-OIL', 8, 3, 5]
  ];
  assert.deepEqual(await stockLevels(baseUrl), initialStock);

  var created = await postJson(baseUrl + '/api/orders', {
    status: 'pending',
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 2 }]
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.id, 1007);
  assert.equal(created.body.status, 'pending');
  assert.deepEqual(created.body.items.map(function (item) {
    return [item.id, item.qty, Object.hasOwn(item, 'productId')];
  }), [[1, 2, false], [2, 2, false]]);

  assert.deepEqual(await stockLevels(baseUrl), [
    ['DRY-001', 3, 0, 3],
    ['TEST-OIL', 6, 3, 3]
  ]);

  var cancelled = await postJson(baseUrl + '/api/orders/1007/cancel', {
    reason: 'Cancelled from Order Register'
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal(cancelled.body.cancelReason, 'Cancelled from Order Register');
  assert.deepEqual(await stockLevels(baseUrl), initialStock);

  var stored = await fetch(baseUrl + '/api/orders/1007');
  assert.equal(stored.status, 200);
  assert.equal((await stored.json()).status, 'cancelled');

  var writes = store.write.mock.callCount();
  assert.deepEqual(await postJson(baseUrl + '/api/orders/1007/cancel', { reason: 'Retry' }), {
    status: 200,
    body: cancelled.body
  });
  assert.equal(store.write.mock.callCount(), writes);
  assert.deepEqual(await stockLevels(baseUrl), initialStock);
});

test('releasing a wholesale quote lowers reservations without changing physical stock', function () {
  var product = { id: 1, stock: 6, reserved: 3 };

  inventory.release([product], [{ productId: 1, qty: 2 }]);

  assert.deepEqual(product, { id: 1, stock: 6, reserved: 1 });
  assert.equal(inventory.getSellableStock(product), 5);
});

test('cancelling an exact-stock pending sale makes both last units sellable again', async function (t) {
  var baseUrl = await startApp(t, [
    { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', price: 400, stock: 1, reserved: 0 },
    { id: 2, sku: 'SPC-001', name: 'Byadgi Chilli Powder', price: 100, stock: 4, reserved: 3 }
  ]);
  var items = [{ id: 1, qty: 1 }, { id: 2, qty: 1 }];

  var created = await postJson(baseUrl + '/api/orders', { status: 'pending', items: items });
  assert.equal(created.status, 201);
  assert.equal(created.body.id, 1007);
  assert.equal(created.body.status, 'pending');
  assert.deepEqual(await stockLevels(baseUrl), [['DRY-001', 0, 0, 0], ['SPC-001', 3, 3, 0]]);
  assert.deepEqual(await postJson(baseUrl + '/api/orders', { items: [{ id: 2, qty: 1 }] }), {
    status: 409,
    body: { error: 'Byadgi Chilli Powder is out of stock (0 sellable available)' }
  });

  var cancelled = await postJson(baseUrl + '/api/orders/1007/cancel', { reason: 'Cancelled from Order Register' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.deepEqual(await stockLevels(baseUrl), [['DRY-001', 1, 0, 1], ['SPC-001', 4, 3, 1]]);
  assert.equal((await postJson(baseUrl + '/api/orders', { items: items })).status, 201);
  assert.deepEqual(await stockLevels(baseUrl), [['DRY-001', 0, 0, 0], ['SPC-001', 3, 3, 0]]);
});

test('cancelling a previously saved pending order restores its stock without changing reservations', async function (t) {
  var baseUrl = await startApp(t, [
    { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', stock: 3, reserved: 0 },
    { id: 2, sku: 'TEST-OIL', name: 'Sunflower Oil', stock: 6, reserved: 3 }
  ], { id: 1007, status: 'pending', items: [{ id: 1, qty: 2 }, { id: 2, qty: 2 }] });

  var cancelled = await postJson(baseUrl + '/api/orders/1007/cancel', { reason: 'Cancelled from Order Register' });

  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  assert.deepEqual(await stockLevels(baseUrl), [['DRY-001', 5, 0, 5], ['TEST-OIL', 8, 3, 5]]);
});

test('retrying a legacy cancellation returns the order without changing historical stock', async function (t) {
  var baseUrl = await startApp(t, [
    { id: 1, sku: 'DRY-001', name: 'A2 Gir Cow Ghee 500ml', stock: 0, reserved: 0 }
  ], { id: 1007, status: 'cancelled', items: [{ id: 1, qty: 1 }] });

  var retried = await postJson(baseUrl + '/api/orders/1007/cancel', {});
  assert.equal(retried.status, 200);
  assert.equal(retried.body.id, 1007);
  assert.equal(retried.body.status, 'cancelled');
  assert.equal(store.write.mock.callCount(), 0);
  assert.deepEqual(await stockLevels(baseUrl), [['DRY-001', 0, 0, 0]]);
});
