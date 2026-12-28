// ============================================================
// Race Game Leaderboard API v4.0
// Node.js + Express + MongoDB
// ============================================================

import express from "express";
import { MongoClient } from "mongodb";
import cors from "cors";
import crypto from "crypto";
import rateLimit from "express-rate-limit";

// ---- ENV VALIDATION ----

const REQUIRED_ENV = ["MONGO_URI", "API_SECRET", "ADMIN_KEY", "REWARDED_AD_UNIT"];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`Missing required env: ${key}`);
    process.exit(1);
  }
}

const MONGO_URI        = process.env.MONGO_URI;
const API_SECRET       = process.env.API_SECRET;
const ADMIN_KEY        = process.env.ADMIN_KEY;
const REWARDED_AD_UNIT = process.env.REWARDED_AD_UNIT;
const DB_NAME          = process.env.DB_NAME || "RaceGame";
const PORT             = parseInt(process.env.PORT || "3000", 10);

// ---- CONSTANTS ----

// distanceCap metre, speedCap km/h. En uzun gerçek kayıt 23,5 km (Aralık 2026).
const CAR_PHYSICS = {
  0: { distanceCap: 50000, speedCap: 300, minRunSecs: 3 },
  1: { distanceCap: 50000, speedCap: 300, minRunSecs: 3 },
  2: { distanceCap: 50000, speedCap: 300, minRunSecs: 3 },
  3: { distanceCap: 50000, speedCap: 350, minRunSecs: 3 },
  4: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
  // 10 araçlık güncellemeyle gelen araçlar
  5: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
  6: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
  7: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
  8: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
  9: { distanceCap: 50000, speedCap: 400, minRunSecs: 3 },
};
// Bu mesafenin altındaki koşular dürüstçe 3 saniyeden kısa sürebilir (hemen kaza)
const MIN_DISTANCE_FOR_TIME_CHECK = 100;
const VALID_CAR_IDS = new Set(Object.keys(CAR_PHYSICS).map(Number));

// Oyuncunun cihaz saati ile sunucu saati arasında izin verilen fark (iki yönde)
const MAX_CLOCK_SKEW_SECS = 10 * 60;

// ---- IN-MEMORY STATE ----

const activeAdTokens = new Map();
const seenSignatures = new Map(); // imza -> isteğin zaman penceresinden çıktığı an (ms)

// Süresi dolmuş ad tokenlarını 10 dakikada bir temizle
setInterval(() => {
  const now = Date.now();
  for (const [playerID, data] of activeAdTokens) {
    if (now > data.expiresAt) activeAdTokens.delete(playerID);
  }
}, 10 * 60_000);

// Replay saldırılarına karşı: imza, zaman penceresi kapanana kadar hatırlanır
setInterval(() => {
  const now = Date.now();
  for (const [sig, expiresAt] of seenSignatures) {
    if (now > expiresAt) seenSignatures.delete(sig);
  }
}, 60_000);

// ---- LEADERBOARD CACHE ----

// Level bazlı önbellek: levelID -> { data: [], timestamp: 0 }
const cachedLeaderboards = new Map(); 
const CACHE_TTL_MS    = 30_000;

// İlk 100'ün altından örnek rakipler: levelID -> { promise, timestamp }
const LEADERBOARD_ROWS  = 100;
const cachedRivals      = new Map();
const RIVALS_TTL_MS     = 5 * 60_000;
const RIVAL_MIN_STEP_M  = 150;  // iki örnek arası en az bu kadar metre
const RIVAL_STEP_GROWTH = 1.12; // uzun mesafelerde aralık %12 büyür

// ---- DATABASE ----

const client = new MongoClient(MONGO_URI, {
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 10000,
});

let collection;
let logsCollection;
let countsCollection;
let leaderboardCollections; // güncel + eski sürümlerden kalan skor koleksiyonları

