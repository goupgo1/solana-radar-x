const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const WebSocket = require('ws');
const mongoose = require('mongoose');

const app = express();
app.use(cors());
app.use(express.json());
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;

// ============================================================
// MONGOOSE SCHEMAS
// ============================================================

// توكن مكتشف
const TokenSchema = new mongoose.Schema({
  addr: { type: String, unique: true },
  name: String,
  fullName: String,
  source: String,
  discoveredAt: { type: Date, default: Date.now },
  ageAtDiscovery: Number,
  liqSOL: Number,
  liqUSD: Number,
  priceUsd: Number,
  marketCap: Number,
  shariaScore: Number,
  shariaStatus: String,
  opp: Number,
  timeline: [{ time: Date, event: String, data: mongoose.Schema.Types.Mixed }],
  finalState: String, // EXPLODED / DEAD / RUG / HONEYPOT / UNKNOWN
  peakPrice: Number,
  peakPriceTime: Date,
  peakMultiplier: Number,
});

// صفقة
const TradeSchema = new mongoose.Schema({
  tradeId: { type: String, unique: true },
  tokenAddr: String,
  tokenName: String,
  source: String,
  entryPrice: Number,
  currentPrice: Number,
  capital: Number,
  qty: Number,
  remainingQty: Number,
  status: { type: String, default: 'OPEN' },
  capitalProtected: { type: Boolean, default: false },
  entryAge: Number,
  opp: Number,
  entryTime: { type: Date, default: Date.now },
  exitTime: Date,
  finalPnL: Number,
  finalPnLPct: Number,
  exitReason: String,
  discoveryTime: Date,
  entryDelay: Number, // ثوانٍ بين الاكتشاف والدخول
  entryReasons: [String],
  timeline: [{ time: Date, event: String, data: mongoose.Schema.Types.Mixed }],
  // AI Self Review
  aiSelfReview: String,
  aiLessons: String,
  wouldEnterAgain: Boolean,
  // Behavior Report
  highestPnLPct: Number,
  lowestPnLPct: Number,
  timeToHighest: Number,
  timeToLowest: Number,
  maxLiqUSD: Number,
  maxBuyers: Number,
});

// توكن مُفوَّت (Missed Opportunity)
const MissedSchema = new mongoose.Schema({
  addr: String,
  name: String,
  missedAt: { type: Date, default: Date.now },
  reason: String, // FILTER_SHARIA / FILTER_AGE / LOW_CONFIDENCE / NOT_SEEN / BUG
  filterDetails: String,
  peakMultiplier: Number,
  opp: Number,
});

// إحصاءات الفلاتر
const FilterStatsSchema = new mongoose.Schema({
  filterName: String,
  tokenAddr: String,
  tokenName: String,
  rejectedAt: { type: Date, default: Date.now },
  reason: String,
  outcome: String, // RUG / EXPLODED / DEAD / UNKNOWN
});

// Pattern Memory
const PatternSchema = new mongoose.Schema({
  type: String, // SUCCESS / FAILURE
  liqScore: Number,
  walletScore: Number,
  accelScore: Number,
  whaleScore: Number,
  ageMin: Number,
  opp: Number,
  profit: Number,
  profitPct: Number,
  createdAt: { type: Date, default: Date.now },
});

const Token = mongoose.model('Token', TokenSchema);
const Trade = mongoose.model('Trade', TradeSchema);
const Missed = mongoose.model('Missed', MissedSchema);
const FilterStat = mongoose.model('FilterStat', FilterStatsSchema);
const Pattern = mongoose.model('Pattern', PatternSchema);

// ============================================================
// CONNECT MONGODB
// ============================================================
async function connectDB() {
  if (!MONGO_URI) {
    console.log('⚠️ MONGO_URI غير موجود — يعمل بدون قاعدة بيانات');
    return;
  }
  try {
    await mongoose.connect(MONGO_URI);
    console.log('✅ MongoDB متصل');
  } catch(e) {
    console.log('❌ MongoDB خطأ:', e.message);
    setTimeout(connectDB, 5000);
  }
}

