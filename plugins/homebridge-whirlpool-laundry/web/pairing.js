(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  var toastBox = null;
  function toast(kind, title, msg) {
    if (!toastBox) {
      toastBox = document.createElement('div');
      toastBox.className = 'toasts';
      document.body.appendChild(toastBox);
    }
    var el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.innerHTML = '<div class="ti">' + (kind === 'error' ? '!' : '✓') + '</div><div><b>' + esc(title) + '</b><span>' + esc(msg) + '</span></div>';
    toastBox.appendChild(el);
    setTimeout(function () { el.remove(); }, 5000);
  }

  function step(n) {
    [1, 2, 3].forEach(function (i) {
      var el = $('st' + i);
      if (!el) return;
      el.classList.toggle('act', i === n);
      el.classList.toggle('done', i < n);
    });
  }

  function fetchJson(url, opts) {
    opts = opts || {};
    opts.cache = 'no-store';
    return fetch(url, opts).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || j.success === false) throw new Error(j.message || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  function fmtMinutes(sec) {
    var n = Number(sec || 0);
    if (!n || n <= 0) return 'Idle';
    var m = Math.ceil(n / 60);
    if (m >= 60) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm left';
    return m + ' min left';
  }

  function renderStatus(data) {
    var paired = Boolean(data.paired);
    var apps = data.appliances || [];
    var acct = data.account || {};

    $('paired-card').classList.toggle('hidden', !paired);
    $('login-card').classList.toggle('hidden', paired && apps.length > 0);
    $('danger-card').classList.toggle('hidden', !paired);

    if (acct.brand) $('brand').value = acct.brand;
    if (acct.region) $('region').value = acct.region;

    var chips = [];
    chips.push('<span class="chip ' + (paired ? 'on' : 'bad') + '"><span class="dot"></span>' +
      esc(paired ? ('Paired · ' + apps.length + (apps.length === 1 ? ' appliance' : ' appliances')) : 'Pairing required') + '</span>');
    chips.push('<span class="chip on">127.0.0.1 only (Localhost Locked)</span>');
    if (acct.emailMasked) chips.push('<span class="chip">' + esc(acct.emailMasked) + ' · ' + esc((acct.brand || '').toUpperCase()) + '</span>');
    $('h-chips').innerHTML = chips.join('');

    if (paired) {
      $('ok-title').textContent = 'Paired (' + (acct.emailMasked || 'Whirlpool Account') + ')';
      $('ok-sub').textContent = apps.length
        ? (apps.length + ' laundry appliance(s) live in Apple Home via Whirlpool Laundry Bridge.')
        : 'Signed in, but no washers or dryers were reported yet. Check that your appliances are online in the Whirlpool app and click Rescan.';
    }

    if (!apps.length) {
      $('app-cards').innerHTML = '<div class="card warn"><div class="ct">Appliances</div><div class="cv sm">' +
        (paired ? '0 washers/dryers found' : 'Waiting for pairing') +
        '</div><div class="cs">' + (paired ? 'Verify appliances are registered in your Whirlpool/Maytag mobile app.' : 'Complete the sign-in form above.') + '</div></div>';
      return;
    }

    $('app-cards').innerHTML = apps.map(function (a) {
      var st = a.state || {};
      var cls = !st.online ? 'bad' : (st.isRunning ? 'acc' : (st.isComplete ? 'good' : 'good'));
      var kindLabel = a.kind === 'dryer' ? 'Dryer' : 'Washer';
      var stateText = !st.online ? 'Offline' : (st.isRunning ? ('Running · ' + (st.phase || '')) : (st.isPaused ? 'Paused' : (st.isComplete ? 'Cycle Complete' : 'Standby / Ready')));
      var timerText = st.isRunning || st.isPaused ? fmtMinutes(st.timeRemainingSec) : '0 min';
      var doorText = st.doorOpen ? 'Door Open' : 'Door Closed';
      return (
        '<div class="card ' + cls + '">' +
          '<div class="ct">' + esc(kindLabel + ' · ' + (a.backend === 'awsiot' ? 'AWS IoT' : '6th Sense Cloud')) + '</div>' +
          '<div class="cv sm">' + esc(a.name) + '</div>' +
          '<div class="cs"><b>' + esc(stateText) + '</b> · ' + esc(timerText) + ' · ' + esc(doorText) + '</div>' +
          '<div class="cs mono" style="margin-top:4px">Model ' + esc(a.modelNumber) + ' · SAID ' + esc(a.said) + '</div>' +
        '</div>'
      );
    }).join('');
  }

  function loadAll(refreshCloud) {
    var url = refreshCloud ? '/api/refresh' : '/api/status';
    var opts = refreshCloud ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' } : {};
    return fetchJson(url, opts).then(renderStatus).catch(function (e) {
      toast('error', 'Status error', e.message);
    });
  }

  $('email').addEventListener('focus', function () { step(2); });
  $('password').addEventListener('focus', function () { step(2); });

  $('pair-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var btn = $('pair-btn');
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> Pairing with Whirlpool…';
    step(3);
    fetchJson('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brand: $('brand').value,
        region: $('region').value,
        email: $('email').value.trim(),
        password: $('password').value
      })
    }).then(function (res) {
      $('password').value = '';
      renderStatus(res);
      toast('success', 'Paired!', 'Discovered ' + (res.appliances ? res.appliances.length : 0) + ' laundry appliance(s).');
    }).catch(function (e) {
      step(2);
      toast('error', 'Pairing failed', e.message);
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = 'Pair Washer & Dryer';
    });
  });

  $('refresh-btn').addEventListener('click', function () {
    var btn = $('refresh-btn');
    btn.disabled = true;
    loadAll(true).finally(function () { btn.disabled = false; });
  });

  $('rescan-btn').addEventListener('click', function () {
    var btn = $('rescan-btn');
    btn.disabled = true;
    fetchJson('/api/rescan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (res) {
        renderStatus(res);
        toast('success', 'Rescan complete', 'Found ' + (res.appliances ? res.appliances.length : 0) + ' appliance(s).');
      })
      .catch(function (e) { toast('error', 'Rescan error', e.message); })
      .finally(function () { btn.disabled = false; });
  });

  $('unpair-btn').addEventListener('click', function () {
    if (!confirm('Delete your stored Whirlpool pairing from this computer?')) return;
    fetchJson('/api/unpair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (res) {
        renderStatus(res);
        step(1);
        toast('success', 'Pairing removed', 'Local Whirlpool session deleted.');
      })
      .catch(function (e) { toast('error', 'Error', e.message); });
  });

  loadAll(false);
})();
