var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var vm = require('node:vm');

var appSource = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
var markup = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');

function startBrowser() {
  var elements = Object.create(null);
  var requests = [];
  var chips = Array.from(markup.matchAll(/<([a-z]+)\s+([^>]*\bclass="promo-chip"[^>]*)>/g), function (match) {
    return {
      tag: match[1],
      getAttribute: function (name) {
        var attribute = match[2].match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
        return attribute ? attribute[1] : null;
      }
    };
  });

  function element(id) {
    if (!elements[id]) {
      elements[id] = { value: '', textContent: '', innerHTML: '', className: '', style: {}, disabled: false };
    }
    return elements[id];
  }

  function Request() {
    this.timeout = 0;
    this.headers = {};
  }
  Request.prototype.open = function (method, url) {
    this.method = method;
    this.url = url;
  };
  Request.prototype.setRequestHeader = function (name, value) { this.headers[name.toLowerCase()] = value; };
  Request.prototype.send = function (body) {
    this.body = body ? JSON.parse(body) : null;
    requests.push(this);
  };
  Request.prototype.reply = function (status, body) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload();
  };
  Request.prototype.emit = function (event) {
    if (this['on' + event]) this['on' + event]();
  };

  function matching(method, url) {
    return requests.filter(function (request) { return request.method === method && request.url === url; });
  }

  var context = {
    document: {
      getElementById: element,
      querySelector: element,
      querySelectorAll: function (selector) { return selector === '#promo-chips .promo-chip' ? chips : []; }
    },
    XMLHttpRequest: Request,
    crypto: require('node:crypto').webcrypto
  };
  context.window = context;
  vm.runInNewContext(appSource, context, { filename: 'public/js/app.js' });
  matching('GET', '/api/products')[0].reply(200, [
    { id: 1, sku: 'TEST-001', name: 'Test rice', hsn: '1006', gstPercent: 5, price: 100, stock: 10 }
  ]);
  element('payment-mode').value = 'khata';
  element('customer-select').value = '1';
  element('order-status').value = 'completed';
  element('settle-customer').value = '1';
  element('settle-amount').value = '25';
  element('settle-mode').value = 'upi';

  return {
    element: element,
    matching: matching,
    chips: chips,
    changeQuantity: context.onQtyInput,
    click: function (id) {
      var button = element(id);
      if (!button.disabled) button.onclick();
    }
  };
}

test('Place Order sends one keyed checkout while its reply is pending', function () {
  var browser = startBrowser();
  browser.changeQuantity(1, '1');
  browser.click('place');
  assert.equal(browser.element('place').disabled, true);
  browser.click('place');

  var orders = browser.matching('POST', '/api/orders');
  assert.equal(orders.length, 1);
  assert.ok(orders[0].headers['idempotency-key']);
  assert.equal(orders[0].body.items[0].qty, 1);
});

test('an out-of-order preview leaves the current two-unit total visible', function () {
  var browser = startBrowser();
  browser.changeQuantity(1, '1');
  browser.changeQuantity(1, '2');
  var previews = browser.matching('POST', '/api/pricing/preview');
  assert.deepEqual(previews.map(function (r) { return r.body.items[0].qty; }), [1, 2]);

  previews[1].reply(200, { totals: { subtotal: 200, discount: 0, tax: 10, total: 210 } });
  assert.equal(browser.element('preview-total').textContent, '₹210.00');
  previews[0].reply(200, { totals: { subtotal: 100, discount: 0, tax: 5, total: 105 } });

  assert.equal(browser.element('cart-count').textContent, '1 SKUs, 2 units');
  assert.equal(browser.element('preview-total').textContent, '₹210.00');
});