// ============================================================
// SHARIA ENGINE
// ============================================================
const BANNED = ['casino','bet','gambling','lottery','porn','adult','alcohol','riba','loan','credit','interest','nude','drug','weed','meth','haram','jackpot','poker','slot','baccarat','nsfw','xxx','sex','erotic','drunk','whiskey','vodka','pig'];

function shariaScore(name, desc) {
  let s = 0;
  const txt = (name+' '+(desc||'')).toLowerCase();
  for (const k of BANNED) if (txt.includes(k)) s += 35;
  if (/18[+x]|x18/.test(txt)) s += 40;
  return Math.min(s, 100);
}

// ============================================================
// MEMORY (للأداء السريع)
// ============================================================
let recentTokens = [];
let marketContext = { hotness: 'NORMAL', totalNewTokens1h: 0 };

// ============================================================
// PUMPPORTAL WEBSOCKET
// ============================================================
let wsReconnects = 0;

function connectPumpPortal() {
  try {
    const ws = new WebSocket('wss://pumpportal.fun/api/data');

    ws.on('open', () => {
      console.log('✅ PumpPortal WebSocket متصل');
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      ws.send(JSON.stringify({ method: 'subscribeTokenTrade' }));
      wsReconnects = 0;
    });

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        await handlePumpMessage(msg);
      } catch(e) {}
    });

    ws.on('close', () => {
      wsReconnects++;
      const delay = Math.min(wsReconnects * 2000, 15000);
      console.log(`⚠️ PumpPortal انقطع — إعادة الاتصال بعد ${delay/1000}ث`);
      setTimeout(connectPumpPortal, delay);
    });

    ws.on('error', (e) => {
      console.log('❌ PumpPortal خطأ:', e.message);
    });

  } catch(e) {
    console.log('❌ PumpPortal فشل:', e.message);
    setTimeout(connectPumpPortal, 10000);
  }
}

async function handlePumpMessage(msg) {
  // توكن جديد
  if (msg.txType === 'create' || (msg.mint && msg.name && !msg.txType)) {
    await handleNewToken(msg);
  }
  // صفقة على توكن موجود
  else if (msg.mint && (msg.txType === 'buy' || msg.txType === 'sell' || msg.solAmount)) {
    await handleTokenTrade(msg);
  }
}

async function handleNewToken(msg) {
  const mint = msg.mint;
  if (!mint) return;

  const name = msg.symbol || msg.name?.slice(0,12) || 'UNKNOWN';
  const fullName = msg.name || name;
  const ss = shariaScore(name, fullName);
  const sStatus = ss <= 20 ? 'PASS' : ss <= 50 ? 'REVIEW' : 'REJECT';
  const now = new Date();
  const liqSOL = (msg.vSolInBondingCurve || 0) / 1e9;

  console.log(`🆕 ${name} | شريعة: ${sStatus} | سيولة: ${liqSOL.toFixed(2)} SOL`);

  // حفظ في MongoDB
  try {
    await Token.findOneAndUpdate(
      { addr: mint },
      {
        addr: mint, name, fullName,
        source: 'pumpportal',
        discoveredAt: now,
        ageAtDiscovery: 0,
        liqSOL, liqUSD: liqSOL * 155,
        priceUsd: msg.marketCapSol ? (msg.marketCapSol * 155) / 1e9 : 0,
        marketCap: msg.marketCapSol ? msg.marketCapSol * 155 : 0,
        shariaScore: ss, shariaStatus: sStatus,
        opp: 0,
        timeline: [{ time: now, event: 'DISCOVERED', data: { source: 'pumpportal', liqSOL, ss } }]
      },
      { upsert: true, new: true }
    );
  } catch(e) {}

  // حفظ في الذاكرة
  recentTokens.unshift({ addr: mint, name, fullName, source: 'pumpportal', liqSOL, liqUSD: liqSOL*155, shariaScore: ss, shariaStatus: sStatus, discoveredAt: now, opp: 0, totalTxns: 1, buys5m: 1, sells5m: 0, buyRatio: 100, priceUsd: 0 });
  if (recentTokens.length > 200) recentTokens.pop();

  // حفظ رفض الشريعة
  if (sStatus === 'REJECT') {
    try {
      await FilterStat.create({ filterName: 'SHARIA', tokenAddr: mint, tokenName: name, reason: `درجة ${ss}/100`, outcome: 'UNKNOWN' });
    } catch(e) {}
  }
}

