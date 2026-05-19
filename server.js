const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.json());

// ─── CONFIG (fill these in) ───────────────────────────────────────────────────
const CONFIG = {
  CLAUDE_API_KEY: process.env.CLAUDE_API_KEY,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
  PORT: process.env.PORT || 3000,
};

// ─── TELEGRAM NOTIFICATION ────────────────────────────────────────────────────
async function sendTelegram(message) {
  try {
    await axios.post(
      `https://api.telegram.org/bot${CONFIG.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        chat_id: CONFIG.TELEGRAM_CHAT_ID,
        text: message,
        parse_mode: "HTML",
      }
    );
  } catch (err) {
    console.error("Telegram error:", err.message);
  }
}

// ─── CLAUDE AI ANALYSIS ───────────────────────────────────────────────────────
async function analyzeWithClaude(marketData) {
  const prompt = `
You are an expert forex/gold trader. Analyze this live market signal and give a clear trading decision.

LIVE MARKET DATA:
- Pair: ${marketData.pair}
- Timeframe: ${marketData.timeframe}
- Current Price: ${marketData.price}
- Signal Type: ${marketData.signal}
- RSI: ${marketData.rsi ?? "N/A"}
- MACD: ${marketData.macd ?? "N/A"}
- EMA 20: ${marketData.ema20 ?? "N/A"}
- EMA 50: ${marketData.ema50 ?? "N/A"}
- Bollinger Upper: ${marketData.bb_upper ?? "N/A"}
- Bollinger Lower: ${marketData.bb_lower ?? "N/A"}
- ATR: ${marketData.atr ?? "N/A"}
- Volume: ${marketData.volume ?? "N/A"}
- Session: ${marketData.session ?? "Unknown"}

Respond ONLY in this exact JSON format:
{
  "decision": "BUY" | "SELL" | "WAIT",
  "confidence": 1-100,
  "entry": <price>,
  "stop_loss": <price>,
  "take_profit_1": <price>,
  "take_profit_2": <price>,
  "take_profit_3": <price>,
  "risk_reward": "<ratio like 1:2.5>",
  "reasoning": "<2-3 sentence explanation>",
  "strategy": "<which strategy triggered this: EMA/RSI/MACD/BB/etc>"
}
`;

  const response = await axios.post(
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

  const text = response.data.content[0].text;
  const clean = text.replace(/```json|```/g, "").trim();
  return JSON.parse(clean);
}

// ─── FORMAT TELEGRAM MESSAGE ──────────────────────────────────────────────────
function formatSignalMessage(data, analysis) {
  const emoji =
    analysis.decision === "BUY"
      ? "🟢"
      : analysis.decision === "SELL"
      ? "🔴"
      : "⏸️";
  const confidence_bar = "█".repeat(Math.floor(analysis.confidence / 10)) +
    "░".repeat(10 - Math.floor(analysis.confidence / 10));

  return `
${emoji} <b>${analysis.decision} SIGNAL — ${data.pair}</b>
━━━━━━━━━━━━━━━━━━━━
📊 <b>Timeframe:</b> ${data.timeframe}
💹 <b>Price:</b> ${data.price}
🎯 <b>Strategy:</b> ${analysis.strategy}

📈 <b>TRADE LEVELS</b>
├ Entry:    <code>${analysis.entry}</code>
├ SL:       <code>${analysis.stop_loss}</code>
├ TP1:      <code>${analysis.take_profit_1}</code>
├ TP2:      <code>${analysis.take_profit_2}</code>
└ TP3:      <code>${analysis.take_profit_3}</code>

⚖️ <b>Risk/Reward:</b> ${analysis.risk_reward}
🧠 <b>Confidence:</b> ${analysis.confidence}% [${confidence_bar}]

💬 <i>${analysis.reasoning}</i>
━━━━━━━━━━━━━━━━━━━━
🤖 ClawBot AI — Powered by Claude
  `.trim();
}

// ─── WEBHOOK ENDPOINT (TradingView sends here) ────────────────────────────────
app.post("/webhook", async (req, res) => {
  console.log("📡 Signal received:", JSON.stringify(req.body, null, 2));

  try {
    const marketData = req.body;

    // Validate minimum required fields
    if (!marketData.pair || !marketData.price) {
      return res.status(400).json({ error: "Missing pair or price" });
    }

    // Send "analyzing" message immediately
    await sendTelegram(
      `📡 <b>Signal received for ${marketData.pair}</b>\n⏳ Claude is analyzing...`
    );

    // Analyze with Claude
    const analysis = await analyzeWithClaude(marketData);

    // Only send trade signals (skip WAIT if confidence too low)
    if (analysis.decision === "WAIT" || analysis.confidence < 55) {
      await sendTelegram(
        `⏸️ <b>${marketData.pair}</b> — Skipped\n📊 Confidence too low (${analysis.confidence}%) or no clear setup.\n💬 <i>${analysis.reasoning}</i>`
      );
      return res.json({ status: "skipped", analysis });
    }

    // Send full signal
    const message = formatSignalMessage(marketData, analysis);
    await sendTelegram(message);

    console.log("✅ Signal sent:", analysis.decision, analysis.confidence + "%");
    res.json({ status: "success", analysis });
  } catch (err) {
    console.error("❌ Error:", err.message);
    await sendTelegram(`❌ <b>Bot Error:</b> ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    status: "🟢 ClawBot is running",
    time: new Date().toISOString(),
    version: "1.0.0",
  });
});

app.listen(CONFIG.PORT, () => {
  console.log(`🚀 ClawBot server running on port ${CONFIG.PORT}`);
});
