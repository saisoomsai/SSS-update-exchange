const fxAmountEl = document.getElementById('fxAmount');
const fxFromEl = document.getElementById('fxFrom');
const fxToEl = document.getElementById('fxTo');
const fxResultEl = document.getElementById('fxResult');
const fxDateEl = document.getElementById('fxDate');
const fxTableBody = document.getElementById('fxTableBody');

const cryptoListEl = document.getElementById('cryptoList');
const stockListEl = document.getElementById('stockList');
const wsStatusEl = document.getElementById('wsStatus');
const mySessionBox = document.getElementById('mySessionBox');

let fxRates = { USD: 1 };
const prevPrices = new Map();

async function loadFx(base = 'USD') {
  try {
    const res = await fetch(`/api/fx?base=${encodeURIComponent(base)}`);
    const data = await res.json();
    fxRates = data.rates || { USD: 1 };
    fxDateEl.textContent = `Base: ${data.base} · ${data.date}`;

    const codes = Object.keys(fxRates).sort();
    if (!fxFromEl.options.length) {
      codes.forEach((c) => {
        fxFromEl.add(new Option(c, c));
        fxToEl.add(new Option(c, c));
      });
      fxFromEl.value = 'USD';
      fxToEl.value = 'JPY';
    }
    renderFx();
  } catch (err) {
    fxDateEl.textContent = 'FX feed error';
  }
}

function renderFx() {
  const amount = parseFloat(fxAmountEl.value) || 0;
  const from = fxFromEl.value || 'USD';
  const to = fxToEl.value || 'JPY';

  const rateFrom = fxRates[from] || 1;
  const rateTo = fxRates[to] || 1;
  const converted = (amount / rateFrom) * rateTo;

  fxResultEl.textContent = `${converted.toLocaleString(undefined, {
    maximumFractionDigits: 4
  })} ${to}`;

  const rows = Object.entries(fxRates)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, rate]) => {
      const val = (amount / rateFrom) * rate;
      return `<tr>
        <td><strong>${code}</strong></td>
        <td>${rate.toFixed(4)}</td>
        <td>${val.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
      </tr>`;
    })
    .join('');

  fxTableBody.innerHTML = rows;
}

fxFromEl.addEventListener('change', async () => {
  await loadFx(fxFromEl.value);
  trackEvent('fx_base_change', { base: fxFromEl.value });
});
fxToEl.addEventListener('change', () => {
  renderFx();
  trackEvent('fx_pair_change', { from: fxFromEl.value, to: fxToEl.value });
});
fxAmountEl.addEventListener('input', renderFx);

const defaultCrypto = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'ADAUSDT'];
const defaultStocks = ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'GOOGL', 'AMZN'];
const simStockPrices = {
  AAPL: 248.5,
  MSFT: 462.1,
  NVDA: 142.8,
  TSLA: 388.4,
  GOOGL: 196.2,
  AMZN: 224.6
};

function renderTickCard(container, symbol, price) {
  let card = document.getElementById(`tick-${symbol}`);
  if (!card) {
    card = document.createElement('div');
    card.id = `tick-${symbol}`;
    card.className = 'ticker-item';
    container.appendChild(card);
  }
  const prev = prevPrices.get(symbol);
  let dirClass = '';
  if (typeof prev === 'number') {
    if (price > prev) dirClass = 'up';
    else if (price < prev) dirClass = 'down';
  }
  prevPrices.set(symbol, price);

  card.innerHTML = `
    <div class="ticker-sym">${symbol}</div>
    <div class="ticker-price ${dirClass}">$${Number(price).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: price < 1 ? 5 : 2
    })}</div>
  `;
}

defaultCrypto.forEach((s) => renderTickCard(cryptoListEl, s, 0));
defaultStocks.forEach((s) => renderTickCard(stockListEl, s, simStockPrices[s]));

let liveFinnhubReceived = false;
setInterval(() => {
  if (liveFinnhubReceived) return;
  defaultStocks.forEach((sym) => {
    const delta = (Math.random() - 0.495) * 0.6;
    simStockPrices[sym] = Math.max(1, simStockPrices[sym] + delta);
    renderTickCard(stockListEl, sym, simStockPrices[sym]);
  });
}, 1800);

const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(`${wsProto}//${location.host}/ws`);

ws.onopen = () => {
  wsStatusEl.textContent = 'Live Stream Active';
  wsStatusEl.style.borderColor = '#22c55e';
};
ws.onclose = () => {
  wsStatusEl.textContent = 'Stream Reconnecting...';
  wsStatusEl.style.borderColor = '#ef4444';
};
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === 'snapshot') {
    Object.values(msg.payload.crypto || {}).forEach((t) =>
      renderTickCard(cryptoListEl, t.symbol, t.price)
    );
    Object.values(msg.payload.stocks || {}).forEach((t) => {
      liveFinnhubReceived = true;
      renderTickCard(stockListEl, t.symbol, t.price);
    });
  } else if (msg.type === 'crypto_tick') {
    renderTickCard(cryptoListEl, msg.payload.symbol, msg.payload.price);
  } else if (msg.type === 'stock_tick') {
    liveFinnhubReceived = true;
    renderTickCard(stockListEl, msg.payload.symbol, msg.payload.price);
  } else if (msg.type === 'visitor_event') {
    prependVisitorRow(msg.payload);
  }
};

const visitorId =
  localStorage.getItem('apex_vid') ||
  ('v_' + Math.random().toString(36).slice(2, 12));
localStorage.setItem('apex_vid', visitorId);

const clientMeta = {
  screen: `${window.screen.width}x${window.screen.height}`,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  platform: navigator.platform || 'Unknown'
};

mySessionBox.innerHTML = `
  <strong>Your Session ID:</strong> <code>${visitorId}</code> ·
  <strong>Timezone:</strong> ${clientMeta.timezone} ·
  <strong>Screen:</strong> ${clientMeta.screen}
`;

async function trackEvent(event, detail = {}) {
  try {
    await fetch('/api/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        visitorId,
        event,
        path: location.pathname + location.hash,
        referer: document.referrer || 'Direct',
        clientMeta: { ...clientMeta, ...detail }
      })
    });
  } catch {}
}

const visitorTableBody = document.getElementById('visitorTableBody');
const adminTokenInput = document.getElementById('adminTokenInput');
const loadVisitorsBtn = document.getElementById('loadVisitorsBtn');
let traceUnlocked = false;

function prependVisitorRow(v) {
  if (!traceUnlocked) return;
  if (visitorTableBody.querySelector('td[colspan]')) {
    visitorTableBody.innerHTML = '';
  }
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td>${new Date(v.timestamp).toLocaleTimeString()}</td>
    <td><code>${v.visitorId}</code></td>
    <td><strong>${v.event}</strong> <span class="muted">${v.path}</span></td>
    <td><code>${v.ip}</code></td>
    <td>${v.geo?.city || ''}, ${v.geo?.country || ''} <span class="muted">(${v.geo?.isp || ''})</span></td>
    <td>${v.clientMeta?.timezone || ''} · ${v.referer || 'Direct'}</td>
  `;
  visitorTableBody.prepend(tr);
}

loadVisitorsBtn.addEventListener('click', async () => {
  const token = adminTokenInput.value.trim();
  const res = await fetch('/api/admin/visitors', {
    headers: { 'x-admin-token': token }
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'Could not load visitor logs');
    return;
  }
  traceUnlocked = true;
  visitorTableBody.innerHTML = '';
  (data.visitors || []).forEach((v) => prependVisitorRow(v));
});

loadFx('USD');
trackEvent('session_start');