async function handleTokenTrade(msg) {
  const mint = msg.mint;
  if (!mint) return;

  const isBuy = msg.txType === 'buy' || (!msg.txType?.includes?.('sell') && msg.solAmount > 0);
  const solAmt = (msg.solAmount || 0) / 1e9;
  const newPrice = msg.marketCapSol ? (msg.marketCapSol * 155) / 1e9 : 0;
  const newLiqSOL = msg.vSolInBondingCurve ? msg.vSolInBondingCurve / 1e9 : 0;

  // تحديث الذاكرة
  const token = recentTokens.find(t => t.addr === mint);
  if (token) {
    if (isBuy) token.buys5m = (token.buys5m||0)+1;
    else token.sells5m = (token.sells5m||0)+1;
    token.totalTxns = (token.totalTxns||0)+1;
    token.buyRatio = Math.round((token.buys5m/token.totalTxns)*100);
    if (newPrice > 0) token.priceUsd = newPrice;
    if (newLiqSOL > 0) { token.liqSOL = newLiqSOL; token.liqUSD = newLiqSOL*155; }

    // تحديث opp
    const ageMin = Math.floor((Date.now() - new Date(token.discoveredAt).getTime()) / 60000);
    const buyRatio = token.buyRatio/100;
    const liqScore = Math.min(token.liqSOL*10, 50);
    const buyScore = buyRatio*30;
    const ageBonus = ageMin<2?20:ageMin<5?15:ageMin<10?10:ageMin<20?5:0;
    const actScore = Math.min(token.totalTxns*2, 15);
    token.opp = Math.min(Math.round(liqScore+buyScore+ageBonus+actScore), 99);
    token.ageMin = ageMin;
  }

  // تحديث MongoDB بشكل دوري (كل 10 صفقات)
  if (token && token.totalTxns % 10 === 0) {
    try {
      await Token.findOneAndUpdate({ addr: mint }, {
        $push: { timeline: { time: new Date(), event: isBuy?'BUY':'SELL', data: { solAmt, newPrice, totalTxns: token.totalTxns } } },
        $set: { liqSOL: token.liqSOL, priceUsd: newPrice, opp: token.opp }
      });
    } catch(e) {}
  }
}