async function initDatabase() {
  await client.connect();
  const db = client.db(DB_NAME);

  collection      = db.collection("Leaderboard");
  logsCollection  = db.collection("RequestLogs");
  countsCollection = db.collection("RequestCounts");
  leaderboardCollections = ["Leaderboard", "Leaderboard OLD", "Leaderboard Old 2"]
    .map((name) => db.collection(name));

  // Yeni level mimarisine uygun indexleme
  await collection.createIndex({ playerID: 1, carID: 1, levelID: 1 }, { unique: true });
  await collection.createIndex({ flagged: 1, distance: -1 });
  await collection.createIndex({ carID: 1, flagged: 1, distance: -1 });

  // RequestLogs: 3 günlük TTL, detaylı istek geçmişi
  await logsCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 3 * 24 * 60 * 60 });
  await logsCollection.createIndex({ type: 1, playerID: 1, createdAt: -1 });

  // RequestCounts: kalıcı, endpoint başına toplam sayaç
  await countsCollection.createIndex({ endpoint: 1 }, { unique: true });

  console.log("Database ready.");
}

// ---- HELPERS ----

async function calcGlobalRank(distance, levelID) {
  const above = await collection.countDocuments({
    levelID: levelID,
    flagged: false,
    distance: { $gt: distance },
  });
  return above + 1;
}

async function getTopScores(levelID) {
  const cache = cachedLeaderboards.get(levelID);
  if (cache && Date.now() - cache.timestamp < CACHE_TTL_MS) return cache.data;

  const data = await collection
    .find({ levelID, flagged: false })
    .sort({ distance: -1 })
    .limit(LEADERBOARD_ROWS)
    .project({ _id: 0, playerID: 1, playerName: 1, carID: 1, distance: 1 })
    .toArray();

  cachedLeaderboards.set(levelID, { data, timestamp: Date.now() });
  return data;
}

// İlk 100'ün altındaki kayıtları mesafe aralıklarına böler, her aralığın en kısa kaydını
// gerçek dünya sırasıyla döndürür (uzundan kısaya). playerID bilerek gönderilmez.
async function findRivalsBelow(topDistance, levelID) {
  const boundaries = [0];
  while (boundaries.at(-1) < topDistance) {
    const last = boundaries.at(-1);
    boundaries.push(Math.min(topDistance, Math.max(last + RIVAL_MIN_STEP_M, Math.round(last * RIVAL_STEP_GROWTH))));
  }
  if (boundaries.length < 2) return [];

  const buckets = await collection.aggregate([
    { $match: { levelID, flagged: false, distance: { $gte: 0, $lt: topDistance } } },
    { $bucket: {
      groupBy: "$distance",
      boundaries,
      output: {
        count:  { $sum: 1 },
        // $min belgeleri alan sırasıyla karşılaştırır: distance ilk alan olmalı
        lowest: { $min: { distance: "$distance", playerName: "$playerName", carID: "$carID" } },
      },
    } },
    { $sort: { _id: -1 } },
  ]).toArray();

  let rank = LEADERBOARD_ROWS;
  return buckets.map(({ count, lowest }) => ({ ...lowest, rank: (rank += count) }));
}

function getRivals(topDistance, levelID) {
  const cache = cachedRivals.get(levelID);
  if (cache && Date.now() - cache.timestamp < RIVALS_TTL_MS) return cache.promise;

  // Aynı anda gelen istekler tek sorguyu paylaşır; hata olursa liste ilk 100 ile gider
  const promise = findRivalsBelow(topDistance, levelID).catch((err) => {
    console.error("[rivals] error:", err);
    cachedRivals.delete(levelID);
    return [];
  });
  cachedRivals.set(levelID, { promise, timestamp: Date.now() });
  return promise;
}

async function isPlayerRateLimited(playerID) {
  const oneMinuteAgo = new Date(Date.now() - 60_000);
  const count = await logsCollection.countDocuments({
    type: "score_submit",
    playerID,
    createdAt: { $gt: oneMinuteAgo },
  });
  return count >= 5;
}

