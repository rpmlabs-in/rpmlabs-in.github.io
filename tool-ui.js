/* Settlement Checker - browser UI. All processing is local; this file makes no network requests. */
(function () {
  'use strict';
  var C = window.RPMChecker;
  var $ = function (id) { return document.getElementById(id); };
  var lastResult = null;
  var lastName = 'settlement';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function showError(msg) {
    var box = $('error');
    box.textContent = msg;
    box.hidden = false;
    $('results').hidden = true;
  }

  function card(label, value, note) {
    var d = el('div', 'card');
    d.appendChild(el('div', 'card-label', label));
    d.appendChild(el('div', 'card-value', value));
    if (note) d.appendChild(el('div', 'card-note', note));
    return d;
  }

  function m(c) { return c === null || c === undefined ? 'n/a' : C.money(c); }

  function renderSummary(res) {
    var s = res.summary;
    var wrap = $('cards');
    wrap.textContent = '';
    if (res.format === 'amazon_v2') {
      var diffOk = s.difference !== null && Math.abs(s.difference) <= 1;
      wrap.appendChild(card('Settlement', s.settlementId || 'n/a', s.period));
      wrap.appendChild(card('Reported total (' + (s.currency || '?') + ')', m(s.reportedTotal), 'Deposit date ' + (s.depositDate || 'n/a')));
      wrap.appendChild(card('Sum of lines', m(s.sumOfLines), s.lineCount + ' lines'));
      wrap.appendChild(card('Difference', m(s.difference), diffOk ? 'Within 0.01' : 'Lines minus reported total'));
      wrap.appendChild(card('Orders / refunded orders', s.orderCount + ' / ' + s.refundedOrderCount));
      wrap.appendChild(card('Reserves (net)', m(s.reserves)));
      wrap.appendChild(card('Exceptions', String(s.exceptionCount)));
    } else {
      wrap.appendChild(card('Rows (' + (s.currency || '?') + ')', String(s.lineCount), s.payoutCount + ' payouts'));
      wrap.appendChild(card('Gross charges', m(s.grossCharges)));
      wrap.appendChild(card('Refunds', m(s.refunds)));
      wrap.appendChild(card('Fees', m(s.fees)));
      wrap.appendChild(card('Net (all rows)', m(s.net), 'Paid out ' + m(s.paidOutNet)));
      wrap.appendChild(card('Not yet paid out', m(s.unpaidNet), s.unpaidCount + ' rows'));
      wrap.appendChild(card('Exceptions', String(s.exceptionCount)));
    }
    var pw = $('payouts-wrap');
    pw.hidden = !(res.payouts && res.payouts.length);
    if (res.payouts) {
      var tb = $('payouts-body');
      tb.textContent = '';
      res.payouts.forEach(function (p) {
        var tr = el('tr', p.net <= 0 ? 'flag' : '');
        [p.id, p.date || '', p.status || '', String(p.count), C.money(p.net)].forEach(function (v, i) {
          tr.appendChild(el('td', i >= 3 ? 'num' : '', v));
        });
        tb.appendChild(tr);
      });
    }
  }

  function renderExceptions(list) {
    var tb = $('exceptions-body');
    tb.textContent = '';
    if (!list.length) {
      var tr = el('tr');
      var td = el('td', '', 'No exceptions found by these checks, and every data row was read.');
      td.colSpan = 5;
      tr.appendChild(td);
      tb.appendChild(tr);
      return;
    }
    list.forEach(function (e) {
      var tr = el('tr');
      tr.appendChild(el('td', '', e.type));
      tr.appendChild(el('td', 'ref', e.reference));
      tr.appendChild(el('td', 'num', e.amountText));
      tr.appendChild(el('td', '', e.detail));
      tr.appendChild(el('td', '', e.check));
      tb.appendChild(tr);
    });
  }

  function run(text, name) {
    $('error').hidden = true;
    var res;
    try {
      res = C.analyse(text);
    } catch (err) {
      showError('Could not read this file: ' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (res.error) { showError(res.error); return; }
    lastResult = res;
    lastName = (name || 'settlement').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_');
    $('detected').textContent = 'Detected format: ' + res.formatLabel + (name ? ' (' + name + ')' : '') +
      '. Rows read: ' + res.summary.lineCount + ' of ' + res.summary.sourceRowCount + ' data rows' +
      (res.summary.summaryRowCount ? ' (' + res.summary.summaryRowCount + ' settlement summary row)' : '') + '.';
    var warn = $('warning');
    var notes = [];
    if (res.summary.rejectedCount) {
      notes.push('Incomplete result: ' + res.summary.rejectedCount + ' row(s) could not be read and are left out of every total and check. ' +
        'They are listed first in the exceptions table as "Row not read". Fix or re-export the file before relying on these figures.');
    }
    if (res.summary.netDerivedCount) {
      notes.push('This file has no Net column, so Net was calculated as Amount minus Fee for ' + res.summary.netDerivedCount + ' row(s).');
    }
    warn.textContent = notes.join(' ');
    warn.hidden = !notes.length;
    renderSummary(res);
    renderExceptions(res.exceptions);
    $('results').hidden = false;
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function readFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () { run(String(reader.result), file.name); };
    reader.onerror = function () { showError('The file could not be read by the browser.'); };
    reader.readAsText(file);
  }

  function loadExample(kind) {
    var ex = self.RPM_EXAMPLES;
    if (!ex || !ex[kind]) { showError('Example data is missing.'); return; }
    run(ex[kind], kind === 'amazon' ? 'fictional_amazon_settlement_example.txt' : 'fictional_shopify_payouts_example.csv');
  }

  function download() {
    if (!lastResult) return;
    var blob = new Blob([C.exceptionsToCSV(lastResult.exceptions)], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = lastName + '_exceptions.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  document.addEventListener('DOMContentLoaded', function () {
    var input = $('file');
    var zone = $('dropzone');
    input.addEventListener('change', function () { readFile(input.files[0]); });
    ['dragenter', 'dragover'].forEach(function (ev) {
      zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('over'); });
    });
    zone.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files.length) readFile(e.dataTransfer.files[0]);
    });
    $('ex-amazon').addEventListener('click', function () { loadExample('amazon'); });
    $('ex-shopify').addEventListener('click', function () { loadExample('shopify'); });
    $('download').addEventListener('click', download);
    // ?example=amazon or ?example=shopify loads an example on open (used for testing and linking).
    var q = /[?&]example=(amazon|shopify)\b/.exec(location.search);
    if (q) loadExample(q[1]);
  });
})();
