const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const WebSocket = require('ws');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// ============================================================
// PATTERN MEMORY — ذاكرة الأنماط التراكمية
// ============================================================
let patternMemory = {
  successPatterns: [],
  failurePatterns: [],
  blacklistedDevs: [],
  tokenHistory: []
};

// ============================================================
// MARKET CONTEXT — حالة السوق العامة
// ============================================================
let marketContext = {
  totalNewTokens1h: 0,
  avgSurvivalRate: 0,
  hotness: 'NORMAL', // COLD / NORMAL / HOT / VERY_HOT
  lastUpdate: null
};

// ============================================================
// DISCOVERED TOKENS — التوكنات المكتشفة
// ============================================================
let discoveredTokens = [];
let processedAddrs = new Set();

// ============================================================
// SHARIA ENGINE
// ============================================================
const BANNED_WORDS = [
  'casino','bet','gambling','lottery','porn','adult','alcohol',
  'riba','loan','credit','interest','nude','drug','weed','meth',
  'haram','jackpot','poker','slot','baccarat','nsfw','xxx','sex',
  'erotic','drunk','whiskey','vodka','pig','ape','naked'
];

function calcShariaScore(name, desc) {
  let score = 0;
  const txt = (name + ' ' + (desc || '')).toLowerCase();
  for (const k of BANNED_WORDS) {
    if (txt.includes(k)) score += 35;
  }
  if (/18[+x]|x18/.test(txt)) score += 40;
  return Math.min(score, 100);
}