function checkPhysicsViolations(distance, topSpeed, avgSpeed, carID) {
  const violations = [];
  const limits = CAR_PHYSICS[carID];

  if (!limits) return [`Unknown carID: ${carID}`];
  if (distance > limits.distanceCap) violations.push("Distance threshold exceeded");
  if (topSpeed > limits.speedCap)    violations.push("Velocity threshold exceeded");
  if (avgSpeed > topSpeed)           violations.push("Average velocity anomaly detected");

  if (distance > MIN_DISTANCE_FOR_TIME_CHECK) {
    // distance metre, avgSpeed km/h; avgSpeed 0 ise bu mesafe gidilmiş olamaz
    const impliedTimeSecs = avgSpeed > 0 ? (distance / 1000 / avgSpeed) * 3600 : 0;
    if (impliedTimeSecs < limits.minRunSecs) {
      violations.push("Temporal performance anomaly detected");
    }
  }

  return violations;
}

async function handleCheaterTelemetry(playerID, violations) {
  await logsCollection.insertOne({
    type: "suspicious_score",
    playerID,
    violations,
    createdAt: new Date(),
  });

  const recentInfractions = await logsCollection.countDocuments({
    type: "suspicious_score",
    playerID,
    createdAt: { $gt: new Date(Date.now() - 10 * 60_000) },
  });

  if (recentInfractions >= 3) {
    await collection.updateMany({ playerID }, { $set: { flagged: true } });
  }
}

// ---- APP ----

const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "10kb" }));

// ---- RATE LIMITERS ----

const globalLimiter = rateLimit({
  windowMs: 60_000,
  max: 2500,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
});

const scoreLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "Too many requests" }),
});

app.use(globalLimiter);

// ---- REQUEST LOGGING MIDDLEWARE ----

function logRequest(req, res, next) {
  if (req.path === "/ping") return next();

  const startTime = Date.now();

  res.on("finish", () => {
    // Tanınmayan adresler tek ad altında sayılır; adresin içindeki playerID saklanmaz
    const endpoint    = `${req.method} ${req.route?.path || "(unmatched)"}`;
    const durationMs  = Date.now() - startTime;
    const rawPlayerID = req.body?.playerID || req.params?.playerID || null;
    const playerID    = rawPlayerID && !res.locals.omitPlayerID
      ? String(rawPlayerID).slice(0, 64).replace(/[^\w\-]/g, "")
      : null;

    logsCollection
      .insertOne({
        type:       "request",
        method:     req.method,
        endpoint,
        statusCode: res.statusCode,
        playerID,
        durationMs,
        client:     /^UnityPlayer\//.test(req.headers["user-agent"] || "") ? "unity-app" : "other",
        origin:     req.headers["origin"]     || null,
        ...(res.locals.rejectReason && { rejectReason: res.locals.rejectReason }),
        createdAt:  new Date(),
      })
      .catch(() => {});

    countsCollection
      .updateOne(
        { endpoint },
        {
          $inc: { total: 1, [`byStatus.s${res.statusCode}`]: 1 },
          $set: { lastSeenAt: new Date() },
          $setOnInsert: { firstSeenAt: new Date() },
        },
        { upsert: true }
      )
      .catch(() => {});
  });

  next();
}

app.use(logRequest);

// ---- SIGNATURE MIDDLEWARE ----

// Unity istemcisindeki Mathf.RoundToInt(value * 10000f) ile birebir aynı sonucu verir:
// çarpım float32 ile yapılır, tam .5 değerleri çift sayıya yuvarlanır.
function toClientInt(value) {
  const scaled  = Math.fround(Math.fround(value) * 10000);
  const floor   = Math.floor(scaled);
  const isHalf  = scaled - floor === 0.5;
  return isHalf ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
}

function rejectUnauthorized(res, reason) {
  res.locals.rejectReason = reason;
  return res.status(401).json({ error: "Unauthorized" });
}

