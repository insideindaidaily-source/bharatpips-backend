require("dotenv").config();
const express = require("express");
const cors = require("cors");
const http = require("http");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const { Pool } = require("pg");
const { WebSocketServer } = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static("public"));

const PORT = Number(process.env.PORT || 5000);
const JWT_SECRET = process.env.JWT_SECRET || "bharatpips_dev_secret";
const OTP_EXPIRY_MINUTES = Number(process.env.OTP_EXPIRY_MINUTES || 10);
const OTP_RESEND_SECONDS = Number(process.env.OTP_RESEND_SECONDS || 45);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

function createMailer() {
  const host = String(process.env.SMTP_HOST || "").trim();
  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").trim();
  const port = Number(process.env.SMTP_PORT || 465);

  if (!host || !user || !pass) {
    return null;
  }
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    family: 4,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user,
      pass,
    },
  });
}

const mailer = createMailer();

async function sendOtpEmail(toEmail, otpCode, purpose) {
  if (!mailer) {
    throw new Error("Email SMTP is not configured in .env. Add SMTP_HOST, SMTP_USER, SMTP_PASS to send OTP to email.");
  }
  const subject =
    purpose === "reset_password"
      ? "BharatPips Password Reset OTP"
      : "BharatPips Email Verification OTP";
  const text = `Your BharatPips OTP is ${otpCode}. Valid for ${OTP_EXPIRY_MINUTES} minutes.`;

  await mailer.sendMail({
    from: process.env.SMTP_FROM || `"BharatPips" <${process.env.SMTP_USER}>`,
    to: toEmail,
    subject,
    text,
  });
}

function hashOtp(otp) {
  return crypto.createHash("sha256").update(`${otp}:${JWT_SECRET}`).digest("hex");
}

function generateSixDigitOtp() {
  return String(crypto.randomInt(100000, 999999));
}

function authRequired(req, res, next) {
  try {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) {
      return res.status(401).json({ error: "Authentication required" });
    }
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (_err) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function adminRequired(req, res, next) {
  if (!req.user || String(req.user.role || "").toLowerCase() !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

async function logAdminAction(adminId, action, targetType, targetId, details) {
  try {
    await pool.query(
      `INSERT INTO admin_audit_logs (admin_id, action, action_type, target_type, target_table, target_id, details)
       VALUES ($1, $2, $2, $3, $3, $4, $5::jsonb)`,
      [
        adminId || null,
        String(action || "ADMIN_ACTION"),
        String(targetType || "system"),
        targetId !== undefined && targetId !== null ? String(targetId) : null,
        JSON.stringify(details || {}),
      ]
    );
  } catch (_err) {}
}

// Plug-and-play symbol registry (BTCUSD, XAUUSD, XAGUSD)
const MARKET_SYMBOLS = {
  BTCUSD: { symbol: "BTCUSD", label: "BTC / USD", bid: 60150.00, ask: 60151.00, pipSize: 1, is24x7: true, enabled: true, marketOpen: true },
  XAUUSD: { symbol: "XAUUSD", label: "Gold (XAU/USD)", bid: 3674.71, ask: 3675.36, pipSize: 0.01, is24x7: false, enabled: true, marketOpen: true },
  XAGUSD: { symbol: "XAGUSD", label: "Silver (XAG/USD)", bid: 41.656, ask: 41.696, pipSize: 0.001, is24x7: false, enabled: true, marketOpen: true },
};

const STABLE_ANCHORS = {
  BTCUSD: { min: 10000, max: 500000, maxStepPct: 0.25, defaultPx: 60150.00 },
  XAUUSD: { min: 500, max: 20000, maxStepPct: 0.50, defaultPx: 3675.065 },
  XAGUSD: { min: 5, max: 500, maxStepPct: 0.50, defaultPx: 41.656 },
};

let lastGoldFetchAt = 0;
let cachedGoldSpot = null;
let lastSilverFetchAt = 0;
let cachedSilverSpot = null;

function sanitizePrice(sym, rawVal, fallbackVal) {
  const cfg = STABLE_ANCHORS[sym];
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < cfg.min || n > cfg.max) {
    return Number(fallbackVal);
  }
  const fb = Number(fallbackVal);
  if (Number.isFinite(fb) && fb > 0) {
    const maxDelta = Math.max(fb * cfg.maxStepPct, sym === "XAUUSD" ? 1500 : sym === "XAGUSD" ? 20 : 10000);
    if (Math.abs(n - fb) > maxDelta) {
      return n > fb ? fb + maxDelta : Math.max(cfg.min, fb - maxDelta);
    }
  }
  return n;
}

async function fetchGoldApiSpot() {
  const now = Date.now();
  if (cachedGoldSpot && now - lastGoldFetchAt < 25000) {
    return cachedGoldSpot;
  }
  try {
    const r = await fetch("https://www.goldapi.io/api/price/XAU/USD", {
      headers: {
        "x-access-token": process.env.GOLDAPI_KEY || "goldapi-2d37644c9aad524232d36508d7f8437c-io",
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(3500),
    });
    if (r.ok) {
      const d = await r.json();
      const px = Number(d?.price ?? d?.bid ?? d?.ask);
      if (Number.isFinite(px) && px > 500 && px < 20000) {
        const bid = Number(d?.bid) > 0 ? Number(d.bid) : px;
        const ask = Number(d?.ask) > bid ? Number(d.ask) : +(bid + 0.5).toFixed(3);
        cachedGoldSpot = { bid: +bid.toFixed(3), ask: +ask.toFixed(3) };
        lastGoldFetchAt = now;
        return cachedGoldSpot;
      }
    }
  } catch (_err) {}
  return cachedGoldSpot;
}

async function fetchInfowaySilverSpot() {
  const now = Date.now();
  if (cachedSilverSpot && now - lastSilverFetchAt < 25000) {
    return cachedSilverSpot;
  }
  const key = process.env.INFOWAY_XAG_KEY || "6008b3568b99460fbb1c84cfa319ac3e-infoway";
  const endpoints = [
    `https://data.infoway.io/common/batch_trade?codes=XAGUSD&apikey=${encodeURIComponent(key)}`,
    `https://data.infoway.io/forex/batch_trade?codes=XAGUSD&apikey=${encodeURIComponent(key)}`,
    `https://api.infoway.io/v1/quotes?symbol=XAGUSD&token=${encodeURIComponent(key)}`,
  ];

  for (const url of endpoints) {
    try {
      const r = await fetch(url, {
        headers: { Authorization: `Bearer ${key}`, "x-api-key": key },
        signal: AbortSignal.timeout(3000),
      });
      if (!r.ok) continue;
      const d = await r.json();
      const rawCandidate =
        d?.data?.[0]?.p ??
        d?.data?.[0]?.price ??
        d?.data?.XAGUSD?.price ??
        d?.price ??
        d?.bid ??
        null;
      const px = Number(rawCandidate);
      if (Number.isFinite(px) && px > 5 && px < 500) {
        cachedSilverSpot = { bid: +px.toFixed(3), ask: +(px + 0.04).toFixed(3) };
        lastSilverFetchAt = now;
        return cachedSilverSpot;
      }
    } catch (_err) {}
  }

  return cachedSilverSpot;
}

async function fetchRealMarketSpots() {
  const result = {};

  // 1. BTCUSD real spot via /api/v3/ticker/price (with bookTicker & CoinGecko fallback)
  try {
    const rPrice = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT", {
      signal: AbortSignal.timeout(2200),
    });
    if (rPrice.ok) {
      const dp = await rPrice.json();
      const px = Number(dp?.price);
      if (Number.isFinite(px) && px > 0) {
        result.BTCUSD = { bid: +px.toFixed(2), ask: +(px + 0.01).toFixed(2) };
      }
    }
  } catch (_err) {}

  if (!result.BTCUSD) {
    try {
      const rBtc = await fetch("https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT", {
        signal: AbortSignal.timeout(2200),
      });
      if (rBtc.ok) {
        const d = await rBtc.json();
        const bid = Number(d.bidPrice);
        const ask = Number(d.askPrice);
        if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid) {
          result.BTCUSD = { bid: +bid.toFixed(2), ask: +ask.toFixed(2) };
        }
      }
    } catch (_err) {}
  }

  if (!result.BTCUSD) {
    try {
      const rCg = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd", {
        signal: AbortSignal.timeout(2200),
      });
      if (rCg.ok) {
        const dc = await rCg.json();
        const px = Number(dc?.bitcoin?.usd);
        if (Number.isFinite(px) && px > 0) {
          result.BTCUSD = { bid: +px.toFixed(2), ask: +(px + 1).toFixed(2) };
        }
      }
    } catch (_err) {}
  }

  // 2. XAUUSD (Gold) real spot via GoldAPI
  const goldSpot = await fetchGoldApiSpot();
  if (goldSpot) {
    result.XAUUSD = goldSpot;
  }

  // 3. XAGUSD (Silver) real spot via Infoway
  const silverSpot = await fetchInfowaySilverSpot();
  if (silverSpot) {
    result.XAGUSD = silverSpot;
  }

  return result;
}

