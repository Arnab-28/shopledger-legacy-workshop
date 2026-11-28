var test = require('node:test');
var assert = require('node:assert/strict');

var orders = require('../lib/orders');

function orderHistory() {
  return {
    orders: [
      { id: 1001, date: '28/12/2021' },
      { id: 1004, date: '30/01/2022' },
      { id: 1007, date: '04/03/2022' },
      { id: 1008, date: '15/03/2022' }
    ]
  };
}

function orderIds(list) {
  return list.map(function (order) { return order.id; });
}

test('order history sorts newest first across months and years', function () {
  var db = orderHistory();

  assert.deepEqual(orderIds(orders.list(db)), [1008, 1007, 1004, 1001]);
  assert.deepEqual(orderIds(db.orders), [1001, 1004, 1007, 1008]);
});

test('a January date range includes both boundaries and excludes other months', function () {
  var db = orderHistory();
  db.orders.push({ id: 1002, date: '01/01/2022' }, { id: 1005, date: '31/01/2022' });

  var result = orders.list(db, { from: '2022-01-01', to: '2022-01-31' });

  assert.deepEqual(orderIds(result), [1005, 1004, 1002]);
});

test('orders on the same day use descending IDs even when date formats differ', function () {
  var db = { orders: [
    { id: 1006, date: '2022-01-30' },
    { id: 1004, date: '30/01/2022' }
  ] };

  var result = orders.list(db, { from: '30/01/2022', to: '2022-01-30' });

  assert.deepEqual(orderIds(result), [1006, 1004]);
});