// ============================================================
// DEXSCREENER BACKUP
// ============================================================
async function pollDexScreener() {
  try {
    const r = await fetch('https://api.dexscreener.com/token-profiles/latest/v1', { headers: { 'Accept': 'application/json' } });
    if (!r.ok) return;
    const profiles = await r.json();
    if (!Array.isArray(profiles)) return;

    const solAddrs = profiles.filter(t=>t.chainId==='solana').slice(0,20).map(t=>t.tokenAddress);
    if (solAddrs.length === 0) return;

    const r2 = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${solAddrs.join(',')}`, { headers: { 'Accept': 'application/json' } });
    if (!r2.ok) return;
    const d2 = await r2.json();

    for (const pair of (d2.pairs||[]).filter(p=>p.chainId==='solana')) {
      const addr = pair.baseToken?.address;
      if (!addr || recentTokens.find(t=>t.addr===addr)) continue;

      const name = pair.baseToken?.symbol || 'UNKNOWN';
      const ss = shariaScore(name, pair.baseToken?.name||'');
      const sStatus = ss<=20?'PASS':ss<=50?'REVIEW':'REJECT';
      const liqUSD = parseFloat(pair.liquidity?.usd||0);
      const liqSOL = liqUSD / 155;

      recentTokens.unshift({
        addr, name, fullName: pair.baseToken?.name||name,
        source: 'dexscreener', liqSOL, liqUSD,
        shariaScore: ss, shariaStatus: sStatus,
        priceUsd: parseFloat(pair.priceUsd||0),
        vol24h: parseFloat(pair.volume?.h24||0),
        buys5m: pair.txns?.m5?.buys||0,
        sells5m: pair.txns?.m5?.sells||0,
        totalTxns: (pair.txns?.h1?.buys||0)+(pair.txns?.h1?.sells||0),
        buyRatio: 50,
        pc1h: parseFloat(pair.priceChange?.h1||0),
        pc5m: parseFloat(pair.priceChange?.m5||0),
        discoveredAt: new Date(),
        pairCreatedAt: pair.pairCreatedAt,
        opp: 0,
        ageMin: pair.pairCreatedAt ? Math.floor((Date.now()-pair.pairCreatedAt)/60000) : 0
      });
    }
    if (recentTokens.length > 300) recentTokens = recentTokens.slice(0,200);
  } catch(e) {}
}

// ============================================================
// UPDATE MARKET CONTEXT
// ============================================================
function updateMarket() {
  const last1h = recentTokens.filter(t=>Date.now()-new Date(t.discoveredAt).getTime()<3600000);
  marketContext.totalNewTokens1h = last1h.length;
  marketContext.hotness = last1h.length>100?'VERY_HOT':last1h.length>50?'HOT':last1h.length>20?'NORMAL':'COLD';
}

// ============================================================
// KEEP ALIVE
// ============================================================
function keepAlive() {
  const url = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  fetch(`${url}/`).catch(()=>{});
}

// ============================================================
// API ENDPOINTS
// ============================================================

app.get('/', (req, res) => {
  res.json({ status: 'Solana Radar X v2 OK', tokens: recentTokens.length, market: marketContext, time: new Date().toISOString() });
});

// جلب التوكنات للأداة
app.get('/tokens', (req, res) => {
  const maxAge = parseInt(req.query.maxAge||'60');
  const minOpp = parseInt(req.query.minOpp||'0');
  const filtered = recentTokens.filter(t => {
    const age = t.ageMin || 0;
    return age <= maxAge && t.opp >= minOpp && t.shariaStatus !== 'REJECT';
  }).slice(0, 60);
  res.json({ tokens: filtered, count: filtered.length, market: marketContext });
});

// سعر توكن محدد
app.get('/price/:addr', async (req, res) => {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${req.params.addr}`, { headers: { 'Accept': 'application/json' } });
    if (!r.ok) return res.json({});
    const d = await r.json();
    if (!d.pairs?.length) return res.json({});
    const pair = d.pairs.sort((a,b)=>parseFloat(b.liquidity?.usd||0)-parseFloat(a.liquidity?.usd||0))[0];
    res.json({
      priceUsd: parseFloat(pair.priceUsd||0),
      liqUSD: parseFloat(pair.liquidity?.usd||0),
      pc5m: parseFloat(pair.priceChange?.m5||0),
      pc1h: parseFloat(pair.priceChange?.h1||0),
      buys5m: pair.txns?.m5?.buys||0,
      sells5m: pair.txns?.m5?.sells||0
    });
  } catch(e) { res.json({}); }
});

// حفظ صفقة
app.post('/trade/open', async (req, res) => {
  try {
    const t = req.body;
    await Trade.findOneAndUpdate(
      { tradeId: t.tradeId },
      { ...t, entryTime: new Date() },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// تحديث صفقة
app.post('/trade/update', async (req, res) => {
  try {
    const { tradeId, ...data } = req.body;
    await Trade.findOneAndUpdate({ tradeId }, { $set: data });
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false }); }
});

// إغلاق صفقة
app.post('/trade/close', async (req, res) => {
  try {
    const { tradeId, finalPnL, finalPnLPct, exitReason, aiSelfReview, aiLessons, wouldEnterAgain } = req.body;
    await Trade.findOneAndUpdate({ tradeId }, {
      status: 'CLOSED', exitTime: new Date(),
      finalPnL, finalPnLPct, exitReason,
      aiSelfReview, aiLessons, wouldEnterAgain,
      $push: { timeline: { time: new Date(), event: 'CLOSED', data: { finalPnL, exitReason } } }
    });

    // حفظ في Pattern Memory
    const trade = await Trade.findOne({ tradeId });
    if (trade) {
      await Pattern.create({
        type: finalPnL > 0 ? 'SUCCESS' : 'FAILURE',
        opp: trade.opp,
        profit: finalPnL,
        profitPct: finalPnLPct,
        ageMin: trade.entryAge,
      });
    }
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false }); }
});

