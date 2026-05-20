const axios = require("axios");
const http = require("http");

// ─── KEEP ALIVE SERVER ────────────────────────────────────────────────────────
http.createServer((req, res) => res.end("🟢 ClawBot running")).listen(process.env.PORT || 3000);

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const CONFIG = {
  CLAUDE_API_KEY:     process.env.CLAUDE_API_KEY,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID:   process.env.TELEGRAM_CHAT_ID,
  TWELVE_DATA_KEY:    process.env.TWELVE_DATA_KEY,
  CHECK_INTERVAL_MS:  60 * 1000,
};

// ─── ALL PAIRS ────────────────────────────────────────────────────────────────
const PAIRS = [
  "XAU/USD",
  "EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF",
  "AUD/USD", "USD/CAD", "NZD/USD",
  "EUR/GBP", "EUR/JPY", "GBP/JPY", "CAD/JPY", "AUD/JPY",
];

// ─── COOLDOWN ─────────────────────────────────────────────────────────────────
const lastSignal = {};
const COOLDOWN_MS = 60 * 60 * 1000;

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

// ─── FETCH CANDLES ────────────────────────────────────────────────────────────
async function fetchCandles(pair, interval = "1min", outputsize = 100) {
  try {
    const symbol = pair.replace("/", "");
    const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=${interval}&outputsize=${outputsize}&apikey=${CONFIG.TWELVE_DATA_KEY}`;
    const res = await axios.get(url);
    if (!res.data.values) return null;
    return res.data.values.reverse().map((c) => ({
      time:   c.datetime,
      open:   parseFloat(c.open),
      high:   parseFloat(c.high),
      low:    parseFloat(c.low),
      close:  parseFloat(c.close),
    }));
  } catch (err) {
    console.error(`Fetch error ${pair}:`, err.message);
    return null;
  }
}

// ─── INDICATORS ───────────────────────────────────────────────────────────────
function ema(closes, period) {
  const k = 2 / (period + 1);
  let val = closes[0];
  for (let i = 1; i < closes.length; i++) val = closes[i] * k + val * (1 - k);
  return val;
}

function rsi(closes, period = 14) {
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  return 100 - 100 / (1 + gains / (losses || 1));
}

function bollingerBands(closes, period = 20, mult = 2) {
  const slice = closes.slice(-period);
  const mean  = slice.reduce((a, b) => a + b, 0) / period;
  const std   = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
  return { upper: mean + mult * std, middle: mean, lower: mean - mult * std };
}

function macdCalc(closes) {
  const emaFast = ema(closes.slice(-35), 12);
  const emaSlow = ema(closes.slice(-35), 26);
  return emaFast - emaSlow;
}

function atr(candles, period = 14) {
  const trs = candles.slice(-period).map((c, i, arr) => {
    if (i === 0) return c.high - c.low;
    const prev = arr[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
  });
  return trs.reduce((a, b) => a + b, 0) / period;
}

// ─── SESSION ──────────────────────────────────────────────────────────────────
function getLondonTime() {
  const now = new Date();
  const londonStr = now.toLocaleString("en-GB", { timeZone: "Europe/London" });
  const [datePart, timePart] = londonStr.split(", ");
  const [h, m] = timePart.split(":").map(Number);
  return { hour: h, minute: m };
}

function getSession() {
  const { hour } = getLondonTime();
  if (hour >= 8  && hour < 17) return "London";
  if (hour >= 13 && hour < 22) return "New_York";
  if (hour >= 0  && hour < 9)  return "Tokyo";
  return "Off_Session";
}

// ══════════════════════════════════════════════════════════════════════════════
// LONDON OPEN STRATEGY
// ══════════════════════════════════════════════════════════════════════════════

// Store first candle per pair per day
const londonState = {};

async function checkLondonOpenStrategy(pair) {
  const { hour, minute } = getLondonTime();

  // Only active 8:00 - 8:20 London time
  if (hour !== 8 || minute > 20) return null;

  const candles = await fetchCandles(pair, "1min", 30);
  if (!candles || candles.length < 5) return null;

  const pairKey = pair;

  // Capture first candle at 8:00
  if (minute === 0) {
    const fc = candles[candles.length - 1];
    londonState[pairKey] = {
      open:      fc.open,
      high:      fc.high,
      low:       fc.low,
      close:     fc.close,
      bullish:   fc.close > fc.open,
      pullbackHigh: fc.high,
      pullbackLow:  fc.low,
    };
    console.log(`🔥 London Open first candle captured for ${pair}`);
    return null; // Wait for entry window
  }

  // Entry window: 8:01 - 8:14
  if (minute >= 1 && minute <= 14) {
    const state = londonState[pairKey];
    if (!state) return null;

    const current = candles[candles.length - 1];
    const closes  = candles.map(c => c.close);

    // Track pullback range
    state.pullbackHigh = Math.max(state.pullbackHigh, current.high);
    state.pullbackLow  = Math.min(state.pullbackLow,  current.low);

    // Recent high/low (last 20 bars)
    const recentHigh = Math.max(...candles.slice(-20).map(c => c.high));
    const recentLow  = Math.min(...candles.slice(-20).map(c => c.low));

    let signal = null;

    if (state.bullish) {
      // Bullish: look for pullback to support + wick rejection up
      const nearSupport    = current.low <= state.low * 1.001 || current.low <= recentLow * 1.001;
      const bullishCandle  = current.close > current.open;
      const wickRejection  = (current.low < current.open) &&
                             bullishCandle &&
                             ((current.close - current.low) > (current.high - current.close) * 0.5);

      if (nearSupport && bullishCandle && wickRejection) {
        const risk      = current.close - state.pullbackLow;
        const tp        = current.close + (risk * 3);
        signal = {
          type:       "LONDON_OPEN_BULLISH",
          decision:   "BUY",
          entry:      current.close,
          stop_loss:  state.pullbackLow,
          take_profit_1: current.close + risk,
          take_profit_2: current.close + (risk * 2),
          take_profit_3: tp,
          risk_reward: "1:3",
          confidence:  82,
          reasoning:   `London Open bullish bias confirmed. Price pulled back to support at ${state.pullbackLow.toFixed(5)} with wick rejection. First candle was bullish at 8:00 London time. Targeting 1:3 R:R.`,
          recentHigh,
          recentLow,
        };
      }
    } else {
      // Bearish: look for pullback to resistance + wick rejection down
      const nearResistance  = current.high >= state.high * 0.999 || current.high >= recentHigh * 0.999;
      const bearishCandle   = current.close < current.open;
      const wickRejection   = (current.high > current.open) &&
                              bearishCandle &&
                              ((current.high - current.close) > (current.close - current.low) * 0.5);

      if (nearResistance && bearishCandle && wickRejection) {
        const risk      = state.pullbackHigh - current.close;
        const tp        = current.close - (risk * 3);
        signal = {
          type:       "LONDON_OPEN_BEARISH",
          decision:   "SELL",
          entry:      current.close,
          stop_loss:  state.pullbackHigh,
          take_profit_1: current.close - risk,
          take_profit_2: current.close - (risk * 2),
          take_profit_3: tp,
          risk_reward: "1:3",
          confidence:  82,
          reasoning:   `London Open bearish bias confirmed. Price pulled back to resistance at ${state.pullbackHigh.toFixed(5)} with wick rejection. First candle was bearish at 8:00 London time. Targeting 1:3 R:R.`,
          recentHigh,
          recentLow,
        };
      }
    }

    return signal;
  }

  return null;
}

// ─── FORMAT LONDON OPEN MESSAGE ───────────────────────────────────────────────
function formatLondonMessage(pair, analysis) {
  const emoji = analysis.decision === "BUY" ? "🟢" : "🔴";
  const bar   = "█".repeat(Math.floor(analysis.confidence / 10)) +
                "░".repeat(10 - Math.floor(analysis.confidence / 10));

  return `
${emoji} <b>${analysis.decision} — ${pair}</b>
🔥 <b>LONDON OPEN STRATEGY</b>
━━━━━━━━━━━━━━━━━━━━
⏱ <b>Timeframe:</b> 1min (8:00 London)
💹 <b>Entry:</b> <code>${analysis.entry.toFixed(5)}</code>
🎯 <b>Strategy:</b> London Open + Wick Rejection

📈 <b>TRADE LEVELS</b>
├ Entry:  <code>${analysis.entry.toFixed(5)}</code>
├ SL:     <code>${analysis.stop_loss.toFixed(5)}</code>
├ TP1:    <code>${analysis.take_profit_1.toFixed(5)}</code>
├ TP2:    <code>${analysis.take_profit_2.toFixed(5)}</code>
└ TP3:    <code>${analysis.take_profit_3.toFixed(5)}</code>

📊 <b>Liquidity</b>
├ Recent High: <code>${analysis.recentHigh.toFixed(5)}</code>
└ Recent Low:  <code>${analysis.recentLow.toFixed(5)}</code>

⚖️ <b>R/R:</b> ${analysis.risk_reward}
🧠 <b>Confidence:</b> ${analysis.confidence}% [${bar}]

💬 <i>${analysis.reasoning}</i>
━━━━━━━━━━━━━━━━━━━━
🤖 ClawBot AI — London Open`.trim();
}

// ══════════════════════════════════════════════════════════════════════════════
// STANDARD MULTI-STRATEGY SCANNER (15min)
// ══════════════════════════════════════════════════════════════════════════════

async function analyzeWithClaude(pair, data) {
  const prompt = `
You are an expert forex/gold trader. Analyze this live market data and give a trading decision.

PAIR: ${pair}
Timeframe: 15min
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

function analyzeCandles15m(candles) {
  const closes = candles.map(c => c.close);
  const prev   = closes.slice(0, -1);

  const ema20Now  = ema(closes, 20);
  const ema50Now  = ema(closes, 50);
  const ema20Prev = ema(prev, 20);
  const ema50Prev = ema(prev, 50);
  const rsiVal    = rsi(closes);
  const bb        = bollingerBands(closes);
  const macdVal   = macdCalc(closes);
  const atrVal    = atr(candles);
  const price     = closes[closes.length - 1];

  const emaCrossUp   = ema20Prev < ema50Prev && ema20Now > ema50Now;
  const emaCrossDown = ema20Prev > ema50Prev && ema20Now < ema50Now;
  const rsiOversold  = rsiVal < 32;
  const rsiOverbought= rsiVal > 68;
  const bbBounceUp   = price <= bb.lower;
  const bbBounceDown = price >= bb.upper;

  const bullSignal = emaCrossUp || rsiOversold  || bbBounceUp;
  const bearSignal = emaCrossDown || rsiOverbought || bbBounceDown;

  return {
    signal:    bullSignal ? "BUY" : bearSignal ? "SELL" : "NEUTRAL",
    strategy:  emaCrossUp ? "EMA_CROSS_UP" : emaCrossDown ? "EMA_CROSS_DOWN" :
               rsiOversold ? "RSI_OVERSOLD" : rsiOverbought ? "RSI_OVERBOUGHT" :
               bbBounceUp ? "BB_BOUNCE_UP" : bbBounceDown ? "BB_BOUNCE_DOWN" : "NONE",
    price,
    rsi:     Math.round(rsiVal * 100) / 100,
    ema20:   Math.round(ema20Now * 100000) / 100000,
    ema50:   Math.round(ema50Now * 100000) / 100000,
    bb_upper:Math.round(bb.upper * 100000) / 100000,
    bb_lower:Math.round(bb.lower * 100000) / 100000,
    macd:    Math.round(macdVal * 100000) / 100000,
    atr:     Math.round(atrVal * 100000) / 100000,
    session: getSession(),
  };
}

function formatStandardMessage(pair, data, analysis) {
  const emoji = analysis.decision === "BUY" ? "🟢" : "🔴";
  const bar   = "█".repeat(Math.floor(analysis.confidence / 10)) +
                "░".repeat(10 - Math.floor(analysis.confidence / 10));

  return `
${emoji} <b>${analysis.decision} — ${pair}</b>
━━━━━━━━━━━━━━━━━━━━
⏱ <b>Timeframe:</b> 15min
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
    const now  = Date.now();
    const last = lastSignal[pair] || 0;
    if (now - last < COOLDOWN_MS) return;

    // ── 1. LONDON OPEN STRATEGY (runs 8:00-8:14 London time) ──
    const londonSignal = await checkLondonOpenStrategy(pair);
    if (londonSignal) {
      console.log(`🔥 London Open signal on ${pair}: ${londonSignal.decision}`);
      lastSignal[pair] = now;
      await sendTelegram(formatLondonMessage(pair, londonSignal));
      return;
    }

    // ── 2. STANDARD MULTI-STRATEGY (15min, runs always) ──
    const candles15 = await fetchCandles(pair, "15min", 60);
    if (!candles15 || candles15.length < 60) return;

    const data = analyzeCandles15m(candles15);
    if (data.signal === "NEUTRAL") return;

    const analysis = await analyzeWithClaude(pair, data);
    if (analysis.decision === "WAIT" || analysis.confidence < 55) return;

    lastSignal[pair] = now;
    await sendTelegram(formatStandardMessage(pair, data, analysis));
    console.log(`✅ Standard signal sent for ${pair}: ${analysis.decision}`);

  } catch (err) {
    console.error(`❌ Error scanning ${pair}:`, err.message);
  }
}

// ─── MAIN LOOP ────────────────────────────────────────────────────────────────
async function runBot() {
  console.log("🚀 ClawBot v2 started — monitoring", PAIRS.length, "pairs");
  console.log("📊 Strategies: London Open + EMA/RSI/MACD/Bollinger Bands");

  await sendTelegram(
    `🤖 <b>ClawBot v2 is now LIVE</b>\n\n` +
    `📊 <b>Active Strategies:</b>\n` +
    `├ 🔥 London Open (8:00 AM)\n` +
    `├ 📈 EMA 20/50 Crossover\n` +
    `├ 📉 RSI Overbought/Oversold\n` +
    `├ 📊 MACD Crossover\n` +
    `└ 📏 Bollinger Band Bounce\n\n` +
    `💱 <b>Pairs:</b> ${PAIRS.length} pairs monitored\n` +
    `⏱ <b>Scan interval:</b> Every 60 seconds`
  );

  // Initial scan
  for (const pair of PAIRS) {
    await scanPair(pair);
    await new Promise(r => setTimeout(r, 1200));
  }

  // Recurring scan
  setInterval(async () => {
    console.log(`\n⏰ Scanning — ${new Date().toISOString()}`);
    for (const pair of PAIRS) {
      await scanPair(pair);
      await new Promise(r => setTimeout(r, 1200));
    }
  }, CONFIG.CHECK_INTERVAL_MS);
}

runBot();
