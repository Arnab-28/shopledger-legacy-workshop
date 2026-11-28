var tax = require('./tax');
var coupons = require('./coupons');
var inventory = require('./inventory');

exports.resolveItems = function (products, requested) {
  if (!Array.isArray(requested)) return { error: 'Items must be an array' };
  var items = [];
  for (var i = 0; i < requested.length; i++) {
    var line = requested[i] || {};
    var product = inventory.find(products, line.id);
    if (!product) return { error: 'Unknown product ID ' + line.id };

    var qty = typeof line.qty === 'number' || typeof line.qty === 'string' ? Number(line.qty) : NaN;
    if (!Number.isSafeInteger(qty) || qty < 1) {
      return { error: 'Quantity must be a positive whole number' };
    }
    items.push({
      id: product.id,
      sku: product.sku,
      name: product.name,
      hsn: product.hsn,
      price: product.price,
      qty: qty,
      gstRate: tax.getRateForItem(product)
    });
  }
  return { items: items };
};

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

exports.round2 = round2;

exports.subtotal = function (items) {
  var s = 0;
  for (var i = 0; i < items.length; i++) {
    s += Number(items[i].price) * Number(items[i].qty);
  }
  return round2(s);
};

exports.discount = function (subtotal, code) {
  return coupons.calculateDiscount(subtotal, code);
};

// Updated Jul 2021 (Vikram):
// 1. Apportion cart-level coupon discount across line items proportionally
// 2. Apply item-specific HSN GST slab (5%, 12%, 18%) on post-discount taxable value
exports.computeTotals = function (items, code, legacyDiscountRounding) {
  var sub = exports.subtotal(items);
  var disc = exports.discount(sub, code);
  var discountRatio = sub > 0 ? disc / sub : 0;

  var totalTax = 0;
  var runningGross = 0;
  var allocatedDiscount = 0;
  var lineBreakdowns = [];

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var gross = Number(it.price) * Number(it.qty);
    var lineGross = round2(gross);
    runningGross += gross;
    var roundedAllocation = i === items.length - 1 ? disc : Math.min(disc, round2(runningGross * discountRatio));
    var lineDiscount = legacyDiscountRounding ? round2(lineGross * discountRatio) : round2(roundedAllocation - allocatedDiscount);
    allocatedDiscount = roundedAllocation;
    var lineTaxable = round2(lineGross - lineDiscount);
    var rate = tax.getRateForItem(it);
    var lineTax = round2(lineTaxable * rate);

    totalTax = round2(totalTax + lineTax);
    lineBreakdowns.push({
      id: it.id,
      name: it.name,
      hsn: it.hsn || '',
      gstPercent: Math.round(rate * 100),
      gross: lineGross,
      discount: lineDiscount,
      taxable: lineTaxable,
      tax: lineTax,
      net: round2(lineTaxable + lineTax)
    });
  }

  var taxable = round2(sub - disc);
  var split = tax.splitCgstSgst(totalTax);

  return {
    subtotal: round2(sub),
    discount: round2(disc),
    taxable: taxable,
    tax: round2(totalTax),
    cgst: split.cgst,
    sgst: split.sgst,
    total: round2(taxable + totalTax),
    lines: lineBreakdowns
  };
};