async function fetchRealKlinesFromExchange(symbol, interval = "1m", limit = 300) {
  const tfMap = { "1m": "1m", "5m": "5m", "15m": "15m", "1h": "1h", "1d": "1d" };
  const tf = tfMap[interval] || "1m";
  const stepSec = tf === "5m" ? 300 : tf === "15m" ? 900 : tf === "1h" ? 3600 : tf === "1d" ? 86400 : 60;

  if (symbol === "BTCUSD") {
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=${tf}&limit=${Math.min(1000, limit)}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(3500) });
      if (r.ok) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows.length > 0) {
          return rows.map((k) => ({
            candle_time: Math.floor(Number(k[0]) / 1000),
            open_price: Number(k[1]),
            high_price: Number(k[2]),
            low_price: Number(k[3]),
            close_price: Number(k[4]),
            volume: Number(k[5]),
          }));
        }
      }
    } catch (_err) {}
  }

  const anchorPx = Number(MARKET_SYMBOLS[symbol]?.bid || STABLE_ANCHORS[symbol]?.defaultPx || 100);
  const dec = symbol === "BTCUSD" ? 2 : 3;
  const vol = symbol === "BTCUSD" ? 25 : symbol === "XAUUSD" ? 0.65 : 0.03;
  const nowB = Math.floor(Date.now() / 1000 / stepSec) * stepSec;
  const out = [];
  let cur = anchorPx;
  for (let i = limit; i >= 1; i--) {
    const t = nowB - i * stepSec;
    const o = +cur.toFixed(dec);
    const c = +Math.max(0.01, o + (Math.random() - 0.5) * 2 * vol).toFixed(dec);
    const h = +Math.max(o, c + Math.random() * vol * 0.55).toFixed(dec);
    const l = +Math.max(0.01, Math.min(o, c) - Math.random() * vol * 0.55).toFixed(dec);
    cur = c;
    out.push({ candle_time: t, open_price: o, high_price: h, low_price: l, close_price: c, volume: 40 });
  }
  out.push({
    candle_time: nowB,
    open_price: +anchorPx.toFixed(dec),
    high_price: +anchorPx.toFixed(dec),
    low_price: +anchorPx.toFixed(dec),
    close_price: +anchorPx.toFixed(dec),
    volume: 10,
  });
  return out;
}

