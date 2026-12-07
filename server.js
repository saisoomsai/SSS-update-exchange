require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });

const PORT = process.env.PORT || 3000;
const FINNHUB_KEY = process.env.FINNHUB_API_KEY || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'change-this-secret-token';

const DATA_DIR = path.join(__dirname, 'data');
const VISITORS_FILE = path.join(DATA_DIR, 'visitors.jsonl');
fs.mkdirSync(DATA_DIR, { recursive: true });

app.use(cors());
app.use(express.json());

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  let ip = Array.isArray(xff) ? xff[0] : (xff || '').split(',')[0].trim();
  if (!ip) ip = req.headers['x-real-ip'] || req.socket?.remoteAddress || '';
  if (ip.startsWith('::ffff:')) ip = ip.replace('::ffff:', '');
  return ip;
}

function isPrivateOrLocalIp(ip) {
  return (
    !ip ||
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

const geoCache = new Map();
async function lookupGeo(ip) {
  if (isPrivateOrLocalIp(ip)) {
    return { country: 'Local Network', region: 'LAN', city: 'Localhost', isp: 'Local' };
  }
  if (geoCache.has(ip)) return geoCache.get(ip);

  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`);
    const data = await res.json();
    const geo = data.success
      ? {
          country: data.country || 'Unknown',
          region: data.region || 'Unknown',
          city: data.city || 'Unknown',
          isp: data.connection?.isp || data.connection?.org || 'Unknown'
        }
      : { country: 'Unknown', region: 'Unknown', city: 'Unknown', isp: 'Unknown' };
    geoCache.set(ip, geo);
    return geo;
  } catch {
    return { country: 'Unknown', region: 'Unknown', city: 'Unknown', isp: 'Unknown' };
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return Object.fromEntries(
    header
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const idx = part.indexOf('=');
        return [part.slice(0, idx), decodeURIComponent(part.slice(idx + 1))];
      })
  );
}

async function recordVisitorEvent(req, extra = {}) {
  const cookies = parseCookies(req);
  let visitorId = extra.visitorId || cookies.vid;
  if (!visitorId) {
    visitorId = 'v_' + crypto.randomBytes(8).toString('hex');
  }

  const ip = getClientIp(req);
  const geo = await lookupGeo(ip);

  const record = {
    timestamp: new Date().toISOString(),
    visitorId,
    event: extra.event || 'page_view',
    path: extra.path || req.originalUrl,
    referer: extra.referer || req.headers.referer || 'Direct',
    ip,
    geo,
    userAgent: req.headers['user-agent'] || 'Unknown',
    acceptLanguage: req.headers['accept-language'] || 'Unknown',
    clientMeta: extra.clientMeta || {}
  };

  fs.appendFile(VISITORS_FILE, JSON.stringify(record) + '\n', (err) => {
    if (err) console.error('Failed to log visitor:', err);
  });

  broadcastToClients({ type: 'visitor_event', payload: record });
  return { visitorId, record };
}

app.use(async (req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path.endsWith('.html'))) {
    const { visitorId } = await recordVisitorEvent(req, {
      event: 'document_request',
      path: req.path
    });
    res.cookie('vid', visitorId, {
      maxAge: 1000 * 60 * 60 * 24 * 365,
      httpOnly: false,
      sameSite: 'lax'
    });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/track', async (req, res) => {
  const { visitorId } = await recordVisitorEvent(req, {
    event: req.body.event || 'client_ping',
    path: req.body.path || '/',
    referer: req.body.referer,
    visitorId: req.body.visitorId,
    clientMeta: req.body.clientMeta || {}
  });
  res.json({ ok: true, visitorId });
});

app.get('/api/admin/visitors', (req, res) => {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (token !== ADMIN_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized: invalid admin token' });
  }
  if (!fs.existsSync(VISITORS_FILE)) {
    return res.json({ visitors: [] });
  }
  const lines = fs.readFileSync(VISITORS_FILE, 'utf8').trim().split('\n').filter(Boolean);
  const recent = lines
    .slice(-150)
    .reverse()
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  res.json({ totalEvents: lines.length, visitors: recent });
});

const fxCache = new Map();
app.get('/api/fx', async (req, res) => {
  const base = (req.query.base || 'USD').toUpperCase();
  const cached = fxCache.get(base);
  if (cached && Date.now() - cached.ts < 60_000) {
    return res.json(cached.data);
  }

  try {
    const response = await fetch(`https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(base)}`);
    if (!response.ok) {
      return res.status(response.status).json({ error: 'Unsupported base currency or upstream error' });
    }
    const json = await response.json();
    const payload = {
      base: json.base,
      date: json.date,
      rates: { [json.base]: 1, ...json.rates }
    };
    fxCache.set(base, { ts: Date.now(), data: payload });
    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: 'Failed to fetch FX rates', detail: err.message });
  }
});

const latestTicks = {
  crypto: {},
  stocks: {}
};

function broadcastToClients(message) {
  const raw = JSON.stringify(message);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  });
}

function connectBinanceStream() {
  const pairs = ['btcusdt', 'ethusdt', 'solusdt', 'bnbusdt', 'xrpusdt', 'adausdt'];
  const streams = pairs.map((p) => `${p}@trade`).join('/');
  const binanceWs = new WebSocket(`wss://stream.binance.com:9443/stream?streams=${streams}`);

  binanceWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      const d = msg.data;
      if (!d || !d.s || !d.p) return;
      const symbol = d.s;
      const tick = {
        symbol,
        price: parseFloat(d.p),
        qty: parseFloat(d.q),
        time: d.T
      };
      latestTicks.crypto[symbol] = tick;
      broadcastToClients({ type: 'crypto_tick', payload: tick });
    } catch {}
  });

  binanceWs.on('close', () => setTimeout(connectBinanceStream, 3000));
  binanceWs.on('error', () => binanceWs.close());
}

function connectFinnhubStream() {
  if (!FINNHUB_KEY) return;
  const stockSymbols = ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'GOOGL', 'AMZN'];
  const fhWs = new WebSocket(`wss://ws.finnhub.io?token=${encodeURIComponent(FINNHUB_KEY)}`);

  fhWs.on('open', () => {
    stockSymbols.forEach((sym) => {
      fhWs.send(JSON.stringify({ type: 'subscribe', symbol: sym }));
    });
  });

  fhWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'trade' && Array.isArray(msg.data)) {
        for (const t of msg.data) {
          const tick = {
            symbol: t.s,
            price: t.p,
            volume: t.v,
            time: t.t
          };
          latestTicks.stocks[t.s] = tick;
          broadcastToClients({ type: 'stock_tick', payload: tick });
        }
      }
    } catch {}
  });

  fhWs.on('close', () => setTimeout(connectFinnhubStream, 4000));
  fhWs.on('error', () => fhWs.close());
}

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'snapshot', payload: latestTicks }));
});

connectBinanceStream();
connectFinnhubStream();

server.listen(PORT, () => {
  console.log(`Pro Market Terminal running at http://localhost:${PORT}`);
});
