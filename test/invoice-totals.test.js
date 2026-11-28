var test = require('node:test');
var assert = require('node:assert/strict');

var invoice = require('../lib/invoice');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function riceOrder(overrides) {
  var items = [{
    id: 1,
    sku: 'RICE-1KG',
    name: 'Rice 1kg',
    hsn: '1006',
    price: 1000,
    qty: 1
  }];
  var totals = pricing.computeTotals(items, 'SAVE10');
  var order = {
    id: 41,
    date: '2026-11-28',
    customer: 'Test Customer',
    paymentMode: 'cash',
    status: 'completed',
    items: items,
    coupon: 'SAVE10',
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  };

  Object.keys(overrides || {}).forEach(function (key) {
    order[key] = overrides[key];
  });
  return order;
}

test('checkout totals apply the HSN slab to the post-discount taxable value', function () {
  var totals = pricing.computeTotals(riceOrder().items, 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 1000,
    discount: 100,
    taxable: 900,
    tax: 45,
    cgst: 22.5,
    sgst: 22.5,
    total: 945,
    lines: [{
      id: 1,
      name: 'Rice 1kg',
      hsn: '1006',
      gstPercent: 5,
      gross: 1000,
      discount: 100,
      taxable: 900,
      tax: 45,
      net: 945
    }]
  });
});

test('invoice matches the billed total and GST breakdown for a mixed-rate order', function () {
  var items = [
    { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 333.33, qty: 1 },
    { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 222.22, qty: 2 },
    { id: 3, sku: 'TEA', name: 'Tea', hsn: '0902', price: 111.11, qty: 3 }
  ];
  var billed = pricing.computeTotals(items, 'WELCOME');
  var figures = invoice.computeInvoiceFigures({
    items: items,
    coupon: 'WELCOME',
    subtotal: billed.subtotal,
    discount: billed.discount,
    tax: billed.tax,
    total: billed.total
  });

  assert.deepEqual({
    subtotal: figures.subtotal,
    discount: figures.discount,
    total: figures.total,
    tax: figures.tax,
    cgst: figures.cgst,
    sgst: figures.sgst,
    lines: figures.rows.map(function (row) {
      return [row.sku, row.gstPercent, row.line, row.lineTax];
    })
  }, {
    subtotal: 1111.1,
    discount: 55.56,
    total: 1179.04,
    tax: 123.5,
    cgst: 61.75,
    sgst: 61.75,
    lines: [
      ['RICE', 5, 333.33, 15.83],
      ['GHEE', 12, 444.44, 50.67],
      ['TEA', 18, 333.33, 57]
    ]
  });
});

test('invoice uses the HSN slab when the stored line has no gstRate', function () {
  var figures = invoice.computeInvoiceFigures(riceOrder());

  assert.equal(figures.rows[0].gstPercent, 5);
  assert.equal(figures.rows[0].lineTax, 45);
  assert.equal(figures.tax, 45);
  assert.equal(figures.cgst, 22.5);
  assert.equal(figures.sgst, 22.5);
});

test('invoice applies the percent coupon before GST and matches the billed total', function () {
  var order = riceOrder();
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual({
    billedDiscount: order.discount,
    billedTax: order.tax,
    billedTotal: order.total,
    invoiceDiscount: figures.discount,
    invoiceTax: figures.tax,
    invoiceTotal: figures.total
  }, {
    billedDiscount: 100,
    billedTax: 45,
    billedTotal: 945,
    invoiceDiscount: 100,
    invoiceTax: 45,
    invoiceTotal: 945
  });
});

test('invoice honors the checkout coupon maxDiscount', function () {
  var items = [{
    id: 2,
    name: 'Wholesale rice',
    hsn: '1006',
    price: 10000,
    qty: 1
  }];
  var billed = pricing.computeTotals(items, 'SAVE10');
  var figures = invoice.computeInvoiceFigures({
    items: items,
    coupon: 'SAVE10'
  });

  assert.equal(billed.discount, 150);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 492.5);
  assert.equal(figures.total, 10342.5);
});

test('reconciliation matches the billed figures and excludes cancelled orders', function () {
  var active = riceOrder();
  var cancelled = riceOrder({ id: 42, status: 'cancelled' });
  var result = reports.getGstReconciliation({ orders: [active, cancelled] });

  assert.deepEqual(result, {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: 41,
      date: '2026-11-28',
      customer: 'Test Customer',
      coupon: 'SAVE10',
      ledgerSubtotal: 1000,
      ledgerDiscount: 100,
      ledgerTax: 45,
      ledgerTotal: 945,
      invoiceDiscount: 100,
      invoiceTax: 45,
      invoiceTotal: 945,
      delta: 0,
      matched: true
    }]
  });
});

test('rendered invoice shows the billed GST and total without a mismatch warning', function () {
  var html = invoice.render(riceOrder());

  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹45\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹945\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('reconciliation and the invoice still flag differing stored ledger figures', function () {
  var order = riceOrder({ tax: 44.99, total: 944.99 });
  var result = reports.getGstReconciliation({ orders: [order] });
  var html = invoice.render(order);

  assert.equal(result.mismatchCount, 1);
  assert.equal(result.totalDelta, 0.01);
  assert.match(html, /Order Ledger recorded total \(₹944\.99\) by \+₹0\.01\./);
});