async function seedSeriesForSymbol(sym, anchorPrice, forceReset = false) {
  const cfg = STABLE_ANCHORS[sym];
  const safePx = sanitizePrice(sym, anchorPrice, MARKET_SYMBOLS[sym]?.bid || cfg.defaultPx);
  const nowSec = Math.floor(Date.now() / 1000);
  const bucketSize = 60;
  const currentBucket = Math.floor(nowSec / bucketSize) * bucketSize;
  const dec = sym === "BTCUSD" ? 2 : 3;
  const vol = sym === "BTCUSD" ? 18 : sym === "XAUUSD" ? 0.45 : 0.025;

  if (forceReset) {
    await pool.query("DELETE FROM market_candles WHERE symbol = $1 AND timeframe = '1m'", [sym]);
  }

  const rows = [];
  let cur = safePx;
  for (let i = 200; i >= 1; i--) {
    const t = currentBucket - i * bucketSize;
    const o = +cur.toFixed(dec);
    const c = +Math.max(0.01, o + (Math.random() - 0.5) * 2 * vol).toFixed(dec);
    const h = +Math.max(o, c + Math.random() * vol * 0.55).toFixed(dec);
    const l = +Math.max(0.01, Math.min(o, c) - Math.random() * vol * 0.55).toFixed(dec);
    cur = c;
    rows.push({ t, o, h, l, c, v: +(10 + Math.random() * 80).toFixed(2) });
  }
  const finalPx = +safePx.toFixed(dec);
  rows.push({ t: currentBucket, o: finalPx, h: finalPx, l: finalPx, c: finalPx, v: 1 });

  const values = [];
  const placeholders = rows.map((r, idx) => {
    const base = idx * 8;
    values.push(sym, "1m", r.t, r.o, r.h, r.l, r.c, r.v);
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`;
  });

  await pool.query(
    `INSERT INTO market_candles (symbol, timeframe, candle_time, open_price, high_price, low_price, close_price, volume)
     VALUES ${placeholders.join(", ")}
     ON CONFLICT (symbol, timeframe, candle_time)
     DO UPDATE SET
       close_price = EXCLUDED.close_price,
       high_price = GREATEST(market_candles.high_price, EXCLUDED.high_price),
       low_price = LEAST(market_candles.low_price, EXCLUDED.low_price)`,
    values
  );
}

async function seedHistoricalCandles() {
  const spots = await fetchRealMarketSpots();
  for (const sym of Object.keys(MARKET_SYMBOLS)) {
    const cfg = STABLE_ANCHORS[sym];
    const basePx = spots[sym]?.bid || MARKET_SYMBOLS[sym].bid || cfg.defaultPx;
    const cleanBid = sanitizePrice(sym, basePx, cfg.defaultPx);
    const spread = sym === "BTCUSD" ? 1 : sym === "XAUUSD" ? 0.5 : 0.04;
    const dec = sym === "BTCUSD" ? 2 : 3;

    MARKET_SYMBOLS[sym].bid = +cleanBid.toFixed(dec);
    MARKET_SYMBOLS[sym].ask = +(cleanBid + spread).toFixed(dec);

    const latest = await pool.query(
      "SELECT close_price FROM market_candles WHERE symbol = $1 AND timeframe = '1m' ORDER BY candle_time DESC LIMIT 1",
      [sym]
    );
    const lastClose = latest.rows.length ? Number(latest.rows[0].close_price) : 0;
    const needsReset =
      latest.rows.length < 40 ||
      !Number.isFinite(lastClose) ||
      lastClose <= 0 ||
      Math.abs(cleanBid - lastClose) / lastClose > 0.08;

    await seedSeriesForSymbol(sym, cleanBid, needsReset);
  }
}

async function recordLiveCandleTick(sym, price) {
  const bucket = Math.floor(Date.now() / 1000 / 60) * 60;
  const dec = sym === "BTCUSD" ? 2 : 3;
  const px = +sanitizePrice(sym, price, MARKET_SYMBOLS[sym]?.bid || STABLE_ANCHORS[sym].defaultPx).toFixed(dec);

  await pool.query(
    `INSERT INTO market_candles (symbol, timeframe, candle_time, open_price, high_price, low_price, close_price, volume)
     VALUES ($1, '1m', $2, $3, $3, $3, $3, 1)
     ON CONFLICT (symbol, timeframe, candle_time)
     DO UPDATE SET
       high_price = GREATEST(market_candles.high_price, EXCLUDED.high_price),
       low_price = LEAST(market_candles.low_price, EXCLUDED.low_price),
       close_price = EXCLUDED.close_price,
       volume = market_candles.volume + 1`,
    [sym, bucket, px]
  );
}

function startLiveTicks() {
  setInterval(async () => {
    const spots = await fetchRealMarketSpots();

    for (const m of Object.values(MARKET_SYMBOLS)) {
      if (!m.enabled) continue;
      const sym = m.symbol;
      const cfg = STABLE_ANCHORS[sym];
      const dec = sym === "BTCUSD" ? 2 : 3;
      const spread = sym === "BTCUSD" ? 1 : sym === "XAUUSD" ? 0.5 : 0.04;

      let nextBid;
      if (spots[sym]?.bid) {
        nextBid = sanitizePrice(sym, spots[sym].bid, spots[sym].bid);
      } else {
        const vol = sym === "BTCUSD" ? 12 : sym === "XAUUSD" ? 0.35 : 0.02;
        const delta = (Math.random() - 0.5) * 2 * vol;
        nextBid = sanitizePrice(sym, Number(m.bid) + delta, m.bid || cfg.defaultPx);
      }

      m.bid = +nextBid.toFixed(dec);
      m.ask = +(nextBid + spread).toFixed(dec);

      recordLiveCandleTick(sym, m.bid).catch(() => {});
    }

    const payload = JSON.stringify({
      type: "ticks",
      timestamp: new Date().toISOString(),
      prices: MARKET_SYMBOLS,
    });

    wss.clients.forEach((client) => {
      if (client.readyState === 1) client.send(payload);
    });
  }, 1500);

  setInterval(async () => {
    try {
      const spots = await fetchRealMarketSpots();
      for (const sym of Object.keys(MARKET_SYMBOLS)) {
        const cfg = STABLE_ANCHORS[sym];
        const dec = sym === "BTCUSD" ? 2 : 3;
        const spread = sym === "BTCUSD" ? 1 : sym === "XAUUSD" ? 0.5 : 0.04;
        const candidate = spots[sym]?.bid || MARKET_SYMBOLS[sym].bid || cfg.defaultPx;
        const cleanBid = sanitizePrice(sym, candidate, candidate);
        MARKET_SYMBOLS[sym].bid = +cleanBid.toFixed(dec);
        MARKET_SYMBOLS[sym].ask = +(cleanBid + spread).toFixed(dec);

        const latest = await pool.query(
          "SELECT close_price FROM market_candles WHERE symbol = $1 AND timeframe = '1m' ORDER BY candle_time DESC LIMIT 1",
          [sym]
        );
        const lastClose = latest.rows.length ? Number(latest.rows[0].close_price) : 0;
        if (latest.rows.length < 40 || !lastClose || Math.abs(cleanBid - lastClose) / lastClose > 0.08) {
          await seedSeriesForSymbol(sym, cleanBid, true);
        }
      }
    } catch (_err) {}
  }, 5 * 60 * 1000);
}

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, brand: "BharatPips", db: "connected" });
  } catch (err) {
    res.status(500).json({ ok: false, brand: "BharatPips", db: "disconnected", error: err.message });
  }
});

app.get("/api/market/prices", (_req, res) => {
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    prices: MARKET_SYMBOLS,
  });
});

app.get("/api/market/candles", async (req, res) => {
  try {
    const symbol = String(req.query.symbol || "BTCUSD").toUpperCase();
    const timeframe = String(req.query.timeframe || "1m");
    const limit = Math.min(1000, Math.max(20, Number(req.query.limit || 300)));

    if (symbol === "BTCUSD") {
      const candles = await fetchRealKlinesFromExchange(symbol, timeframe, limit);
      const liveBid = Number(MARKET_SYMBOLS[symbol]?.bid);
      if (candles.length > 0 && Number.isFinite(liveBid) && liveBid > 0) {
        const last = candles[candles.length - 1];
        last.close_price = liveBid;
        last.high_price = Math.max(Number(last.high_price), liveBid);
        last.low_price = Math.min(Number(last.low_price), liveBid);
      }
      return res.json({ ok: true, symbol, timeframe, candles });
    }

    // For XAUUSD & XAGUSD: load persisted 1m candles from Supabase and aggregate for requested timeframe
    const stepSec = timeframe === "5m" ? 300 : timeframe === "15m" ? 900 : timeframe === "1h" ? 3600 : timeframe === "1d" ? 86400 : 60;
    const dbRes = await pool.query(
      `SELECT candle_time, open_price, high_price, low_price, close_price, volume
       FROM market_candles
       WHERE symbol = $1 AND timeframe = '1m'
       ORDER BY candle_time DESC
       LIMIT $2`,
      [symbol, Math.min(2000, limit * (stepSec / 60) + 50)]
    );

    let rows = dbRes.rows.reverse().map((r) => ({
      candle_time: Number(r.candle_time),
      open_price: Number(r.open_price),
      high_price: Number(r.high_price),
      low_price: Number(r.low_price),
      close_price: Number(r.close_price),
      volume: Number(r.volume || 0),
    }));

    if (rows.length === 0) {
      const anchor = Number(MARKET_SYMBOLS[symbol]?.bid || STABLE_ANCHORS[symbol]?.defaultPx || 100);
      await seedSeriesForSymbol(symbol, anchor, true);
      const retry = await pool.query(
        `SELECT candle_time, open_price, high_price, low_price, close_price, volume
         FROM market_candles
         WHERE symbol = $1 AND timeframe = '1m'
         ORDER BY candle_time ASC
         LIMIT $2`,
        [symbol, limit]
      );
      rows = retry.rows.map((r) => ({
        candle_time: Number(r.candle_time),
        open_price: Number(r.open_price),
        high_price: Number(r.high_price),
        low_price: Number(r.low_price),
        close_price: Number(r.close_price),
        volume: Number(r.volume || 0),
      }));
    }

    let candles = rows;
    if (stepSec > 60 && rows.length > 0) {
      const grouped = new Map();
      for (const c of rows) {
        const bucket = Math.floor(c.candle_time / stepSec) * stepSec;
        const prev = grouped.get(bucket);
        if (!prev) {
          grouped.set(bucket, { ...c, candle_time: bucket });
        } else {
          prev.high_price = Math.max(prev.high_price, c.high_price);
          prev.low_price = Math.min(prev.low_price, c.low_price);
          prev.close_price = c.close_price;
          prev.volume += c.volume;
        }
      }
      candles = Array.from(grouped.values()).slice(-limit);
    } else {
      candles = rows.slice(-limit);
    }

    const liveBid = Number(MARKET_SYMBOLS[symbol]?.bid);
    if (candles.length > 0 && Number.isFinite(liveBid) && liveBid > 0) {
      const last = candles[candles.length - 1];
      last.close_price = liveBid;
      last.high_price = Math.max(Number(last.high_price), liveBid);
      last.low_price = Math.min(Number(last.low_price), liveBid);
    }

    res.json({ ok: true, symbol, timeframe, candles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// --- AUTH & EMAIL OTP ---
app.post("/api/auth/send-otp", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const purpose = req.body.purpose === "reset_password" ? "reset_password" : "verify_email";
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "Valid email is required" });
    }

    const recent = await pool.query(
      `SELECT id, created_at FROM email_otps
       WHERE email = $1 AND purpose = $2
       ORDER BY id DESC LIMIT 1`,
      [email, purpose]
    );
    if (recent.rows.length > 0) {
      const elapsedSec = (Date.now() - new Date(recent.rows[0].created_at).getTime()) / 1000;
      if (elapsedSec < OTP_RESEND_SECONDS) {
        return res.status(429).json({
          error: `Please wait ${Math.ceil(OTP_RESEND_SECONDS - elapsedSec)}s before requesting another OTP`,
        });
      }
    }

    const otp = generateSixDigitOtp();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    await pool.query(
      `INSERT INTO email_otps (email, purpose, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [email, purpose, otpHash, expiresAt]
    );

    const supaUrl = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const supaAnonKey = String(process.env.SUPABASE_ANON_KEY || "").trim();

    let sentViaEmail = false;
    let deliveryNote = "OTP generated";

    if (supaUrl && supaAnonKey) {
      const supaResp = await fetch(`${supaUrl}/auth/v1/otp`, {
        method: "POST",
        headers: {
          "apikey": supaAnonKey,
          "Authorization": `Bearer ${supaAnonKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email,
          create_user: true,
        }),
      });
      const supaData = await supaResp.json().catch(() => ({}));
      if (!supaResp.ok) {
        deliveryNote = supaData.msg || supaData.error_description || supaData.error || `Supabase OTP error (${supaResp.status})`;
      } else {
        sentViaEmail = true;
        deliveryNote = "OTP sent to email via Supabase";
      }
    } else {
      try {
        await sendOtpEmail(email, otp, purpose);
        sentViaEmail = true;
        deliveryNote = "OTP sent to email";
      } catch (mailErr) {
        deliveryNote = mailErr.message;
      }
    }

    return res.json({
      ok: true,
      email,
      purpose,
      expires_in_minutes: OTP_EXPIRY_MINUTES,
      sent_via_email: sentViaEmail,
      message: deliveryNote,
      
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/verify-otp", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const purpose = req.body.purpose === "reset_password" ? "reset_password" : "verify_email";
    const otp = String(req.body.otp || "").trim();

    if (!email || !otp) {
      return res.status(400).json({ error: "Email and OTP are required" });
    }

    const rowRes = await pool.query(
      `SELECT * FROM email_otps
       WHERE email = $1 AND purpose = $2 AND verified = FALSE
       ORDER BY id DESC LIMIT 1`,
      [email, purpose]
    );
    if (rowRes.rows.length === 0) {
      return res.status(400).json({ error: "No pending OTP found" });
    }

    const rec = rowRes.rows[0];
    if (new Date(rec.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: "OTP has expired" });
    }
    if (Number(rec.attempts || 0) >= 5) {
      return res.status(429).json({ error: "Too many invalid OTP attempts" });
    }

    if (hashOtp(otp) !== rec.otp_hash) {
      await pool.query("UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1", [rec.id]);
      return res.status(400).json({ error: "Invalid OTP" });
    }

    if (typeof rec !== "undefined" && rec && rec.id) { await pool.query("UPDATE email_otps SET verified = TRUE WHERE id = $1", [rec.id]); }
    let updatedUser = null;
    if (purpose === "verify_email") {
      const uUpd = await pool.query(
        `UPDATE users SET email_verified = TRUE WHERE email = $1
         RETURNING id, user_code, full_name, email, role, status, email_verified, kyc_verified, wallet_balance, account_balance`,
        [email]
      );
      updatedUser = uUpd.rows[0] || null;
      if (updatedUser) {
        await createNotification({
          userId: updatedUser.id,
          title: "Email Verified",
          message: "Your BharatPips email OTP has been verified in real time.",
          type: "auth_otp",
          meta: { email },
        });
      }
    }

    return res.json({ ok: true, email, purpose, verified: true, user: updatedUser });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/register", async (req, res) => {
  try {
    const fullName = String(req.body.full_name || req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const phone = req.body.phone ? String(req.body.phone).trim() : null;

    if (!fullName || !email || !email.includes("@") || password.length < 6) {
      return res.status(400).json({ error: "Full name, valid email, and password (min 6 chars) are required" });
    }

    const exists = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (exists.rows.length > 0) {
      return res.status(409).json({ error: "Email already registered" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userCode = "BP" + crypto.randomInt(100000, 999999);

    const ins = await pool.query(
      `INSERT INTO users (user_code, full_name, display_name, email, password_hash, phone, role, status)
       VALUES ($1, $2, $2, $3, $4, $5, 'user', 'active')
       RETURNING id, user_code, full_name, email, role, status, email_verified, wallet_balance, account_balance`,
      [userCode, fullName, email, passwordHash, phone]
    );

    const user = ins.rows[0];
    const otp = generateSixDigitOtp();
    await pool.query(
      `INSERT INTO email_otps (email, purpose, otp_hash, expires_at)
       VALUES ($1, 'verify_email', $2, $3)`,
      [email, hashOtp(otp), new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000)]
    );

    let sentViaEmail = false;
    try {
      await sendOtpEmail(email, otp, "verify_email");
      sentViaEmail = true;
    } catch (_err) {}

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.status(201).json({
      ok: true,
      token,
      user,
      sent_via_email: sentViaEmail,
      
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/register-verify", async (req, res) => {
  try {
    const fullName = String(req.body.full_name || req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const otp = String(req.body.otp || "").trim();
    const phone = req.body.phone ? String(req.body.phone).trim() : null;

    if (!fullName || !email || !email.includes("@") || password.length < 6 || !otp) {
      return res.status(400).json({ error: "Full name, valid email, password (min 6 chars), and OTP are required" });
    }

    const exists = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (exists.rows.length > 0) {
      return res.status(409).json({ error: "Email already registered. Please login with email and password." });
    }

    const supaUrl = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
    const supaAnonKey = String(process.env.SUPABASE_ANON_KEY || "").trim();

    if (supaUrl && supaAnonKey) {
      const vResp = await fetch(`${supaUrl}/auth/v1/verify`, {
        method: "POST",
        headers: {
          "apikey": supaAnonKey,
          "Authorization": `Bearer ${supaAnonKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email,
          token: otp,
          type: "email",
        }),
      });
      const vData = await vResp.json().catch(() => ({}));
      if (!vResp.ok) {
        return res.status(400).json({
          error: vData.msg || vData.error_description || vData.error || "Invalid or expired OTP",
        });
      }
      await pool.query(
        "UPDATE email_otps SET verified = TRUE WHERE email = $1 AND purpose = 'verify_email' AND verified = FALSE",
        [email]
      );
    } else {
      const otpRes = await pool.query(
        `SELECT * FROM email_otps
         WHERE email = $1 AND purpose = 'verify_email' AND verified = FALSE
         ORDER BY id DESC LIMIT 1`,
        [email]
      );
      if (otpRes.rows.length === 0) {
        return res.status(400).json({ error: "Please send and request OTP first" });
      }

      const rec = otpRes.rows[0];
      if (new Date(rec.expires_at).getTime() < Date.now()) {
        return res.status(400).json({ error: "OTP has expired" });
      }
      if (Number(rec.attempts || 0) >= 5) {
        return res.status(429).json({ error: "Too many invalid OTP attempts" });
      }
      if (hashOtp(otp) !== rec.otp_hash) {
        await pool.query("UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1", [rec.id]);
        return res.status(400).json({ error: "Invalid OTP" });
      }
    }

    if (typeof rec !== "undefined" && rec && rec.id) { await pool.query("UPDATE email_otps SET verified = TRUE WHERE id = $1", [rec.id]); }

    const passwordHash = await bcrypt.hash(password, 10);
    const userCode = "BP" + crypto.randomInt(100000, 999999);

    const ins = await pool.query(
      `INSERT INTO users (user_code, full_name, display_name, email, password_hash, phone, role, status, email_verified)
       VALUES ($1, $2, $2, $3, $4, $5, 'user', 'active', TRUE)
       RETURNING id, user_code, full_name, email, role, status, email_verified, wallet_balance, account_balance`,
      [userCode, fullName, email, passwordHash, phone]
    );

    const user = ins.rows[0];
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    await createNotification({
      userId: user.id,
      title: "New Account Created",
      message: `Welcome ${user.full_name}! Your ID ${user.user_code} is active.`,
      type: "auth_register",
      meta: { user_code: user.user_code, email: user.email },
    });

    return res.status(201).json({ ok: true, token, user });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});
app.post("/api/auth/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const uRes = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
    if (uRes.rows.length === 0) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const user = uRes.rows[0];
    if (String(user.status || "").toLowerCase() !== "active") {
      return res.status(403).json({ error: "Account is suspended or inactive" });
    }

    const okPass = await bcrypt.compare(password, user.password_hash);
    if (!okPass) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    await createNotification({
      userId: user.id,
      title: "New Login",
      message: `Signed in to BharatPips (${user.email}).`,
      type: "auth_login",
      meta: { email: user.email },
    });

    await createNotification({
      userId: user.id,
      title: "New Login",
      message: `Signed in to BharatPips (${user.email}).`,
      type: "auth_login",
      meta: { email: user.email },
    });

    return res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        user_code: user.user_code,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        status: user.status,
        email_verified: user.email_verified,
        kyc_verified: user.kyc_verified,
        wallet_balance: user.wallet_balance,
        account_balance: user.account_balance,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const newPassword = String(req.body.new_password || "");

    if (!email || !otp || newPassword.length < 6) {
      return res.status(400).json({ error: "Email, OTP, and new password (min 6 chars) are required" });
    }

    const supaUrl = String(process.env.SUPABASE_URL || "https://ettejafbjfibfbmxanyt.supabase.co").trim().replace(/\/+$/, "");
    const supaAnonKey = String(process.env.SUPABASE_ANON_KEY || "sb_publishable_WJFo-4lkrlQFHHARFLbpEw_kMGyyAy_").trim();

    if (supaUrl && supaAnonKey) {
      const vResp = await fetch(`${supaUrl}/auth/v1/verify`, {
        method: "POST",
        headers: {
          "apikey": supaAnonKey,
          "Authorization": `Bearer ${supaAnonKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email,
          token: otp,
          type: "email",
        }),
      });
      const vData = await vResp.json().catch(() => ({}));
      if (!vResp.ok) {
        return res.status(400).json({
          error: vData.msg || vData.error_description || vData.error || "Invalid or expired reset OTP",
        });
      }
      await pool.query(
        "UPDATE email_otps SET verified = TRUE WHERE email = $1 AND purpose = 'reset_password' AND verified = FALSE",
        [email]
      );
    } else {
      const rowRes = await pool.query(
        `SELECT * FROM email_otps
         WHERE email = $1 AND purpose = 'reset_password' AND verified = FALSE
         ORDER BY id DESC LIMIT 1`,
        [email]
      );
      if (rowRes.rows.length === 0 || new Date(rowRes.rows[0].expires_at).getTime() < Date.now() || hashOtp(otp) !== rowRes.rows[0].otp_hash) {
        return res.status(400).json({ error: "Invalid or expired reset OTP" });
      }
      await pool.query("UPDATE email_otps SET verified = TRUE WHERE id = $1", [rowRes.rows[0].id]);
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await pool.query("UPDATE users SET password_hash = $1 WHERE email = $2", [passwordHash, email]);

    return res.json({ ok: true, message: "Password updated successfully" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/auth/me", authRequired, async (req, res) => {
  try {
    const uRes = await pool.query(
      `SELECT id, user_code, full_name, display_name, email, phone, pincode, address,
              role, status, email_verified, email_locked, kyc_verified, kyc_status,
              wallet_balance, account_balance, starting_balance, daily_drawdown_pct,
              max_drawdown_pct, profit_target_pct, created_at
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (uRes.rows.length === 0) return res.status(404).json({ error: "User not found" });
    return res.json({ ok: true, user: uRes.rows[0] });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/config/public", async (_req, res) => {
  try {
    const s = await pool.query("SELECT * FROM platform_settings WHERE id = 1");
    const c = await pool.query("SELECT * FROM coupons WHERE active = TRUE ORDER BY id DESC");
    res.json({ ok: true, settings: s.rows[0], coupons: c.rows, symbols: MARKET_SYMBOLS });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- TRADES ---
app.post("/api/trades/open", authRequired, bpRateGuard(30, 60000), async (req, res) => {
  try {
    const symbol = String(req.body.symbol || "BTCUSD").toUpperCase();
    const side = String(req.body.side || "BUY").toUpperCase();
    const qty = Number(req.body.quantity);
    const slPrice = req.body.sl_price ? Number(req.body.sl_price) : null;
    const tpPrice = req.body.tp_price ? Number(req.body.tp_price) : null;

    const m = MARKET_SYMBOLS[symbol];
    if (!m || !m.enabled) return res.status(400).json({ error: "Symbol not available" });
    if (!["BUY", "SELL"].includes(side) || !Number.isFinite(qty) || qty < 0.01 || qty > 1000) {
      return res.status(400).json({ error: "Invalid side or quantity (0.01 - 1000)" });
    }

    const entryPrice = side === "BUY" ? m.ask : m.bid;
    const ins = await pool.query(
      `INSERT INTO trades (user_id, symbol, side, quantity, entry_price, sl_price, tp_price, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'open') RETURNING *`,
      [req.user.id, symbol, side, qty, entryPrice, slPrice, tpPrice]
    );
    res.status(201).json({ ok: true, trade: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/trades/:id/close", authRequired, async (req, res) => {
  const client = await pool.connect();
  try {
    const tradeId = Number(req.params.id);
    await client.query("BEGIN");
    const tRes = await client.query(
      "SELECT * FROM trades WHERE id = $1 AND user_id = $2 AND status = 'open' FOR UPDATE",
      [tradeId, req.user.id]
    );
    if (tRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Open trade not found" });
    }
    const tr = tRes.rows[0];
    const m = MARKET_SYMBOLS[tr.symbol] || MARKET_SYMBOLS.BTCUSD;
    const exitPrice = tr.side === "BUY" ? m.bid : m.ask;
    const rawDiff = tr.side === "BUY" ? exitPrice - Number(tr.entry_price) : Number(tr.entry_price) - exitPrice;
    const realizedPnl = +(rawDiff * Number(tr.quantity)).toFixed(2);

    await client.query(
      `UPDATE trades SET exit_price = $1, realized_pnl = $2, status = 'closed', closed_at = NOW() WHERE id = $3`,
      [exitPrice, realizedPnl, tradeId]
    );
    await client.query(
      `UPDATE users SET account_balance = GREATEST(0, account_balance + $1) WHERE id = $2`,
      [realizedPnl, req.user.id]
    );
    await client.query("COMMIT");
    res.json({ ok: true, realizedPnl, exitPrice });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.get("/api/trades", authRequired, async (req, res) => {
  try {
    const q = await pool.query("SELECT * FROM trades WHERE user_id = $1 ORDER BY id DESC LIMIT 100", [req.user.id]);
    res.json({ ok: true, trades: q.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- TOPUPS & PAYOUTS ---
app.post("/api/topups", authRequired, bpRateGuard(10, 60000), async (req, res) => {
  try {
    const amountUsd = Number(req.body.amount_usd);
    const requestType = req.body.request_type || "topup";
    const utrNumber = String(req.body.utr_number || "").trim();
    const couponCode = req.body.coupon_code ? String(req.body.coupon_code).trim().toUpperCase() : null;
    const idempotencyKey = req.body.idempotency_key ? String(req.body.idempotency_key) : null;

    if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
      return res.status(400).json({ error: "Valid USD amount required" });
    }

    if (idempotencyKey) {
      const existing = await pool.query("SELECT * FROM topup_requests WHERE idempotency_key = $1", [idempotencyKey]);
      if (existing.rows.length > 0) return res.json({ ok: true, topup: existing.rows[0], duplicate: true });
    }

    const sRes = await pool.query("SELECT * FROM platform_settings WHERE id = 1");
    const settings = sRes.rows[0];
    let finalUsd = amountUsd;

    if (couponCode) {
      const cRes = await pool.query(
        `SELECT * FROM coupons WHERE code = $1 AND active = TRUE
         AND (expires_at IS NULL OR expires_at > NOW()) AND used_count < max_uses`,
        [couponCode]
      );
      if (cRes.rows.length > 0) {
        const cp = cRes.rows[0];
        const pctDisc = (finalUsd * Number(cp.discount_pct || 0)) / 100;
        finalUsd = Math.max(0, +(finalUsd - pctDisc - Number(cp.flat_off_usd || 0)).toFixed(2));
      }
    }

    const withFee = finalUsd * (1 + Number(settings.platform_fee_pct || 0) / 100);
    const payableInr = +(withFee * Number(settings.usd_to_inr || 86)).toFixed(2);

    const ins = await pool.query(
      `INSERT INTO topup_requests (user_id, request_type, amount_usd, payable_inr, coupon_code, utr_number, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [req.user.id, requestType, finalUsd, payableInr, couponCode, utrNumber, idempotencyKey]
    );
    res.status(201).json({ ok: true, topup: ins.rows[0], upi_id: settings.upi_id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/payouts", authRequired, bpRateGuard(8, 60000), async (req, res) => {
  try {
    const uRes = await pool.query("SELECT kyc_verified, full_name, phone FROM users WHERE id = $1", [req.user.id]);
    const user = uRes.rows[0];
    if (!user.kyc_verified) {
      return res.status(403).json({ error: "KYC verification required before requesting payout" });
    }

    const acctRes = await pool.query(
      `SELECT account_balance, starting_balance, kyc_status, status
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    const accRow = acctRes.rows[0] || {};
    const startBal = Number(accRow.starting_balance ?? 5000);
    const curAcctBal = Number(accRow.account_balance ?? startBal);
    const isPassedAccount =
      accRow.kyc_status === "passed" ||
      accRow.kyc_status === "funded" ||
      accRow.kyc_status === "approved" ||
      accRow.status === "funded" ||
      accRow.status === "passed";

    if (!isPassedAccount) {
      return res.status(403).json({
        error: "Payouts are allowed only from a passed/funded account (starting capital is locked)"
      });
    }

    const withdrawableProfit = Math.max(0, +(curAcctBal - startBal).toFixed(2));
    const amountUsd = Number(req.body.amount_usd ?? req.body.amount);
    const fullName = String(req.body.full_name || user.full_name || "").trim();
    const upiId = String(req.body.upi_id || req.body.destination || "").trim();
    const phone = String(req.body.phone || user.phone || "").trim();
    const idempotencyKey = req.body.idempotency_key ? String(req.body.idempotency_key) : null;

    if (!Number.isFinite(amountUsd) || amountUsd <= 0 || !fullName || !upiId) {
      return res.status(400).json({ error: "Valid profit amount, full name, and UPI ID are required" });
    }
    if (amountUsd > withdrawableProfit) {
      return res.status(400).json({
        error: `Only profit above starting capital ($${startBal.toFixed(2)}) can be withdrawn. Available profit: $${withdrawableProfit.toFixed(2)}`
      });
    }

    const ins = await pool.query(
      `INSERT INTO payout_requests (user_id, amount_usd, full_name, upi_id, phone, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [req.user.id, amountUsd, fullName, upiId, phone, idempotencyKey]
    );
    res.status(201).json({ ok: true, payout: ins.rows[0], withdrawable_profit: withdrawableProfit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- COMPETITIONS ---
app.get("/api/competitions", async (_req, res) => {
  try {
    const q = await pool.query(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM competition_entries ce WHERE ce.competition_id = c.id) AS participants_count
       FROM competitions c ORDER BY c.id DESC`
    );
    res.json({ ok: true, competitions: q.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/competitions/:id/join", authRequired, async (req, res) => {
  try {
    const compId = Number(req.params.id);
    const passcode = req.body.passcode ? String(req.body.passcode).trim() : null;

    const cRes = await pool.query("SELECT * FROM competitions WHERE id = $1", [compId]);
    if (cRes.rows.length === 0) return res.status(404).json({ error: "Competition not found" });
    const comp = cRes.rows[0];

    if (comp.passcode && comp.passcode !== passcode) {
      return res.status(403).json({ error: "Invalid competition passcode" });
    }

    const uRes = await pool.query("SELECT email FROM users WHERE id = $1", [req.user.id]);
    const email = uRes.rows[0].email;

    const exists = await pool.query(
      "SELECT id FROM competition_entries WHERE competition_id = $1 AND email = $2",
      [compId, email]
    );
    if (exists.rows.length > 0) {
      return res.status(409).json({ error: "One email = one entry per competition rule" });
    }

    const cntRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM competition_entries WHERE competition_id = $1", [compId]);
    if (cntRes.rows[0].cnt >= Number(comp.max_slots || 500)) {
      return res.status(400).json({ error: "Competition slots full" });
    }

    const ins = await pool.query(
      `INSERT INTO competition_entries (competition_id, user_id, email, balance)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [compId, req.user.id, email, comp.starting_balance]
    );
    res.status(201).json({ ok: true, entry: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/competitions/:id/leaderboard", async (req, res) => {
  try {
    const compId = Number(req.params.id);
    const q = await pool.query(
      `SELECT ce.id, ce.user_id, u.user_code, COALESCE(u.display_name, u.full_name) AS name,
              ce.balance, ce.pnl, ce.return_pct, ce.outcome
       FROM competition_entries ce
       JOIN users u ON u.id = ce.user_id
       WHERE ce.competition_id = $1
       ORDER BY ce.return_pct DESC, ce.pnl DESC LIMIT 100`,
      [compId]
    );
    res.json({ ok: true, leaderboard: q.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ADMIN PANEL APIs ---
app.get("/api/admin/overview", authRequired, adminRequired, async (_req, res) => {
  try {
    const [users, topups, payouts, coupons, competitions, settings, logs] = await Promise.all([
      pool.query("SELECT id, user_code, full_name, display_name, email, role, status, kyc_verified, wallet_balance, account_balance, created_at FROM users ORDER BY id DESC"),
      pool.query("SELECT t.*, u.user_code, u.email FROM topup_requests t LEFT JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 100"),
      pool.query("SELECT p.*, u.user_code, u.email FROM payout_requests p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 100"),
      pool.query("SELECT * FROM coupons ORDER BY id DESC"),
      pool.query("SELECT * FROM competitions ORDER BY id DESC"),
      pool.query("SELECT * FROM platform_settings WHERE id = 1"),
      pool.query("SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT 100"),
    ]);
    res.json({
      ok: true,
      users: users.rows,
      topups: topups.rows,
      payouts: payouts.rows,
      coupons: coupons.rows,
      competitions: competitions.rows,
      settings: settings.rows[0],
      auditLogs: logs.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/admin/settings", authRequired, adminRequired, async (req, res) => {
  try {
    const {
      upi_id, usd_to_inr, platform_fee_pct, default_original_price,
      default_sale_price, offer_discount_pct, payout_note, banner_text,
      maintenance_mode, published,
    } = req.body;

    const upd = await pool.query(
      `UPDATE platform_settings
       SET upi_id = COALESCE($1, upi_id),
           usd_to_inr = COALESCE($2, usd_to_inr),
           platform_fee_pct = COALESCE($3, platform_fee_pct),
           default_original_price = COALESCE($4, default_original_price),
           default_sale_price = COALESCE($5, default_sale_price),
           offer_discount_pct = COALESCE($6, offer_discount_pct),
           payout_note = COALESCE($7, payout_note),
           banner_text = COALESCE($8, banner_text),
           maintenance_mode = COALESCE($9, maintenance_mode),
           published = COALESCE($10, published),
           updated_at = NOW()
       WHERE id = 1 RETURNING *`,
      [upi_id, usd_to_inr, platform_fee_pct, default_original_price, default_sale_price, offer_discount_pct, payout_note, banner_text, maintenance_mode, published]
    );
    await logAdminAction(req.user.id, "UPDATE_SETTINGS", "platform_settings", "1", req.body);
    res.json({ ok: true, settings: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/users/:id/wallet", authRequired, adminRequired, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = Number(req.params.id);
    const action = req.body.action === "cash_out" ? "cash_out" : "add_cash";
    const amountUsd = Number(req.body.amount_usd);
    const note = String(req.body.note || "").trim();
    const idempotencyKey = req.body.idempotency_key ? String(req.body.idempotency_key) : null;

    if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
      return res.status(400).json({ error: "Positive USD amount required" });
    }

    await client.query("BEGIN");
    if (idempotencyKey) {
      const dup = await client.query("SELECT id FROM wallet_transactions WHERE idempotency_key = $1", [idempotencyKey]);
      if (dup.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.json({ ok: true, duplicate: true });
      }
    }

    const delta = action === "add_cash" ? amountUsd : -amountUsd;
    const uRes = await client.query(
      `UPDATE users SET wallet_balance = GREATEST(0, wallet_balance + $1)
       WHERE id = $2 RETURNING id, user_code, email, wallet_balance`,
      [delta, userId]
    );
    if (uRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }

    const afterBal = Number(uRes.rows[0].wallet_balance || 0);
    await client.query(
      `INSERT INTO wallet_transactions (user_id, tx_type, amount_usd, balance_after_usd, note, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, action, amountUsd, afterBal, note, idempotencyKey]
    );
    await logAdminAction(req.user.id, action.toUpperCase(), "user", userId, { amountUsd, note });
    await client.query("COMMIT");
    res.json({ ok: true, user: uRes.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post("/api/admin/topups/:id/review", authRequired, adminRequired, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const decision = req.body.decision === "approve" ? "approved" : "rejected";
    const remark = String(req.body.remark || "").trim();

    await client.query("BEGIN");
    const tRes = await client.query("SELECT * FROM topup_requests WHERE id = $1 FOR UPDATE", [id]);
    if (tRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Topup request not found" });
    }
    const topup = tRes.rows[0];
    if (topup.status === "approved") {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Topup already approved" });
    }

    await client.query(
      `UPDATE topup_requests SET status = $1, admin_remark = $2, reviewed_at = NOW() WHERE id = $3`,
      [decision, remark, id]
    );

    if (decision === "approved") {
      await client.query(
        "UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2",
        [Number(topup.amount_usd), topup.user_id]
      );
      const balRow = await client.query("SELECT wallet_balance FROM users WHERE id = $1", [topup.user_id]);
      const afterTopupBal = Number(balRow.rows[0]?.wallet_balance || 0);
      await client.query(
        `INSERT INTO wallet_transactions (user_id, tx_type, amount_usd, balance_after_usd, note)
         VALUES ($1, 'topup_approved', $2, $3, $4)`,
        [topup.user_id, Number(topup.amount_usd), afterTopupBal, `Topup #${id} approved`]
      );
    }

    await logAdminAction(req.user.id, `TOPUP_${decision.toUpperCase()}`, "topup_request", id, { remark });
    await client.query("COMMIT");
    res.json({ ok: true, status: decision });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post("/api/admin/payouts/:id/review", authRequired, adminRequired, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const rawDec = String(req.body.decision || req.body.action || req.body.status || "").toLowerCase();
    const decision = (rawDec === "approve" || rawDec === "approved") ? "approved" : "rejected";
    const remark = String(req.body.remark || "").trim();

    if (!Number.isInteger(id) || id <= 0) {
      client.release();
      return res.status(400).json({ error: "Invalid payout ID" });
    }

    await client.query("BEGIN");
    const pRes = await client.query("SELECT * FROM payout_requests WHERE id = $1 FOR UPDATE", [id]);
    if (pRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Payout request not found" });
    }
    const pr = pRes.rows[0];
    if (pr.status === "approved") {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Payout already approved" });
    }

    await client.query(
      `UPDATE payout_requests SET status = $1, admin_remark = $2, reviewed_at = NOW() WHERE id = $3`,
      [decision, remark, id]
    );

    if (decision === "approved") {
      const amt = Number(pr.amount_usd || 0);
      await client.query(
        `UPDATE users
         SET wallet_balance = wallet_balance + $1,
             account_balance = GREATEST(starting_balance, account_balance - $1)
         WHERE id = $2`,
        [amt, pr.user_id]
      );
      const balRow = await client.query("SELECT wallet_balance FROM users WHERE id = $1", [pr.user_id]);
      const afterWallet = Number(balRow.rows[0]?.wallet_balance || 0);
      await client.query(
        `INSERT INTO wallet_transactions (user_id, tx_type, amount_usd, balance_after_usd, note)
         VALUES ($1, 'payout_approved', $2, $3, $4)`,
        [pr.user_id, amt, afterWallet, `Payout #${id} approved`]
      );
      await client.query(
        `INSERT INTO notifications (user_id, title, message)
         VALUES ($1, $2, $3)`,
        [pr.user_id, "Payout Approved", `Your payout of $${amt.toFixed(2)} has been approved and credited to your wallet.`]
      );
    }

    await logAdminAction(req.user.id, `PAYOUT_${decision.toUpperCase()}`, "payout", id, { remark });
    await client.query("COMMIT");
    res.json({ ok: true, status: decision });
  } catch (err) {
    await client.query("ROLLBACK");
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post("/api/admin/competitions/winner", authRequired, adminRequired, async (req, res) => {
  try {
    const rawUserRef = String(req.body.user_id_or_code || req.body.user_id || req.body.user_code || "").trim();
    const compId = req.body.competition_id ? Number(req.body.competition_id) : null;
    const rewardUsd = Math.max(0, Number(req.body.reward_usd || 0));

    if (!rawUserRef) {
      return res.status(400).json({ error: "User ID or BP code is required" });
    }

    const uRes = await pool.query(
      "SELECT id, user_code, email FROM users WHERE UPPER(user_code) = UPPER($1) OR CAST(id AS TEXT) = $1 LIMIT 1",
      [rawUserRef]
    );
    if (uRes.rows.length === 0) {
      return res.status(404).json({ error: "Winner user not found" });
    }
    const winner = uRes.rows[0];

    await pool.query(
      `CREATE TABLE IF NOT EXISTS competition_winners (
        id SERIAL PRIMARY KEY,
        competition_id INTEGER,
        user_id INTEGER NOT NULL,
        reward_usd NUMERIC(12,2) DEFAULT 0,
        upi_id TEXT,
        payout_details TEXT,
        status TEXT DEFAULT 'pending_details',
        created_at TIMESTAMP DEFAULT NOW(),
        claimed_at TIMESTAMP
      )`
    );

    const ins = await pool.query(
      `INSERT INTO competition_winners (competition_id, user_id, reward_usd, status)
       VALUES ($1, $2, $3, 'pending_details') RETURNING *`,
      [compId, winner.id, rewardUsd]
    );

    await pool.query(
      `INSERT INTO notifications (user_id, title, message)
       VALUES ($1, $2, $3)`,
      [
        winner.id,
        "Challenge Winner Selected!",
        `Congratulations ${winner.user_code || winner.email}! You have been selected as winner${rewardUsd > 0 ? " ($" + rewardUsd.toFixed(2) + ")" : ""}. Please submit your UPI ID & details to receive payout.`
      ]
    );

    await logAdminAction(req.user.id, "SELECT_WINNER", "user", winner.id, { competition_id: compId, reward_usd: rewardUsd });
    res.status(201).json({ ok: true, winner: ins.rows[0], user_code: winner.user_code });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/my/winner-claims", authRequired, async (req, res) => {
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS competition_winners (
        id SERIAL PRIMARY KEY,
        competition_id INTEGER,
        user_id INTEGER NOT NULL,
        reward_usd NUMERIC(12,2) DEFAULT 0,
        upi_id TEXT,
        payout_details TEXT,
        status TEXT DEFAULT 'pending_details',
        created_at TIMESTAMP DEFAULT NOW(),
        claimed_at TIMESTAMP
      )`
    );
    const q = await pool.query(
      "SELECT * FROM competition_winners WHERE user_id = $1 ORDER BY id DESC LIMIT 20",
      [req.user.id]
    );
    res.json({ ok: true, claims: q.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/my/winner-claims/:id/submit-upi", authRequired, async (req, res) => {
  try {
    const claimId = Number(req.params.id);
    const upiId = String(req.body.upi_id || "").trim();
    const details = String(req.body.payout_details || req.body.details || "").trim();
    if (!Number.isInteger(claimId) || claimId <= 0 || !upiId) {
      return res.status(400).json({ error: "Valid claim ID and UPI ID are required" });
    }
    const upd = await pool.query(
      `UPDATE competition_winners
       SET upi_id = $1, payout_details = $2, status = 'details_submitted', claimed_at = NOW()
       WHERE id = $3 AND user_id = $4 RETURNING *`,
      [upiId, details, claimId, req.user.id]
    );
    if (upd.rows.length === 0) return res.status(404).json({ error: "Winner claim not found" });
    res.json({ ok: true, claim: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
    res.json({ ok: true, status: decision });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/coupons", authRequired, adminRequired, async (req, res) => {
  try {
    const code = String(req.body.code || "").trim().toUpperCase();
    const discountPct = Number(req.body.discount_pct || 0);
    const flatOffUsd = Number(req.body.flat_off_usd || 0);
    const maxUses = Number(req.body.max_uses || 100);
    const expiresAt = req.body.expires_at ? new Date(req.body.expires_at) : null;

    if (!code) return res.status(400).json({ error: "Coupon code required" });

    const ins = await pool.query(
      `INSERT INTO coupons (code, discount_pct, flat_off_usd, max_uses, expires_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [code, discountPct, flatOffUsd, maxUses, expiresAt]
    );
    await logAdminAction(req.user.id, "CREATE_COUPON", "coupon", ins.rows[0].id, ins.rows[0]);
    res.status(201).json({ ok: true, coupon: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/admin/coupons/:id/expire", authRequired, adminRequired, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await pool.query("UPDATE coupons SET active = FALSE, expires_at = NOW() WHERE id = $1", [id]);
    await logAdminAction(req.user.id, "EXPIRE_COUPON", "coupon", id, {});
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/admin/coupons/:id", authRequired, adminRequired, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await pool.query("DELETE FROM coupons WHERE id = $1", [id]);
    await logAdminAction(req.user.id, "DELETE_COUPON", "coupon", id, {});
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/competitions", authRequired, adminRequired, async (req, res) => {
  try {
    const {
      title, entry_type, original_price, sale_price, offer_pct,
      starting_balance, daily_drawdown_pct, max_drawdown_pct,
      profit_target_pct, passcode, max_slots, ends_at,
    } = req.body;

    const finalEndsAt = ends_at ? new Date(ends_at) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const ins = await pool.query(
      `INSERT INTO competitions
       (title, entry_type, original_price, sale_price, offer_pct, starting_balance,
        daily_drawdown_pct, max_drawdown_pct, profit_target_pct, passcode, max_slots, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),$12) RETURNING *`,
      [
        String(title || "BharatPips Live Cup"),
        entry_type === "paid" ? "paid" : "free",
        Number(original_price ?? 20),
        Number(sale_price ?? 15),
        Number(offer_pct ?? 0),
        Number(starting_balance ?? 10000),
        Number(daily_drawdown_pct ?? 5),
        Number(max_drawdown_pct ?? 10),
        Number(profit_target_pct ?? 10),
        passcode || null,
        Number(max_slots ?? 500),
        finalEndsAt,
      ]
    );
    await logAdminAction(req.user.id, "CREATE_COMPETITION", "competition", ins.rows[0].id, ins.rows[0]);
    res.status(201).json({ ok: true, competition: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fix browser favicon 404
app.get("/favicon.ico", (_req, res) => res.status(204).end());

// Push real-time notification via WebSocket (/ws)
function broadcastNotification(payload) {
  if (!wss || !wss.clients) return;
  const frame = JSON.stringify({ type: "notification", notification: payload });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) {
      client.send(frame);
    }
  });
}

async function createNotification({ userId = null, title, message, type = "info", meta = {} }) {
  try {
    const ins = await pool.query(
      `INSERT INTO notifications (user_id, title, message, type, meta, is_read)
       VALUES ($1, $2, $3, $4, $5::jsonb, false)
       RETURNING *`,
      [userId, String(title || "Notification"), String(message || ""), String(type || "info"), JSON.stringify(meta || {})]
    );
    const row = ins.rows[0];
    broadcastNotification(row);
    return row;
  } catch (_err) {
    return null;
  }
}

// User notifications endpoints
app.get("/api/notifications", authRequired, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit || 50), 200);
    const result = await pool.query(
      `SELECT * FROM notifications
       WHERE user_id IS NULL OR user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [req.user.id, limit]
    );
    res.json({ ok: true, notifications: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/notifications/read-all", authRequired, async (req, res) => {
  try {
    await pool.query(
      `UPDATE notifications
       SET is_read = true
       WHERE (user_id IS NULL OR user_id = $1) AND is_read = false`,
      [req.user.id]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin stats & broadcast notification endpoints
app.get("/api/admin/stats", authRequired, adminRequired, async (_req, res) => {
  try {
    const [usersRes, tradesRes, compsRes, couponsRes] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS total FROM users"),
      pool.query("SELECT COUNT(*)::int AS total FROM trades"),
      pool.query("SELECT COUNT(*)::int AS total FROM competitions"),
      pool.query("SELECT COUNT(*)::int AS total FROM coupons"),
    ]);
    res.json({
      ok: true,
      stats: {
        users: usersRes.rows[0]?.total ?? 0,
        trades: tradesRes.rows[0]?.total ?? 0,
        competitions: compsRes.rows[0]?.total ?? 0,
        coupons: couponsRes.rows[0]?.total ?? 0,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/notifications", authRequired, adminRequired, async (req, res) => {
  try {
    const { user_id, title, message, type, meta } = req.body;
    const notif = await createNotification({
      userId: user_id || null,
      title,
      message,
      type: type || "admin_alert",
      meta: meta || {},
    });
    await logAdminAction(req.user.id, "SEND_NOTIFICATION", "notification", notif?.id, { user_id: user_id || null, title });
    res.status(201).json({ ok: true, notification: notif });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
server.listen(PORT, () => {
  console.log(`BharatPips backend running -> http://localhost:${PORT}`);
  startLiveTicks();
  seedHistoricalCandles().catch((err) => {
    console.error("Background candle seed error:", err.message);
  });
});