function verifySignature(req, res, next) {
  const ts  = parseInt(req.headers["x-timestamp"] || "0", 10);
  const sig = (req.headers["x-signature"] || "").toLowerCase().trim();

  if (!ts || !sig) return rejectUnauthorized(res, "missing_headers");

  const nowSeconds = Date.now() / 1000;
  if (Math.abs(nowSeconds - ts) > MAX_CLOCK_SKEW_SECS) {
    return rejectUnauthorized(res, "clock_skew");
  }

  if (seenSignatures.has(sig)) {
    return rejectUnauthorized(res, "replay");
  }

  const { playerID, carID, levelID, distance, topSpeed, avgSpeed } = req.body;
  if (!playerID || carID === undefined || distance === undefined || levelID === undefined) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  const numLevelID = Number(levelID);
  const numDistance = Number(distance);
  const numTopSpeed = Number(topSpeed || 0);
  const numAvgSpeed = Number(avgSpeed || 0);
  const cleanSecret = String(API_SECRET).trim();

  // 1. Yeni Yöntem (Integer/Mikro Yöntemi, istemciyle aynı float32 yuvarlaması)
  const messageNew = `${playerID}-${carID}-${numLevelID}-${toClientInt(numDistance)}-${toClientInt(numTopSpeed)}-${toClientInt(numAvgSpeed)}-${ts}`;
  const expectedNew = crypto.createHmac("sha256", cleanSecret).update(messageNew).digest("hex");

  // 2. Eski Yöntem (Float/toFixed(4) Yöntemi)
  const messageOld = `${playerID}-${carID}-${numLevelID}-${numDistance.toFixed(4)}-${numTopSpeed.toFixed(4)}-${numAvgSpeed.toFixed(4)}-${ts}`;
  const expectedOld = crypto.createHmac("sha256", cleanSecret).update(messageOld).digest("hex");

  // Kontrol: İkisinden biriyle eşleşiyor mu?
  const isNewValid = sig === expectedNew;
  const isOldValid = sig === expectedOld;

  if (!isNewValid && !isOldValid) {
    return rejectUnauthorized(res, "signature_mismatch");
  }

  seenSignatures.set(sig, (ts + MAX_CLOCK_SKEW_SECS) * 1000);
  next();
}

// ---- ENDPOINTS ----

// GET /api/new-player
app.get("/api/new-player", (req, res) => {
  const tag = Math.floor(100000 + Math.random() * 900000).toString();
  return res.json({ tag });
});