// ============================================================
// INTELLIGENCE ENGINES
// ============================================================
function runIntelligenceEngines(pair) {
  const now = Date.now();
  const liqUSD = parseFloat(pair.liquidity?.usd || 0);
  const vol24h = parseFloat(pair.volume?.h24 || 0);
  const vol1h = parseFloat(pair.volume?.h1 || 0);
  const vol5m = parseFloat(pair.volume?.m5 || 0);
  const pc5m = parseFloat(pair.priceChange?.m5 || 0);
  const pc1h = parseFloat(pair.priceChange?.h1 || 0);
  const buys1h = pair.txns?.h1?.buys || 0;
  const sells1h = pair.txns?.h1?.sells || 0;
  const buys5m = pair.txns?.m5?.buys || 0;
  const sells5m = pair.txns?.m5?.sells || 0;
  const ageMin = pair.pairCreatedAt
    ? Math.floor((now - Number(pair.pairCreatedAt)) / 60000)
    : 999;

  // LIQUIDITY ENGINE
  const liqScore = liqUSD > 0
    ? Math.min(Math.round((liqUSD / 50000) * 100), 98)
    : Math.min(Math.round((vol1h / 10000) * 50), 60);

  const liqGrowing = pc1h > 0 && vol1h > vol24h / 24;

  // SELLABILITY ENGINE
  const sellable = sells1h > 0 || sells5m > 0 || vol24h > 1000;
  const buyRatio = (buys1h + buys5m) / Math.max(buys1h + sells1h + buys5m + sells5m, 1);

  // WALLET GROWTH ENGINE
  const walletScore = Math.min(
    Math.round(buyRatio * 60 + (pc1h > 0 ? Math.min(pc1h * 0.5, 20) : 0) + (buys5m > 10 ? 15 : 0)),
    98
  );

  // ACCELERATION ENGINE
  const vol5mRatio = vol1h > 0 ? (vol5m / (vol1h / 12)) : 0;
  const accelScore = Math.min(
    Math.round(vol5mRatio * 40 + Math.abs(pc5m) * 1.5 + 20),
    98
  );

  // WHALE ENGINE
  const whaleScore = Math.min(
    Math.round((vol5m / Math.max(liqUSD, 1000)) * 200 + (buys5m > 20 ? 20 : 0)),
    98
  );

  // DISTRIBUTION ENGINE
  const distScore = liqUSD > 100000 ? 90
    : liqUSD > 30000 ? 75
    : liqUSD > 10000 ? 60
    : buys1h > 100 ? 55
    : 35;

  // SHARIA ENGINE
  const name = pair.baseToken?.symbol || '';
  const desc = pair.baseToken?.name || '';
  const shariaRisk = calcShariaScore(name, desc);
  const shariaStatus = shariaRisk <= 20 ? 'PASS' : shariaRisk <= 50 ? 'REVIEW' : 'REJECT';

  // PRE-EXPLOSION PATTERN
  const preExplosion = walletScore > 65 && accelScore > 60 && liqScore > 40 && pc5m > 3 && buyRatio > 0.55;

  // PATTERN MATCHING — مقارنة مع الأنماط الناجحة السابقة
  let patternMatch = 0;
  if (patternMemory.successPatterns.length > 0) {
    const fingerprint = { liqScore, walletScore, accelScore, whaleScore, distScore, ageMin };
    patternMatch = calcPatternSimilarity(fingerprint, patternMemory.successPatterns);
  }

  // BLACKLIST CHECK
  const tokenAddr = pair.baseToken?.address || '';
  const isBlacklisted = patternMemory.blacklistedDevs.some(dev =>
    tokenAddr.toLowerCase().includes(dev.toLowerCase())
  );

  // MASTER OPPORTUNITY SCORE
  let opp = 0;
  if (sellable && shariaStatus !== 'REJECT' && !isBlacklisted) {
    const ageBonus = ageMin < 5 ? 20 : ageMin < 10 ? 15 : ageMin < 20 ? 10 : ageMin < 30 ? 5 : 0;
    const patternBonus = Math.round(patternMatch * 15);
    const contextBonus = marketContext.hotness === 'VERY_HOT' ? 5
      : marketContext.hotness === 'HOT' ? 3
      : marketContext.hotness === 'COLD' ? -10 : 0;

    opp = Math.round(
      liqScore * 0.15 +
      walletScore * 0.2 +
      accelScore * 0.25 +
      whaleScore * 0.1 +
      distScore * 0.1 +
      ageBonus +
      patternBonus +
      contextBonus
    );
    opp = Math.min(Math.max(opp, 0), 99);
  }

  // CONFIDENCE EXPLANATION
  const reasons = [];
  if (walletScore > 70) reasons.push(`✅ نمو المحافظ ممتاز (${walletScore})`);
  if (accelScore > 70) reasons.push(`✅ تسارع الحجم ممتاز (${accelScore})`);
  if (liqScore > 60) reasons.push(`✅ سيولة جيدة ($${liqUSD.toFixed(0)})`);
  if (whaleScore > 60) reasons.push(`✅ نشاط حيتان (${whaleScore})`);
  if (preExplosion) reasons.push(`🚀 نمط ما قبل الانفجار مكتشف`);
  if (patternMatch > 0.6) reasons.push(`🧠 يشبه ${(patternMatch * 100).toFixed(0)}% من الأنماط الناجحة`);
  if (walletScore < 40) reasons.push(`⚠️ نمو محافظ ضعيف`);
  if (accelScore < 40) reasons.push(`⚠️ تسارع ضعيف`);
  if (!sellable) reasons.push(`❌ مشكلة في قابلية البيع`);
  if (isBlacklisted) reasons.push(`❌ مطور في القائمة السوداء`);

  return {
    engines: {
      liq: liqScore,
      wallet: walletScore,
      accel: accelScore,
      whale: whaleScore,
      dist: distScore,
      sell: sellable,
      liqGrowing
    },
    sharia: { score: shariaRisk, status: shariaStatus },
    opp,
    preExplosion,
    patternMatch: Math.round(patternMatch * 100),
    isBlacklisted,
    ageMin,
    reasons,
    buyRatio: Math.round(buyRatio * 100)
  };
}

// ============================================================
// PATTERN SIMILARITY
// ============================================================
function calcPatternSimilarity(current, patterns) {
  if (patterns.length === 0) return 0;
  const recent = patterns.slice(-50);
  let totalSim = 0;
  for (const p of recent) {
    const sim = 1 - (
      Math.abs(current.liqScore - p.liqScore) / 100 * 0.2 +
      Math.abs(current.walletScore - p.walletScore) / 100 * 0.25 +
      Math.abs(current.accelScore - p.accelScore) / 100 * 0.25 +
      Math.abs(current.whaleScore - p.whaleScore) / 100 * 0.15 +
      Math.abs(current.ageMin - p.ageMin) / 60 * 0.15
    );
    totalSim += Math.max(sim, 0);
  }
  return totalSim / recent.length;
}