// حفظ فرصة مفوتة
app.post('/missed', async (req, res) => {
  try {
    await Missed.create(req.body);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false }); }
});

// حفظ رفض فلتر
app.post('/filter-reject', async (req, res) => {
  try {
    await FilterStat.create(req.body);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false }); }
});

// Telegram
app.post('/tg', async (req, res) => {
  try {
    const { token, chat_id, text } = req.body;
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id, text, parse_mode: 'HTML' })
    });
    res.json(await r.json());
  } catch(e) { res.json({ ok: false }); }
});

// ============================================================
// REPORTS ENDPOINTS
// ============================================================

// تقرير الأداء
app.get('/reports/performance', async (req, res) => {
  try {
    const trades = await Trade.find({ status: 'CLOSED' });
    const wins = trades.filter(t=>t.finalPnL>0);
    const losses = trades.filter(t=>t.finalPnL<=0);
    const totalPnL = trades.reduce((a,t)=>a+(t.finalPnL||0),0);
    const avgHold = trades.reduce((a,t)=>{
      if(!t.entryTime||!t.exitTime) return a;
      return a+(new Date(t.exitTime)-new Date(t.entryTime));
    },0) / (trades.length||1);

    res.json({
      total: trades.length, wins: wins.length, losses: losses.length,
      winRate: trades.length>0?((wins.length/trades.length)*100).toFixed(1):0,
      avgProfit: wins.length>0?(wins.reduce((a,t)=>a+(t.finalPnL||0),0)/wins.length).toFixed(2):0,
      avgLoss: losses.length>0?(losses.reduce((a,t)=>a+(t.finalPnL||0),0)/losses.length).toFixed(2):0,
      largestWin: wins.length>0?Math.max(...wins.map(t=>t.finalPnL||0)).toFixed(2):0,
      largestLoss: losses.length>0?Math.min(...losses.map(t=>t.finalPnL||0)).toFixed(2):0,
      totalPnL: totalPnL.toFixed(2),
      avgHoldMinutes: (avgHold/60000).toFixed(0),
      trades: trades.slice(-20)
    });
  } catch(e) { res.json({ error: e.message }); }
});

// تقرير الفلاتر
app.get('/reports/filters', async (req, res) => {
  try {
    const stats = await FilterStat.aggregate([
      { $group: { _id: '$filterName', count: { $sum: 1 }, outcomes: { $push: '$outcome' } } }
    ]);
    res.json({ filters: stats });
  } catch(e) { res.json({ error: e.message }); }
});

// تقرير الفرص المفوتة
app.get('/reports/missed', async (req, res) => {
  try {
    const missed = await Missed.find().sort({ missedAt: -1 }).limit(50);
    res.json({ missed });
  } catch(e) { res.json({ error: e.message }); }
});

// تقرير الأنماط
app.get('/reports/patterns', async (req, res) => {
  try {
    const success = await Pattern.find({ type: 'SUCCESS' }).sort({ createdAt: -1 }).limit(20);
    const failure = await Pattern.find({ type: 'FAILURE' }).sort({ createdAt: -1 }).limit(20);
    res.json({ success, failure });
  } catch(e) { res.json({ error: e.message }); }
});

// تقرير صفقة مفردة (Timeline)
app.get('/reports/trade/:tradeId', async (req, res) => {
  try {
    const trade = await Trade.findOne({ tradeId: req.params.tradeId });
    res.json({ trade });
  } catch(e) { res.json({ error: e.message }); }
});

// جميع الصفقات
app.get('/reports/trades', async (req, res) => {
  try {
    const trades = await Trade.find().sort({ entryTime: -1 }).limit(100);
    res.json({ trades });
  } catch(e) { res.json({ error: e.message }); }
});

// ============================================================
// START
// ============================================================
app.listen(PORT, async () => {
  console.log(`🚀 Solana Radar X Server v2 — port ${PORT}`);
  await connectDB();
  connectPumpPortal();
  pollDexScreener();
  setInterval(pollDexScreener, 30000);
  setInterval(updateMarket, 60000);
  setInterval(keepAlive, 14*60*1000);
  updateMarket();
});