test('clearing the cart invalidates pending totals and coupon feedback', function () {
  var browser = startBrowser();
  browser.element('coupon').value = 'WELCOME';
  browser.changeQuantity(1, '1');
  var preview = browser.matching('POST', '/api/pricing/preview')[0];
  assert.equal(preview.body.coupon, 'WELCOME');
  browser.click('clear-cart');
  assert.equal(browser.element('preview-total').textContent, '₹0.00');
  assert.equal(browser.element('coupon-feedback').textContent, '');

  preview.reply(200, {
    totals: { subtotal: 100, discount: 5, tax: 4.75, total: 99.75 },
    couponStatus: { valid: true }
  });

  assert.equal(browser.element('cart-count').textContent, '0 SKUs, 0 units');
  assert.equal(browser.element('coupon').value, '');
  assert.equal(browser.element('preview-total').textContent, '₹0.00');
  assert.equal(browser.element('coupon-feedback').textContent, '');
});

test('Record Payment sends one keyed settlement while its reply is pending', function () {
  var browser = startBrowser();
  browser.click('btn-record-settlement');
  assert.equal(browser.element('btn-record-settlement').disabled, true);
  browser.click('btn-record-settlement');

  var settlements = browser.matching('POST', '/api/customers/1/settle');
  assert.equal(settlements.length, 1);
  assert.ok(settlements[0].headers['idempotency-key']);
  assert.equal(settlements[0].body.amount, '25');
});

test('checkout and settlement show network errors and retry with the same key', function () {
  var browser = startBrowser();
  browser.changeQuantity(1, '1');
  browser.click('place');
  browser.click('btn-record-settlement');

  [
    ['/api/orders', 'place', 'msg', 'textContent'],
    ['/api/customers/1/settle', 'btn-record-settlement', 'khata-msg', 'textContent']
  ].forEach(function (flow) {
    var request = browser.matching('POST', flow[0])[0];
    assert.ok(request.timeout > 0);
    request.emit('error');
    assert.match(browser.element(flow[2])[flow[3]], /connection/i);
    assert.equal(browser.element(flow[1]).disabled, false);
    browser.click(flow[1]);
    var retry = browser.matching('POST', flow[0])[1];
    assert.equal(retry.headers['idempotency-key'], request.headers['idempotency-key']);
    retry.emit('timeout');
    assert.match(browser.element(flow[2])[flow[3]], /timed out/i);
    assert.equal(browser.element(flow[2]).className, 'err');
    assert.equal(browser.element(flow[1]).disabled, false);
  });
});

test('coupon shortcuts are native focusable buttons', function () {
  var browser = startBrowser();
  assert.ok(browser.chips.length > 0);
  browser.chips.forEach(function (chip) {
    assert.equal(chip.tag, 'button');
    assert.equal(chip.getAttribute('type'), 'button');
    assert.notEqual(chip.getAttribute('tabindex'), '-1');
    assert.equal(typeof chip.onclick, 'function');
    ['onkeydown', 'onkeyup', 'onkeypress'].forEach(function (handler) {
      assert.equal(chip.getAttribute(handler), null);
      assert.equal(typeof chip[handler], 'undefined');
    });
  });
  browser.chips.find(function (chip) { return chip.getAttribute('data-code') === 'WELCOME'; }).onclick();
  assert.equal(browser.element('coupon').value, 'WELCOME');
});

test('only pending orders show a Mark Dispatched action', function () {
  var browser = startBrowser();
  browser.click('tab-orders');
  browser.matching('GET', '/api/orders?status=all&search=&from=&to=')[0].reply(200, [
    { id: 1001, date: '01/01/2022', status: 'pending' },
    { id: 1002, date: '01/01/2022', status: 'completed' }
  ]);

  var row = browser.element('#orders tbody').innerHTML;
  assert.match(row, /status-pill pending/);
  assert.match(row, /href="\/orders\/1001\/invoice"/);
  assert.deepEqual(Array.from(row.matchAll(/<button\b[^>]*>([^<]+)<\/button>/g), function (button) {
    return button[1];
  }), ['Mark Dispatched', 'Cancel', 'Cancel']);
  assert.match(row, /dispatchOrder\(1001\)/);
  assert.doesNotMatch(row, /dispatchOrder\(1002\)/);
});
