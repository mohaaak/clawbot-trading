const axios = require("axios");
const http = require("http");
http.createServer((req, res) => res.end("ClawBot running")).listen(process.env.PORT || 3000);

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const CONFIG = {
  CLAUDE_API_KEY:     process.env.CLAUDE_API_KEY,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID:   process.env.TELEGRAM_CHAT_ID,
  TWELVE_DATA_KEY:    process.env.TWELVE_DATA_KEY,
  CHECK_INTERVAL_MS:  60 * 1000, // check every 60 seconds
};

// ─── ALL PAIRS TO MONITOR ─────────────────────────────────────────────────────
const PAIRS = [
  // Gold
  "XAU/USD",
  // Majors
  "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF",
  "AUD/USD", "USD/CAD", "NZD/USD",
  // Crosses
  "EUR/GBP", "EUR/JPY", "GBP/JPY", "CAD/JPY", "AUD/JPY",
];

const TIMEFRAME = "15min"; // 15 minute candles

// ─── COOLDOWN (avoid duplicate signals) ──────────────────────────────────────
const lastSignal = {};
const COOLDOWN_MS = 60 * 60 * 1000; // 1 hour per pair

// ─── TELEGRAM ─────────────────────────────────────────────────────────────────
async function sendTelegram(message) {
  try {
    await axios.post(
      `https://api.telegram.org/bot${CONFIG.TELEGRAM_BOT_TOKEN}/sendMessage`,
      { chat_id: CONFIG.TELEGRAM_CHAT_ID, text: message, parse_mode: "HTML" }
    );
  } catch (err) {
    console.error("Telegram error:", err.message);
  }
}

