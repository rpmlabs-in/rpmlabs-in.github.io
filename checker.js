/*
 * RPM Labs Settlement Checker - pure logic (no DOM).
 * Runs in the browser (window.RPMChecker) and in Node (module.exports).
 * Nothing here reads or sends data over a network.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.RPMChecker = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- helpers ----------

  function stripBom(text) {
    return text && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text || '';
  }

  /** Parse delimited text. Quote handling (RFC 4180 style) only when quoted=true. */
  function parseDelimited(text, delim, quoted) {
    text = stripBom(text);
    var rows = [];
    if (!quoted) {
      var lines = text.split(/\r\n|\n|\r/);
      for (var k = 0; k < lines.length; k++) {
        if (lines[k].trim() === '') continue;
        rows.push(lines[k].split(delim));
      }
      return rows;
    }
    var row = [];
    var field = '';
    var inQ = false;
    var started = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (inQ) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else { inQ = false; }
        } else {
          field += c;
        }
        continue;
      }
      if (c === '"' && field === '') { inQ = true; started = true; continue; }
      if (c === delim) { row.push(field); field = ''; started = true; continue; }
      if (c === '\r') continue;
      if (c === '\n') {
        row.push(field);
        rows.push(row);
        row = []; field = ''; started = false;
        continue;
      }
      field += c; started = true;
    }
    if (started || field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(function (r) {
      return !(r.length === 1 && r[0].trim() === '');
    });
  }

  function normHeader(h) {
    return String(h || '').replace(/^﻿/, '').trim().toLowerCase().replace(/_/g, '-').replace(/\s+/g, ' ');
  }

  /** Parse a money string to integer cents (null if blank/invalid). Accepts 1,234.56 and 1.234,56. */
  function toCents(s) {
    if (s === null || s === undefined) return null;
    var t = String(s).trim().replace(/[£₹$€\s]/g, '');
    if (t === '') return null;
    var neg = false;
    if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
    if (/^-?[\d.]*\d,\d{1,2}$/.test(t)) {
      t = t.replace(/\./g, '').replace(',', '.');
    } else {
      t = t.replace(/,/g, '');
    }
    // Strict: digits with an optional sign and decimal part only (rejects "1e5", "0x10", "12abc").
    if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
    var n = Number(t);
    if (!isFinite(n)) return null;
    var cents = Math.round(n * 100);
    return neg ? -cents : cents;
  }

  function money(cents) {
    if (cents === null || cents === undefined) return '';
    var neg = cents < 0;
    var a = Math.abs(cents);
    var whole = Math.floor(a / 100);
    var frac = a % 100;
    return (neg ? '-' : '') + whole + '.' + (frac < 10 ? '0' : '') + frac;
  }

  function median(values) {
    if (!values.length) return null;
    var s = values.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function pct(x) {
    return (Math.round(x * 100) / 100).toFixed(2) + '%';
  }

  function isBlank(s) { return s === null || s === undefined || String(s).trim() === ''; }

  function shortVal(s) {
    s = String(s);
    return s.length > 30 ? s.slice(0, 30) + '...' : s;
  }

  /** One exception per rejected source row; these come first so lost rows are never silent. */
  function rejectedExceptions(code, rejected) {
    return rejected.map(function (x) {
      return ex(code, 'Row not read', 'Row ' + x.line + ' (header = row 1, blank lines not counted)', null,
        x.reason + ' This row is excluded from every total and check above, so the results are incomplete.',
        'Fix or re-export this row from the source system, then run the check again.');
    });
  }

  function ex(code, type, reference, amountCents, detail, check) {
    return {
      code: code,
      type: type,
      reference: reference,
      amount: amountCents,
      amountText: money(amountCents),
      detail: detail,
      check: check
    };
  }

  // ---------- format detection ----------

  var AMAZON_REQUIRED = ['settlement-id', 'total-amount', 'transaction-type', 'order-id', 'amount-type', 'amount-description', 'amount'];
  var SHOPIFY_REQUIRED = ['type', 'amount'];
  var SHOPIFY_SIGNALS = ['payout id', 'payout status', 'payout date', 'net', 'fee', 'available on'];

  function firstLine(text) {
    text = stripBom(text);
    var lines = text.split(/\r\n|\n|\r/);
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].trim() !== '') return lines[i];
    }
    return '';
  }

  /** Returns {format: 'amazon_v2'|'shopify_payouts'|null, headers: [...], error?: string} */
  function detectFormat(text) {
    var line = firstLine(text);
    if (!line) return { format: null, headers: [], error: 'The file is empty.' };
    if (line.indexOf('\t') >= 0) {
      var th = line.split('\t').map(normHeader);
      var okA = AMAZON_REQUIRED.every(function (h) { return th.indexOf(h) >= 0; });
      if (okA) return { format: 'amazon_v2', headers: th };
    }
    var ch = (parseDelimited(line, ',', true)[0] || []).map(normHeader);
    var okS = SHOPIFY_REQUIRED.every(function (h) { return ch.indexOf(h) >= 0; });
    var signals = SHOPIFY_SIGNALS.filter(function (h) { return ch.indexOf(h) >= 0; }).length;
    if (okS && signals >= 2 && (ch.indexOf('net') >= 0 || ch.indexOf('fee') >= 0)) {
      return { format: 'shopify_payouts', headers: ch };
    }
    var seen = (line.indexOf('\t') >= 0 ? line.split('\t') : ch).slice(0, 8).join(', ');
    return {
      format: null,
      headers: ch,
      error: 'This file was not recognised. The checker reads two formats: an Amazon settlement flat file V2 ' +
        '(tab-delimited .txt with columns such as settlement-id, total-amount, amount-type, amount) and a Shopify ' +
        'Payments payout transactions CSV (columns such as Type, Amount, Fee, Net, Payout ID). First columns found: ' + seen
    };
  }

  // ---------- Amazon settlement flat file V2 ----------

  function parseAmazon(text) {
    var rows = parseDelimited(text, '\t', false);
    if (!rows.length) throw new Error('The file is empty.');
    var headers = rows[0].map(normHeader);
    var records = [];
    var rejected = [];
    var summaryRows = 0;
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      var o = { _line: i + 1 };
      for (var j = 0; j < headers.length; j++) o[headers[j]] = (r[j] === undefined ? '' : String(r[j]).trim());
      o._amount = toCents(o['amount']);
      var isSummary = !isBlank(o['total-amount']) && isBlank(o['amount']);
      if (r.length > headers.length) {
        o._rejected = 'Row has ' + r.length + ' fields but the header has ' + headers.length + ' (a tab inside a field, or a damaged row).';
      } else if (isSummary) {
        summaryRows++;
      } else if (isBlank(o['amount'])) {
        o._rejected = 'The amount field is blank on a transaction row.';
      } else if (o._amount === null) {
        o._rejected = 'The amount "' + shortVal(o['amount']) + '" is not a number.';
      }
      if (o._rejected) { o._amount = null; rejected.push({ line: o._line, reason: o._rejected }); }
      records.push(o);
    }
    var hdr = null;
    for (var k = 0; k < records.length; k++) {
      if (!records[k]._rejected && records[k]['total-amount'] !== '' && records[k]['total-amount'] !== undefined) { hdr = records[k]; break; }
    }
    var settlement = {
      id: hdr ? hdr['settlement-id'] : (records[0] ? records[0]['settlement-id'] : ''),
      start: hdr ? hdr['settlement-start-date'] : '',
      end: hdr ? hdr['settlement-end-date'] : '',
      deposit: hdr ? hdr['deposit-date'] : '',
      total: hdr ? toCents(hdr['total-amount']) : null,
      totalRaw: hdr ? hdr['total-amount'] : '',
      currency: hdr ? hdr['currency'] : ''
    };
    return {
      format: 'amazon_v2', headers: headers, records: records, settlement: settlement,
      rejected: rejected, sourceRowCount: rows.length - 1, summaryRowCount: summaryRows
    };
  }

  var RESERVE_RE = /reserve|\bhold\b/i;

  function lc(s) { return String(s || '').toLowerCase(); }

  function isReserve(r) {
    return RESERVE_RE.test(r['transaction-type']) || RESERVE_RE.test(r['amount-type']) || RESERVE_RE.test(r['amount-description']);
  }

  function isPrincipal(r) {
    return lc(r['amount-type']) === 'itemprice' && lc(r['amount-description']) === 'principal';
  }

  function isCommission(r) {
    var d = lc(r['amount-description']);
    return lc(r['amount-type']) === 'itemfees' && /commission|referral/.test(d) && !/refund/.test(d);
  }

  function itemKey(r) {
    return r['order-id'] + '|' + (r['order-item-code'] || r['sku'] || '');
  }

  function checkAmazon(parsed) {
    var s = parsed.settlement;
    var rejected = parsed.rejected || [];
    var lines = parsed.records.filter(function (r) { return !r._rejected && r._amount !== null; });
    var exceptions = rejectedExceptions('AMZ0', rejected);
    var sum = 0;
    lines.forEach(function (r) { sum += r._amount; });

    // Check 1: settlement total vs sum of lines
    if (s.total === null) {
      exceptions.push(ex('AMZ1', 'Settlement total missing', 'Settlement ' + s.id, null,
        isBlank(s.totalRaw) ? 'No total-amount found in the first data row.' : 'The total-amount "' + shortVal(s.totalRaw) + '" is not a number.',
        'Re-download the settlement report from Seller Central.'));
    } else if (Math.abs(sum - s.total) > 1) {
      exceptions.push(ex('AMZ1', 'Settlement total does not match lines', 'Settlement ' + s.id, sum - s.total,
        'Reported total ' + money(s.total) + ', sum of ' + lines.length + ' lines ' + money(sum) +
        ', difference (lines minus total) ' + money(sum - s.total) + '.',
        'Check for missing or late-posted lines; compare with the payments report and the bank deposit.'));
    }

    var orderRows = lines.filter(function (r) { return lc(r['transaction-type']) === 'order'; });
    var refundRows = lines.filter(function (r) { return lc(r['transaction-type']) === 'refund'; });
    var orderIds = {};
    orderRows.forEach(function (r) { if (r['order-id']) orderIds[r['order-id']] = true; });

    // Check 2: refund without an Order row in this file
    var refundsByOrder = {};
    refundRows.forEach(function (r) {
      var id = r['order-id'];
      if (!refundsByOrder[id]) refundsByOrder[id] = { total: 0, n: 0 };
      refundsByOrder[id].total += r._amount;
      refundsByOrder[id].n++;
    });
    var refundedOrders = Object.keys(refundsByOrder);
    refundedOrders.forEach(function (id) {
      if (!orderIds[id]) {
        exceptions.push(ex('AMZ2', 'Refund with no order in this settlement', 'Order ' + (id || '(blank)'), refundsByOrder[id].total,
          'Informational: ' + refundsByOrder[id].n + ' refund line(s) for an order that has no Order row in this file. It may belong to an earlier settlement.',
          'Find the original sale in an earlier settlement and confirm the refund is posted against it.'));
      }
    });

    // Group Order rows per order item
    var items = {};
    var itemOrder = [];
    orderRows.forEach(function (r) {
      var k = itemKey(r);
      if (!items[k]) {
        items[k] = { orderId: r['order-id'], sku: '', principal: 0, hasPrincipal: false, commission: 0, hasCommission: false, fees: 0, hasFees: false };
        itemOrder.push(k);
      }
      var it = items[k];
      if (r.sku && !it.sku) it.sku = r.sku;
      if (isPrincipal(r)) { it.principal += r._amount; it.hasPrincipal = true; }
      if (lc(r['amount-type']) === 'itemfees') { it.fees += r._amount; it.hasFees = true; }
      if (isCommission(r)) { it.commission += r._amount; it.hasCommission = true; }
    });

    // Check 3: commission % of principal vs SKU median (file median if < 3 points)
    var points = [];
    itemOrder.forEach(function (k) {
      var it = items[k];
      if (it.hasPrincipal && it.hasCommission && it.principal > 0) {
        points.push({ key: k, it: it, rate: (-it.commission / it.principal) * 100 });
      }
    });
    var fileMedian = median(points.map(function (p) { return p.rate; }));
    var bySku = {};
    points.forEach(function (p) { (bySku[p.it.sku] = bySku[p.it.sku] || []).push(p.rate); });
    points.forEach(function (p) {
      var skuRates = bySku[p.it.sku];
      var useSku = skuRates.length >= 3;
      var base = useSku ? median(skuRates) : fileMedian;
      if (Math.abs(p.rate - base) > 2) {
        var expected = Math.round(-base / 100 * p.it.principal);
        exceptions.push(ex('AMZ3', 'Commission rate outside usual range', 'Order ' + p.it.orderId + ' / SKU ' + (p.it.sku || '(none)'),
          p.it.commission - expected,
          'Commission ' + money(p.it.commission) + ' on principal ' + money(p.it.principal) + ' = ' + pct(p.rate) +
          '; ' + (useSku ? 'SKU' : 'file-wide') + ' median ' + pct(base) + '. Amount shown is commission minus the median-rate commission.',
          'Check the SKU category and price; if the fee is wrong, raise a fee case with Amazon.'));
      }
    });

    // Check 4: order item with fees but no Principal
    itemOrder.forEach(function (k) {
      var it = items[k];
      if (it.hasFees && !it.hasPrincipal) {
        exceptions.push(ex('AMZ4', 'Fees with no sale price (Principal)', 'Order ' + it.orderId + (it.sku ? ' / SKU ' + it.sku : ''), it.fees,
          'Order row has item fees totalling ' + money(it.fees) + ' but no ItemPrice/Principal line in this file.',
          'Look for the Principal in another settlement; if the sale never posted, raise a case.'));
      }
    });

    // Check 5: reserves and holds
    var reserveRows = lines.filter(isReserve);
    var reserveGroups = groupBy(reserveRows, function (r) { return r['amount-description'] || r['transaction-type'] || r['amount-type']; });
    reserveGroups.forEach(function (g) {
      exceptions.push(ex('AMZ5', 'Reserve or hold', g.key, g.total,
        g.n + ' line(s) totalling ' + money(g.total) + '.',
        'Post reserve movements to a receivable from Amazon, not to fees; track the release in the next settlement.'));
    });

    // Check 6: other adjustments, by amount-description
    var otherRows = lines.filter(function (r) {
      var tt = lc(r['transaction-type']);
      return tt !== 'order' && tt !== 'refund' && !isReserve(r);
    });
    var otherGroups = groupBy(otherRows, function (r) { return r['amount-description'] || r['amount-type'] || r['transaction-type'] || '(blank)'; });
    otherGroups.forEach(function (g) {
      var types = uniq(g.rows.map(function (r) { return [r['transaction-type'], r['amount-type']].filter(Boolean).join(' / '); }));
      exceptions.push(ex('AMZ6', 'Other adjustment', g.key, g.total,
        g.n + ' line(s) totalling ' + money(g.total) + ' (' + types.join('; ') + ').',
        'Classify (reimbursement, storage, advertising, subscription, etc.) and tie reimbursements to inventory records.'));
    });

    // Check 7: duplicate rows (same order-id, amount-type, amount-description, amount, posted-date)
    var dupMap = {};
    var dupOrder = [];
    lines.forEach(function (r) {
      if (!r['order-id']) return;
      var k = [r['order-id'], r['amount-type'], r['amount-description'], r._amount, r['posted-date']].join('|');
      if (!dupMap[k]) { dupMap[k] = []; dupOrder.push(k); }
      dupMap[k].push(r);
    });
    dupOrder.forEach(function (k) {
      var g = dupMap[k];
      if (g.length > 1) {
        var r0 = g[0];
        var codes = uniq(g.map(function (r) { return r['order-item-code']; }).filter(Boolean));
        exceptions.push(ex('AMZ7', 'Possible duplicate line', 'Order ' + r0['order-id'], r0._amount * (g.length - 1),
          g.length + ' identical lines: ' + r0['amount-type'] + ' / ' + r0['amount-description'] + ' ' + money(r0._amount) +
          ' on ' + r0['posted-date'] + ' (file lines ' + g.map(function (r) { return r._line; }).join(', ') + ')' +
          (codes.length > 1 ? '; different order-item-codes, so these may be separate items.' : '.') +
          ' Amount shown is the extra beyond one line.',
          'Confirm against the order in Seller Central; if charged twice, raise a reimbursement case.'));
      }
    });

    var principal = 0, itemFees = 0, refundTotal = 0, otherTotal = 0, reserveTotal = 0;
    orderRows.forEach(function (r) { if (isPrincipal(r)) principal += r._amount; if (lc(r['amount-type']) === 'itemfees') itemFees += r._amount; });
    refundRows.forEach(function (r) { refundTotal += r._amount; });
    otherRows.forEach(function (r) { otherTotal += r._amount; });
    reserveRows.forEach(function (r) { reserveTotal += r._amount; });

    return {
      format: 'amazon_v2',
      formatLabel: 'Amazon settlement flat file V2',
      summary: {
        settlementId: s.id,
        period: (s.start || '?') + ' to ' + (s.end || '?'),
        depositDate: s.deposit,
        currency: s.currency,
        reportedTotal: s.total,
        sumOfLines: sum,
        difference: s.total === null ? null : sum - s.total,
        sourceRowCount: parsed.sourceRowCount,
        summaryRowCount: parsed.summaryRowCount,
        rejectedCount: rejected.length,
        lineCount: lines.length,
        orderCount: Object.keys(orderIds).length,
        refundedOrderCount: refundedOrders.length,
        principal: principal,
        orderItemFees: itemFees,
        refunds: refundTotal,
        reserves: reserveTotal,
        otherAdjustments: otherTotal,
        commissionMedianPct: fileMedian,
        exceptionCount: exceptions.length
      },
      rejected: rejected,
      exceptions: exceptions
    };
  }

  function groupBy(rows, keyFn) {
    var map = {};
    var order = [];
    rows.forEach(function (r) {
      var k = keyFn(r);
      if (!map[k]) { map[k] = { key: k, rows: [], total: 0, n: 0 }; order.push(k); }
      map[k].rows.push(r);
      map[k].total += r._amount;
      map[k].n++;
    });
    return order.map(function (k) { return map[k]; });
  }

  function uniq(arr) {
    var seen = {};
    return arr.filter(function (x) { if (seen[x]) return false; seen[x] = true; return true; });
  }

  // ---------- Shopify Payments payout transactions ----------

  var SHOPIFY_COLS = {
    'transaction date': 'date', 'type': 'type', 'order': 'order', 'card brand': 'cardBrand', 'card source': 'cardSource',
    'payout status': 'payoutStatus', 'payout date': 'payoutDate', 'payout id': 'payoutId', 'available on': 'availableOn',
    'amount': 'amount', 'fee': 'fee', 'net': 'net', 'checkout': 'checkout', 'payment method name': 'paymentMethod',
    'presentment amount': 'presentmentAmount', 'presentment currency': 'presentmentCurrency', 'currency': 'currency'
  };

  function parseShopify(text) {
    var rows = parseDelimited(text, ',', true);
    if (!rows.length) throw new Error('The file is empty.');
    var headers = rows[0].map(normHeader);
    var idx = {};
    headers.forEach(function (h, i) { if (SHOPIFY_COLS[h] && idx[SHOPIFY_COLS[h]] === undefined) idx[SHOPIFY_COLS[h]] = i; });
    var hasFee = idx.fee !== undefined;
    var hasNet = idx.net !== undefined;
    var records = [];
    var rejected = [];
    var derived = 0;
    for (var i = 1; i < rows.length; i++) {
      var r = rows[i];
      var o = { _line: i + 1 };
      Object.keys(SHOPIFY_COLS).forEach(function (h) {
        var key = SHOPIFY_COLS[h];
        o[key] = idx[key] === undefined ? '' : String(r[idx[key]] === undefined ? '' : r[idx[key]]).trim();
      });
      o._amount = toCents(o.amount);
      o._fee = toCents(o.fee);
      o._net = toCents(o.net);
      var reason = null;
      if (r.length !== headers.length) {
        reason = 'Row has ' + r.length + ' fields but the header has ' + headers.length + ' (an unquoted comma, or a damaged row).';
      } else if (isBlank(o.amount)) {
        reason = 'The Amount field is blank.';
      } else if (o._amount === null) {
        reason = 'The Amount "' + shortVal(o.amount) + '" is not a number.';
      } else if (hasFee && !isBlank(o.fee) && o._fee === null) {
        reason = 'The Fee "' + shortVal(o.fee) + '" is not a number.';
      } else if (hasNet && isBlank(o.net)) {
        reason = 'The Net field is blank.';
      } else if (hasNet && o._net === null) {
        reason = 'The Net "' + shortVal(o.net) + '" is not a number.';
      }
      if (reason) {
        o._rejected = reason;
        o._amount = null; o._fee = null; o._net = null;
        rejected.push({ line: o._line, reason: reason });
      } else if (!hasNet) {
        // Only when the file has no Net column at all: derive Net as Amount minus Fee, and say so.
        o._net = o._amount - Math.abs(o._fee || 0);
        o._netDerived = true;
        derived++;
      }
      records.push(o);
    }
    return {
      format: 'shopify_payouts', headers: headers, columns: idx, records: records,
      rejected: rejected, sourceRowCount: rows.length - 1, netDerivedCount: derived
    };
  }

  function isCharge(r) {
    var t = lc(r.type);
    return t === 'charge' || t === 'sale' || t === 'payment';
  }

  function ref(r) {
    return r.order ? 'Order ' + r.order : (r.checkout ? 'Checkout ' + r.checkout : 'Line ' + r._line);
  }

  function checkShopify(parsed) {
    var rejected = parsed.rejected || [];
    var lines = parsed.records.filter(function (r) { return !r._rejected && (r._amount !== null || r._net !== null); });
    var exceptions = rejectedExceptions('SHP0', rejected);

    // Check 1: per payout net
    var payouts = {};
    var payoutOrder = [];
    lines.forEach(function (r) {
      if (!r.payoutId) return;
      if (!payouts[r.payoutId]) {
        payouts[r.payoutId] = { id: r.payoutId, date: r.payoutDate, status: r.payoutStatus, count: 0, net: 0 };
        payoutOrder.push(r.payoutId);
      }
      payouts[r.payoutId].count++;
      payouts[r.payoutId].net += r._net || 0;
    });
    var payoutList = payoutOrder.map(function (k) { return payouts[k]; });
    payoutList.forEach(function (p) {
      if (p.net <= 0) {
        exceptions.push(ex('SHP1', p.net < 0 ? 'Negative payout' : 'Zero payout', 'Payout ' + p.id, p.net,
          'Net of ' + p.count + ' transaction(s) is ' + money(p.net) + (p.date ? ' (payout date ' + p.date + ')' : '') + '.',
          'Expect a bank debit or a deduction from the next payout; post refunds and disputes against their orders.'));
      }
    });

    // Check 2: refunds
    lines.forEach(function (r) {
      if (/refund/i.test(r.type)) {
        exceptions.push(ex('SHP2', 'Refund', ref(r), r._amount,
          'Refund on ' + (r.date || '?') + ', net ' + money(r._net) + (r.payoutId ? ', payout ' + r.payoutId : ', not yet paid out') + '.',
          'Match to the credit note or return record and the original sale.'));
      }
    });

    // Check 3: chargebacks, disputes, adjustments
    lines.forEach(function (r) {
      if (/chargeback|dispute|adjustment/i.test(r.type)) {
        exceptions.push(ex('SHP3', 'Chargeback, dispute or adjustment', ref(r), r._net,
          'Type "' + r.type + '": amount ' + money(r._amount) + ', fee ' + money(r._fee) + ', net ' + money(r._net) + '.',
          'Check the dispute status in Shopify admin; post any fee to bank charges and watch for a reversal if won.'));
      }
    });

    // Check 4: fee % of amount vs file median (charges only)
    var feePoints = [];
    lines.forEach(function (r) {
      if (isCharge(r) && r._amount > 0 && r._fee !== null) {
        feePoints.push({ r: r, rate: Math.abs(r._fee) / r._amount * 100 });
      }
    });
    var feeMedian = median(feePoints.map(function (p) { return p.rate; }));
    feePoints.forEach(function (p) {
      if (Math.abs(p.rate - feeMedian) > 1.5) {
        var expected = Math.round(feeMedian / 100 * p.r._amount);
        exceptions.push(ex('SHP4', 'Fee rate outside usual range', ref(p.r), Math.abs(p.r._fee) - expected,
          'Fee ' + money(Math.abs(p.r._fee)) + ' on ' + money(p.r._amount) + ' = ' + pct(p.rate) + '; file median ' + pct(feeMedian) +
          (p.r.cardBrand ? '; card ' + p.r.cardBrand : '') + '. Amount shown is fee minus the median-rate fee.',
          'Check card type and region (international or commercial cards cost more); query Shopify if unexplained.'));
      }
    });

    // Check 5: refunds larger than charges, per order
    var byOrder = {};
    var orderOrder = [];
    lines.forEach(function (r) {
      if (!r.order) return;
      if (!byOrder[r.order]) { byOrder[r.order] = { charged: 0, refunded: 0 }; orderOrder.push(r.order); }
      if (isCharge(r) && r._amount > 0) byOrder[r.order].charged += r._amount;
      if (/refund/i.test(r.type)) byOrder[r.order].refunded += Math.abs(r._amount || 0);
    });
    orderOrder.forEach(function (o) {
      var g = byOrder[o];
      if (g.refunded > g.charged + 1) {
        exceptions.push(ex('SHP5', 'Refund larger than charge', 'Order ' + o, g.charged - g.refunded,
          'Charged ' + money(g.charged) + ', refunded ' + money(g.refunded) + ' in this file' +
          (g.charged === 0 ? ' (no charge in this file; the sale may be in an earlier export).' : '.'),
          'Check refund approvals; recover the excess or record it as goodwill.'));
      }
    });

    // Check 6: no payout ID
    lines.forEach(function (r) {
      if (!r.payoutId) {
        exceptions.push(ex('SHP6', 'Not yet paid out', ref(r), r._net,
          'Type "' + r.type + '" on ' + (r.date || '?') + ' has no Payout ID' + (r.payoutStatus ? ' (status ' + r.payoutStatus + ')' : '') + '.',
          'At period end, treat as a receivable from Shopify; confirm it appears in a later payout.'));
      }
    });

    var gross = 0, refunds = 0, disputes = 0, fees = 0, net = 0, unpaidNet = 0, unpaidCount = 0;
    lines.forEach(function (r) {
      if (isCharge(r)) gross += r._amount || 0;
      if (/refund/i.test(r.type)) refunds += r._amount || 0;
      if (/chargeback|dispute|adjustment/i.test(r.type)) disputes += r._net || 0;
      fees += Math.abs(r._fee || 0);
      net += r._net || 0;
      if (!r.payoutId) { unpaidNet += r._net || 0; unpaidCount++; }
    });
    var currencies = uniq(lines.map(function (r) { return r.currency; }).filter(Boolean));

    return {
      format: 'shopify_payouts',
      formatLabel: 'Shopify Payments payout transactions',
      summary: {
        currency: currencies.join(', '),
        sourceRowCount: parsed.sourceRowCount,
        rejectedCount: rejected.length,
        netDerivedCount: parsed.netDerivedCount || 0,
        lineCount: lines.length,
        grossCharges: gross,
        refunds: refunds,
        disputesAndAdjustments: disputes,
        fees: fees,
        net: net,
        payoutCount: payoutList.length,
        paidOutNet: net - unpaidNet,
        unpaidCount: unpaidCount,
        unpaidNet: unpaidNet,
        feeMedianPct: feeMedian,
        exceptionCount: exceptions.length
      },
      payouts: payoutList,
      rejected: rejected,
      exceptions: exceptions
    };
  }

  // ---------- top level ----------

  /** Detect, parse and check. Returns a result object or {error: '...'}. */
  function analyse(text) {
    var d = detectFormat(text);
    var res;
    if (d.format === 'amazon_v2') res = checkAmazon(parseAmazon(text));
    else if (d.format === 'shopify_payouts') res = checkShopify(parseShopify(text));
    else return { error: d.error };
    // Fail closed: never present a result built from zero readable transaction rows.
    if (res.summary.lineCount === 0) {
      var rj = res.rejected || [];
      return {
        error: 'No transaction rows in this file could be read, so there is nothing to check.' +
          (rj.length ? ' ' + rj.length + ' row(s) were rejected; the first: row ' + rj[0].line + ': ' + rj[0].reason : '')
      };
    }
    return res;
  }

  function csvCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    // Guard against spreadsheet formula injection for non-numeric text.
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function exceptionsToCSV(exceptions) {
    var out = [['type', 'reference', 'amount', 'detail', 'suggested_check'].join(',')];
    exceptions.forEach(function (e) {
      out.push([e.type, e.reference, e.amountText, e.detail, e.check].map(csvCell).join(','));
    });
    return out.join('\r\n') + '\r\n';
  }

  return {
    parseDelimited: parseDelimited,
    toCents: toCents,
    money: money,
    median: median,
    detectFormat: detectFormat,
    parseAmazon: parseAmazon,
    checkAmazon: checkAmazon,
    parseShopify: parseShopify,
    checkShopify: checkShopify,
    analyse: analyse,
    exceptionsToCSV: exceptionsToCSV
  };
});