// ============================================================
// PROCESS PAIRS
// ============================================================
function processPairs(pairs, source) {
  const now = Date.now();
  let newCount = 0;

  for (const pair of pairs) {
    const addr = pair.pairAddress || pair.baseToken?.address;
    if (!addr || processedAddrs.has(addr)) continue;
    if (pair.chainId !== 'solana') continue;

    processedAddrs.add(addr);
    pair.source = source;

    const intel = runIntelligenceEngines(pair);

    // رفض المخالفات الشرعية
    if (intel.sharia.status === 'REJECT') {
      console.log(`🕌 REJECT: ${pair.baseToken?.symbol} (شريعة ${intel.sharia.score})`);
      continue;
    }

    const token = {
      id: addr.slice(0, 8),
      name: pair.baseToken?.symbol || 'UNKNOWN',
      fullName: pair.baseToken?.name || '',
      addr,
      pairAddr: pair.pairAddress,
      source,
      dexId: pair.dexId,
      priceUsd: parseFloat(pair.priceUsd || 0),
      liqUSD: parseFloat(pair.liquidity?.usd || 0),
      vol24h: parseFloat(pair.volume?.h24 || 0),
      vol1h: parseFloat(pair.volume?.h1 || 0),
      vol5m: parseFloat(pair.volume?.m5 || 0),
      pc5m: parseFloat(pair.priceChange?.m5 || 0),
      pc1h: parseFloat(pair.priceChange?.h1 || 0),
      buys1h: pair.txns?.h1?.buys || 0,
      sells1h: pair.txns?.h1?.sells || 0,
      pairCreatedAt: pair.pairCreatedAt,
      intel,
      opp: intel.opp,
      discoveredAt: now
    };

    discoveredTokens.unshift(token);
    newCount++;

    if (intel.opp >= 65) {
      console.log(`🚀 HIGH OPP: ${token.name} | Score: ${intel.opp} | Age: ${intel.ageMin}m | ${intel.reasons[0] || ''}`);
    }
  }

  // احتفظ بآخر 500 توكن فقط
  if (discoveredTokens.length > 500) {
    discoveredTokens = discoveredTokens.slice(0, 500);
  }

  return newCount;
}

// ============================================================
// PUMPPORTAL WEBSOCKET — أسرع مصدر
// ============================================================
function connectPumpPortal() {
  try {
    const ws = new WebSocket('wss://pumpportal.fun/api/data');

    ws.on('open', () => {
      console.log('✅ PumpPortal WebSocket متصل');
      // الاشتراك في التوكنات الجديدة
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      // الاشتراك في الصفقات
      ws.send(JSON.stringify({ method: 'subscribeTokenTrade' }));
    });

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.mint && msg.name) {
          // توكن جديد من Pump.fun — تحليل فوري
          const now = Date.now();
          const fakePair = {
            chainId: 'solana',
            pairAddress: msg.mint,
            baseToken: { address: msg.mint, symbol: msg.symbol || msg.name?.slice(0,10), name: msg.name },
            priceUsd: String(msg.solAmount ? msg.solAmount / 1e9 * 150 / 1000000000 : 0),
            liquidity: { usd: msg.vSolInBondingCurve ? msg.vSolInBondingCurve / 1e9 * 150 : 0 },
            volume: { h24: 0, h1: 0, m5: msg.solAmount ? msg.solAmount / 1e9 * 150 : 0 },
            priceChange: { m5: 0, h1: 0, h24: 0 },
            txns: { h1: { buys: 1, sells: 0 }, m5: { buys: 1, sells: 0 } },
            dexId: 'pumpfun',
            pairCreatedAt: now
          };
          processPairs([fakePair], 'pumpportal');
          console.log(`🆕 PUMPPORTAL: ${msg.name} (${msg.symbol})`);
        }
      } catch(e) {}
    });

    ws.on('close', () => {
      console.log('⚠️ PumpPortal انقطع — إعادة الاتصال خلال 5 ثوانٍ');
      setTimeout(connectPumpPortal, 5000);
    });

    ws.on('error', (e) => {
      console.log('❌ PumpPortal خطأ:', e.message);
    });

  } catch(e) {
    console.log('❌ PumpPortal فشل:', e.message);
    setTimeout(connectPumpPortal, 10000);
  }
}