// POST /api/score
app.post("/api/score", scoreLimiter, verifySignature, async (req, res) => {
  try {
    const { playerID, playerName, carID, levelID, distance, topSpeed, avgSpeed } = req.body;

    if (typeof playerID !== "string" || typeof playerName !== "string") {
      return res.status(400).json({ error: "Invalid data typing parameters" });
    }

    const cleanPlayerID   = playerID.slice(0, 64).replace(/[^\w\-]/g, "");
    const cleanPlayerName = playerName.slice(0, 32).replace(/[<>"']/g, "");
    const numCarID        = Number(carID);
    const numLevelID      = Number(levelID);
    const numDistance     = Number(distance);
    const numTopSpeed     = Number(topSpeed || 0);
    const numAvgSpeed     = Number(avgSpeed || 0);

    if (!cleanPlayerID || !VALID_CAR_IDS.has(numCarID) || isNaN(numLevelID) || !Number.isFinite(numDistance) || numDistance < 0) {
      return res.status(400).json({ error: "Malformed payload parameter data structure" });
    }

    logsCollection
      .insertOne({ type: "score_submit", playerID: cleanPlayerID, createdAt: new Date() })
      .catch(() => {});

    if (await isPlayerRateLimited(cleanPlayerID)) {
      return res.status(429).json({ error: "Too many requests" });
    }

    const violations = checkPhysicsViolations(numDistance, numTopSpeed, numAvgSpeed, numCarID);
    if (violations.length > 0) {
      await handleCheaterTelemetry(cleanPlayerID, violations);
      return res.json({ ok: true, message: "Score processed", ranks: { distanceGlobalRank: 9999 } });
    }

    const existingScore = await collection.findOne({ playerID: cleanPlayerID, carID: numCarID, levelID: numLevelID });

    if (!existingScore) {
      await collection.insertOne({
        playerID: cleanPlayerID,
        playerName: cleanPlayerName,
        carID: numCarID,
        levelID: numLevelID,
        distance: numDistance,
        topSpeed: numTopSpeed,
        avgSpeed: numAvgSpeed,
        flagged: false,
        createdAt: new Date(),
        lastUpdate: new Date(),
      });
    } else if (numDistance > existingScore.distance) {
      await collection.updateOne(
        { playerID: cleanPlayerID, carID: numCarID, levelID: numLevelID },
        {
          $set: {
            playerName: cleanPlayerName,
            distance: numDistance,
            topSpeed: numTopSpeed,
            avgSpeed: numAvgSpeed,
            lastUpdate: new Date(),
          },
        }
      );
    }

    const activeRank = await calcGlobalRank(numDistance, numLevelID);
    return res.json({ ok: true, message: "Score processed", ranks: { distanceGlobalRank: activeRank } });

  } catch (err) {
    console.error("[score] error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /api/ad-token/:playerID
app.get("/api/ad-token/:playerID", (req, res) => {
  const cleanPlayerID = (req.params.playerID || "").slice(0, 64).replace(/[^\w\-]/g, "");
  if (!cleanPlayerID) return res.status(400).json({ error: "Invalid playerID" });

  const token     = crypto.randomBytes(16).toString("hex");
  const expiresAt = Date.now() + 3 * 60_000;

  activeAdTokens.set(cleanPlayerID, { token, expiresAt });
  return res.json({ adToken: token });
});

// POST /api/ad-verify
app.post("/api/ad-verify", (req, res) => {
  const { playerID, adToken } = req.body;

  if (!playerID || !adToken) {
    return res.status(400).json({ ok: false, error: "Missing fields" });
  }

  const cleanPlayerID = String(playerID).slice(0, 64).replace(/[^\w\-]/g, "");
  const savedData     = activeAdTokens.get(cleanPlayerID);

  if (!savedData || savedData.token !== adToken || Date.now() > savedData.expiresAt) {
    console.warn("[ad-verify] invalid token");
    return res.status(403).json({ ok: false, error: "Invalid or expired ad token", action: "BOZ" });
  }

  activeAdTokens.delete(cleanPlayerID);
  return res.json({ ok: true });
});

// GET /api/ad-config
app.get("/api/ad-config", (_req, res) => {
  return res.json({ rewardedAdUnit: REWARDED_AD_UNIT });
});

// GET /api/leaderboard/:levelID           : ilk 100
// GET /api/leaderboard/:levelID?rivals=1  : ilk 100 + alt sıralardan "rank" alanlı örnek rakipler
app.get("/api/leaderboard/:levelID", async (req, res) => {
  try {
    const numLevelID = Number(req.params.levelID);
    if (isNaN(numLevelID)) return res.status(400).json({ error: "Invalid level ID" });

    const top = await getTopScores(numLevelID);
    if (req.query.rivals !== "1" || top.length < LEADERBOARD_ROWS) return res.json(top);

    const rivals = await getRivals(top.at(-1).distance, numLevelID);
    return res.json([...top, ...rivals]);
  } catch (err) {
    console.error("[leaderboard] error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});


// GET /api/stats/:playerID/:carID/:levelID
app.get("/api/stats/:playerID/:carID/:levelID", async (req, res) => {
  try {
    const cleanPlayerID = (req.params.playerID || "").slice(0, 64).replace(/[^\w\-]/g, "");
    const targetCarID   = Number(req.params.carID);
    const targetLevelID = Number(req.params.levelID);

    if (!cleanPlayerID || !VALID_CAR_IDS.has(targetCarID) || isNaN(targetLevelID)) {
      return res.status(400).json({ error: "Invalid target lookup attributes" });
    }

    const [
      globalBestThisCarArray,
      globalBestOverallArray,
      carPersonalBest,
      overallPersonalBestArray,
    ] = await Promise.all([
      collection.find({ carID: targetCarID, levelID: targetLevelID, flagged: false }).sort({ distance: -1 }).limit(1).toArray(),
      collection.find({ levelID: targetLevelID, flagged: false }).sort({ distance: -1 }).limit(1).toArray(),
      collection.findOne({ playerID: cleanPlayerID, carID: targetCarID, levelID: targetLevelID }),
      collection.find({ playerID: cleanPlayerID, levelID: targetLevelID }).sort({ distance: -1 }).limit(1).toArray(),
    ]);

    const globalBestThisCar  = globalBestThisCarArray[0]  || null;
    const globalBestOverall  = globalBestOverallArray[0]  || null;
    const overallPersonalBest = overallPersonalBestArray[0] || null;

    if (carPersonalBest)    delete carPersonalBest._id;
    // Rekor başka bir oyuncuya ait olabilir: ID'si ve tarihleri herkese gönderilmez
    for (const best of [globalBestThisCar, globalBestOverall]) {
      if (!best) continue;
      for (const key of ["_id", "playerID", "createdAt", "lastUpdate", "flagged"]) delete best[key];
    }
    if (overallPersonalBest) delete overallPersonalBest._id;

    const carPersonalBestRank     = carPersonalBest && !carPersonalBest.flagged
      ? await calcGlobalRank(carPersonalBest.distance, targetLevelID) : -1;
    const overallPersonalBestRank = overallPersonalBest
      ? await calcGlobalRank(overallPersonalBest.distance, targetLevelID) : -1;
    const globalBestThisCarRank = globalBestThisCar
      ? await calcGlobalRank(globalBestThisCar.distance, targetLevelID) : -1;

    return res.json({
      globalBestThisCar,
      globalBestOverall,
      carPersonalBest,
      overallPersonalBest,
      ranks: {
        carPersonalBestRank,
        overallPersonalBestRank,
        globalBestThisCarRank,
        globalBestOverallRank: 1,
      },
    });
  } catch (err) {
    console.error("[stats] error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

function requireAdmin(req, res, next) {
  if (req.headers["x-admin-key"] !== ADMIN_KEY) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// GET /admin/players?name=... : veri talebi gönderen oyuncunun kayıtlarını bulur
app.get("/admin/players", requireAdmin, async (req, res) => {
  const name = req.query.name;
  if (typeof name !== "string" || !name) return res.status(400).json({ error: "Missing name" });

  try {
    const results = await Promise.all(
      leaderboardCollections.map((c) =>
        c.find({ playerName: name }).limit(100).project({ _id: 0 }).toArray()
      )
    );
    return res.json(results.flat());
  } catch (err) {
    console.error("[admin/players] error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// DELETE /admin/players/:playerID : oyuncunun sunucudaki tüm verisini kalıcı olarak siler
app.delete("/admin/players/:playerID", requireAdmin, async (req, res) => {
  const { playerID } = req.params;
  if (!/^[\w-]{8,64}$/.test(playerID)) return res.status(400).json({ error: "Invalid playerID" });

  try {
    let scores = 0;
    for (const c of leaderboardCollections) {
      scores += (await c.deleteMany({ playerID })).deletedCount;
    }
    const logs     = (await logsCollection.deleteMany({ playerID })).deletedCount;
    const counters = (await countsCollection.deleteMany({ endpoint: { $regex: `/${playerID}(/|$)` } })).deletedCount;

    activeAdTokens.delete(playerID);
    cachedLeaderboards.clear();
    cachedRivals.clear();
    // Bu silme isteğinin kaydına ID yazılmasın
    res.locals.omitPlayerID = true;
    return res.json({ ok: true, deleted: { scores, logs, counters } });
  } catch (err) {
    console.error("[admin/players] delete error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /admin/stats
app.get("/admin/stats", requireAdmin, async (req, res) => {
  try {
    const rows = await countsCollection.find({}).sort({ total: -1 }).toArray();
    return res.json(rows);
  } catch (err) {
    console.error("[admin/stats] error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// GET /ping
app.get("/ping", (_req, res) => res.status(200).send("OK"));

// ---- SHUTDOWN ----

async function gracefulExit() {
  try {
    await client.close();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
process.on("SIGINT", gracefulExit);
process.on("SIGTERM", gracefulExit);

// ---- BOOT ----

initDatabase()
  .then(() => app.listen(PORT, () => console.log(`Server running on port ${PORT}`)))
  .catch((err) => {
    console.error("Fatal boot error:", err);
    process.exit(1);
  });