// ─── FETCH CANDLES FROM TWELVE DATA ──────────────────────────────────────────
async function fetchCandles(pair) {
  try {
    const symbol = pair.replace("/", "");
    const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=${TIMEFRAME}&outputsize=60&apikey=${CONFIG.TWELVE_DATA_KEY}`;
    const res = await axios.get(url);

    if (!res.data.values) return null;

    return res.data.values.reverse().map((c) => ({
      time:   c.datetime,
      open:   parseFloat(c.open),
      high:   parseFloat(c.high),
      low:    parseFloat(c.low),
      close:  parseFloat(c.close),
      volume: parseFloat(c.volume || 0),
    }));
  } catch (err) {
    console.error(`Fetch error for ${pair}:`, err.message);
    return null;
  }
}

// ─── INDICATORS ───────────────────────────────────────────────────────────────
function ema(closes, period) {
  const k = 2 / (period + 1);
  let emaVal = closes[0];
  for (let i = 1; i < closes.length; i++) {
    emaVal = closes[i] * k + emaVal * (1 - k);
  }
  return emaVal;
}

function rsi(closes, period = 14) {
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  const rs = gains / (losses || 1);
  return 100 - 100 / (1 + rs);
}

function bollingerBands(closes, period = 20, mult = 2) {
  const slice = closes.slice(-period);
  const mean  = slice.reduce((a, b) => a + b, 0) / period;
  const std   = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
  return { upper: mean + mult * std, middle: mean, lower: mean - mult * std };
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast   = ema(closes.slice(-slow - signal), fast);
  const emaSlow   = ema(closes.slice(-slow - signal), slow);
  const macdLine  = emaFast - emaSlow;
  return { macd: macdLine };
}

function atr(candles, period = 14) {
  const trs = candles.slice(-period).map((c, i, arr) => {
    if (i === 0) return c.high - c.low;
    const prev = arr[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  });
  return trs.reduce((a, b) => a + b, 0) / period;
}

// ─── DETECT SESSION ───────────────────────────────────────────────────────────
function getSession() {
  const hour = new Date().getUTCHours();
  if (hour >= 8  && hour < 17) return "London";
  if (hour >= 13 && hour < 22) return "New_York";
  if (hour >= 0  && hour < 9)  return "Tokyo";
  return "Off_Session";
}

// ─── ANALYZE CANDLES & DETECT SIGNALS ────────────────────────────────────────
function analyzeCandles(candles) {
  const closes = candles.map((c) => c.close);
  const prev   = closes.slice(0, -1);
  const curr   = closes;

  const ema20Now  = ema(curr, 20);
  const ema50Now  = ema(curr, 50);
  const ema20Prev = ema(prev, 20);
  const ema50Prev = ema(prev, 50);

  const rsiVal  = rsi(curr);
  const bb      = bollingerBands(curr);
  const macdVal = macd(curr);
  const atrVal  = atr(candles);
  const price   = closes[closes.length - 1];

  // Signal detection
  const emaCrossUp   = ema20Prev < ema50Prev && ema20Now > ema50Now;
  const emaCrossDown = ema20Prev > ema50Prev && ema20Now < ema50Now;
  const rsiOversold  = rsiVal < 32;
  const rsiOverbought= rsiVal > 68;
  const bbBounceUp   = price <= bb.lower;
  const bbBounceDown = price >= bb.upper;

  const bullSignal = emaCrossUp || rsiOversold  || bbBounceUp;
  const bearSignal = emaCrossDown || rsiOverbought || bbBounceDown;

  const strategy = emaCrossUp    ? "EMA_CROSS_UP"   :
                   emaCrossDown  ? "EMA_CROSS_DOWN"  :
                   rsiOversold   ? "RSI_OVERSOLD"    :
                   rsiOverbought ? "RSI_OVERBOUGHT"  :
                   bbBounceUp    ? "BB_BOUNCE_UP"    :
                   bbBounceDown  ? "BB_BOUNCE_DOWN"  : "NONE";

  return {
    signal:    bullSignal ? "BUY" : bearSignal ? "SELL" : "NEUTRAL",
    strategy,
    price,
    rsi:       Math.round(rsiVal * 100) / 100,
    ema20:     Math.round(ema20Now * 100000) / 100000,
    ema50:     Math.round(ema50Now * 100000) / 100000,
    bb_upper:  Math.round(bb.upper * 100000) / 100000,
    bb_lower:  Math.round(bb.lower * 100000) / 100000,
    macd:      Math.round(macdVal.macd * 100000) / 100000,
    atr:       Math.round(atrVal * 100000) / 100000,
    session:   getSession(),
  };
}

// ─── CLAUDE AI ANALYSIS ───────────────────────────────────────────────────────
async function analyzeWithClaude(pair, data) {
  const prompt = `
You are an expert forex/gold trader. Analyze this live market data and give a trading decision.

PAIR: ${pair}
Timeframe: ${TIMEFRAME}
Price: ${data.price}
Signal: ${data.signal}
Strategy triggered: ${data.strategy}
RSI: ${data.rsi}
MACD: ${data.macd}
EMA 20: ${data.ema20}
EMA 50: ${data.ema50}
Bollinger Upper: ${data.bb_upper}
Bollinger Lower: ${data.bb_lower}
ATR: ${data.atr}
Session: ${data.session}

Respond ONLY in this exact JSON format, nothing else:
{
  "decision": "BUY or SELL or WAIT",
  "confidence": 1-100,
  "entry": price_number,
  "stop_loss": price_number,
  "take_profit_1": price_number,
  "take_profit_2": price_number,
  "take_profit_3": price_number,
  "risk_reward": "1:2.5",
  "reasoning": "2-3 sentence explanation",
  "strategy": "which strategy triggered"
}`;

  const res = await axios.post(
    "https://api.anthropic.com/v1/messages",
    {
      model: "claude-sonnet-4-20250514",
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    },
    {
      headers: {
        "x-api-key": CONFIG.CLAUDE_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
    }
  );

  const text  = res.data.content[0].text;
  const clean = text.replace(/```json|```/g, "").trim();
  return JSON.parse(clean);
}

// ─── FORMAT TELEGRAM MESSAGE ──────────────────────────────────────────────────
function formatMessage(pair, data, analysis) {
  const emoji = analysis.decision === "BUY" ? "🟢" : "🔴";
  const bar   = "█".repeat(Math.floor(analysis.confidence / 10)) +
                "░".repeat(10 - Math.floor(analysis.confidence / 10));

  return `
${emoji} <b>${analysis.decision} — ${pair}</b>
━━━━━━━━━━━━━━━━━━━━
⏱ <b>Timeframe:</b> ${TIMEFRAME}
💹 <b>Price:</b> ${data.price}
🎯 <b>Strategy:</b> ${analysis.strategy}
🕐 <b>Session:</b> ${data.session}

📈 <b>TRADE LEVELS</b>
├ Entry:  <code>${analysis.entry}</code>
├ SL:     <code>${analysis.stop_loss}</code>
├ TP1:    <code>${analysis.take_profit_1}</code>
├ TP2:    <code>${analysis.take_profit_2}</code>
└ TP3:    <code>${analysis.take_profit_3}</code>

⚖️ <b>R/R:</b> ${analysis.risk_reward}
🧠 <b>Confidence:</b> ${analysis.confidence}% [${bar}]

💬 <i>${analysis.reasoning}</i>
━━━━━━━━━━━━━━━━━━━━
🤖 ClawBot AI`.trim();
}

// ─── SCAN ONE PAIR ────────────────────────────────────────────────────────────
async function scanPair(pair) {
  try {
    const candles = await fetchCandles(pair);
    if (!candles || candles.length < 60) return;

    const data = analyzeCandles(candles);
    if (data.signal === "NEUTRAL") return;

    // Cooldown check
    const now  = Date.now();
    const last = lastSignal[pair] || 0;
    if (now - last < COOLDOWN_MS) return;

    console.log(`📡 Signal on ${pair}: ${data.signal} (${data.strategy})`);

    const analysis = await analyzeWithClaude(pair, data);

    if (analysis.decision === "WAIT" || analysis.confidence < 55) {
      console.log(`⏸ ${pair} skipped — confidence ${analysis.confidence}%`);
      return;
    }

    lastSignal[pair] = now;
    const message = formatMessage(pair, data, analysis);
    await sendTelegram(message);
    console.log(`✅ Signal sent for ${pair}`);

  } catch (err) {
    console.error(`❌ Error scanning ${pair}:`, err.message);
  }
}

// ─── MAIN LOOP ────────────────────────────────────────────────────────────────
async function runBot() {
  console.log("🚀 ClawBot started — monitoring", PAIRS.length, "pairs");
  await sendTelegram("🤖 <b>ClawBot is now LIVE</b>\nMonitoring " + PAIRS.length + " pairs every 60 seconds.\n\n📊 Pairs: " + PAIRS.join(", "));

  // Scan all pairs immediately on start
  for (const pair of PAIRS) {
    await scanPair(pair);
    await new Promise(r => setTimeout(r, 1000)); // 1s delay between pairs
  }

  // Then scan every 60 seconds
  setInterval(async () => {
    console.log(`\n⏰ Scanning all pairs — ${new Date().toISOString()}`);
    for (const pair of PAIRS) {
      await scanPair(pair);
      await new Promise(r => setTimeout(r, 1000));
    }
  }, CONFIG.CHECK_INTERVAL_MS);
}

runBot();