// ============================================================
// DEXSCREENER POLLING — مصدر ثانوي
// ============================================================
async function pollDexScreener() {
  try {
    const [r1, r2] = await Promise.allSettled([
      fetch('https://api.dexscreener.com/token-profiles/latest/v1', {
        headers: { 'Accept': 'application/json' }
      }),
      fetch('https://api.dexscreener.com/token-boosts/latest/v1', {
        headers: { 'Accept': 'application/json' }
      })
    ]);

    let addrs = [];

    if (r1.status === 'fulfilled' && r1.value.ok) {
      const profiles = await r1.value.json();
      if (Array.isArray(profiles)) {
        profiles.filter(t => t.chainId === 'solana').slice(0, 20).forEach(t => addrs.push(t.tokenAddress));
      }
    }

    if (r2.status === 'fulfilled' && r2.value.ok) {
      const boosts = await r2.value.json();
      if (Array.isArray(boosts)) {
        boosts.filter(t => t.chainId === 'solana').slice(0, 15).forEach(t => {
          if (!addrs.includes(t.tokenAddress)) addrs.push(t.tokenAddress);
        });
      }
    }

    if (addrs.length > 0) {
      const chunks = [];
      for (let i = 0; i < addrs.length; i += 10) chunks.push(addrs.slice(i, i + 10));

      for (const chunk of chunks) {
        try {
          const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${chunk.join(',')}`, {
            headers: { 'Accept': 'application/json' }
          });
          if (r.ok) {
            const d = await r.json();
            if (d.pairs) {
              const count = processPairs(d.pairs, 'dexscreener');
              if (count > 0) console.log(`📊 DexScreener: +${count} توكن جديد`);
            }
          }
        } catch(e) {}
      }
    }

    updateMarketContext();
  } catch(e) {
    console.log('❌ DexScreener خطأ:', e.message);
  }
}

// ============================================================
// UPDATE PRICES للتوكنات في الصفقات
// ============================================================
async function updateTokenPrice(addr) {
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addr}`, {
      headers: { 'Accept': 'application/json' }
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (d.pairs && d.pairs.length > 0) {
      const pair = d.pairs.sort((a,b) => parseFloat(b.liquidity?.usd||0) - parseFloat(a.liquidity?.usd||0))[0];
      return {
        priceUsd: parseFloat(pair.priceUsd || 0),
        liqUSD: parseFloat(pair.liquidity?.usd || 0),
        vol5m: parseFloat(pair.volume?.m5 || 0),
        pc5m: parseFloat(pair.priceChange?.m5 || 0),
        pc1h: parseFloat(pair.priceChange?.h1 || 0),
        buys5m: pair.txns?.m5?.buys || 0,
        sells5m: pair.txns?.m5?.sells || 0
      };
    }
  } catch(e) {}
  return null;
}

// ============================================================
// MARKET CONTEXT ENGINE
// ============================================================
function updateMarketContext() {
  const last1h = discoveredTokens.filter(t => Date.now() - t.discoveredAt < 3600000);
  marketContext.totalNewTokens1h = last1h.length;

  if (last1h.length > 100) marketContext.hotness = 'VERY_HOT';
  else if (last1h.length > 50) marketContext.hotness = 'HOT';
  else if (last1h.length > 20) marketContext.hotness = 'NORMAL';
  else marketContext.hotness = 'COLD';

  marketContext.lastUpdate = new Date().toISOString();
}

// ============================================================
// PATTERN MEMORY — حفظ نتائج الصفقات
// ============================================================
function saveTradeResult(token, result) {
  const fingerprint = {
    liqScore: token.intel?.engines?.liq || 0,
    walletScore: token.intel?.engines?.wallet || 0,
    accelScore: token.intel?.engines?.accel || 0,
    whaleScore: token.intel?.engines?.whale || 0,
    distScore: token.intel?.engines?.dist || 0,
    ageMin: token.intel?.ageMin || 0,
    opp: token.opp,
    result: result.profit,
    resultPct: result.profitPct,
    timestamp: Date.now()
  };

  if (result.profit > 0) {
    patternMemory.successPatterns.push(fingerprint);
    if (patternMemory.successPatterns.length > 200) patternMemory.successPatterns.shift();
  } else {
    patternMemory.failurePatterns.push(fingerprint);
    if (patternMemory.failurePatterns.length > 200) patternMemory.failurePatterns.shift();
  }

  patternMemory.tokenHistory.push({
    name: token.name,
    addr: token.addr,
    ...fingerprint
  });
  if (patternMemory.tokenHistory.length > 1000) patternMemory.tokenHistory.shift();
}

// ============================================================
// TELEGRAM NOTIFICATIONS
// ============================================================
async function sendTelegram(botToken, chatId, text) {
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
    });
  } catch(e) {}
}

// ============================================================
// API ENDPOINTS
// ============================================================

// Health check
app.get('/', (req, res) => {
  res.json({
    status: 'Solana Radar X Server OK',
    version: '3.0',
    tokens: discoveredTokens.length,
    market: marketContext,
    patterns: {
      success: patternMemory.successPatterns.length,
      failure: patternMemory.failurePatterns.length,
      history: patternMemory.tokenHistory.length
    },
    time: new Date().toISOString()
  });
});

// أحدث التوكنات
app.get('/tokens', (req, res) => {
  const maxAge = parseInt(req.query.maxAge || '60');
  const minOpp = parseInt(req.query.minOpp || '0');
  const now = Date.now();

  const filtered = discoveredTokens.filter(t => {
    const ageMin = t.intel?.ageMin || 999;
    return ageMin <= maxAge && t.opp >= minOpp && t.intel?.sharia?.status !== 'REJECT';
  }).slice(0, 60);

  res.json({ tokens: filtered, count: filtered.length, market: marketContext });
});

// سعر توكن محدد
app.get('/price/:addr', async (req, res) => {
  const data = await updateTokenPrice(req.params.addr);
  res.json(data || { error: 'not found' });
});

// حفظ نتيجة صفقة
app.post('/trade-result', (req, res) => {
  const { token, result } = req.body;
  if (token && result) saveTradeResult(token, result);
  res.json({ ok: true });
});

// إضافة مطور للقائمة السوداء
app.post('/blacklist', (req, res) => {
  const { addr, reason } = req.body;
  if (addr && !patternMemory.blacklistedDevs.includes(addr)) {
    patternMemory.blacklistedDevs.push(addr);
    console.log(`🚫 Blacklist: ${addr} — ${reason}`);
  }
  res.json({ ok: true, total: patternMemory.blacklistedDevs.length });
});

// إرسال Telegram
app.post('/tg', async (req, res) => {
  const { token, chat_id, text } = req.body;
  await sendTelegram(token, chat_id, text);
  res.json({ ok: true });
});

// إحصاءات الأداء
app.get('/stats', (req, res) => {
  res.json({
    discoveredTotal: discoveredTokens.length,
    successPatterns: patternMemory.successPatterns.length,
    failurePatterns: patternMemory.failurePatterns.length,
    blacklisted: patternMemory.blacklistedDevs.length,
    market: marketContext,
    topOpportunities: discoveredTokens
      .filter(t => t.opp >= 65)
      .slice(0, 10)
      .map(t => ({ name: t.name, opp: t.opp, age: t.intel?.ageMin, source: t.source }))
  });
});

// ============================================================
// START SERVER
// ============================================================
app.listen(PORT, () => {
  console.log(`🚀 Solana Radar X Server يعمل على port ${PORT}`);
  console.log(`📡 جاري الاتصال بمصادر البيانات...`);

  // ابدأ PumpPortal WebSocket
  connectPumpPortal();

  // ابدأ DexScreener polling كل 20 ثانية
  pollDexScreener();
  setInterval(pollDexScreener, 20000);

  // تحديث السياق كل دقيقة
  setInterval(updateMarketContext, 60000);
});

// ============================================================
// KEEP ALIVE — منع Render من النوم
// ============================================================
function keepAlive() {
  const url = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  fetch(`${url}/`)
    .then(() => console.log('💓 Keep-alive ping'))
    .catch(e => console.log('⚠️ Keep-alive failed:', e.message));
}

// ping كل 14 دقيقة
setInterval(keepAlive, 14 * 60 * 1000);
