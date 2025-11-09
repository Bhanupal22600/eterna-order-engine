
import express from "express";
import cors from "cors";
import pkg from "sqlite3";
const { Database } = pkg;

import { WebSocketServer } from "ws";
import { v4 as uuidv4 } from "uuid";

const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// --- DB Setup (SQLite file) ---
const db = new Database("data.db");
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS orders(
    id TEXT PRIMARY KEY,
    side TEXT CHECK(side IN ('BUY','SELL')),
    type TEXT CHECK(type IN ('LIMIT','MARKET')),
    price REAL,
    quantity REAL,
    remaining REAL,
    status TEXT,         -- OPEN, PARTIAL, FILLED, CANCELED
    created_at INTEGER
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS trades(
    id TEXT PRIMARY KEY,
    buy_order_id TEXT,
    sell_order_id TEXT,
    price REAL,
    quantity REAL,
    ts INTEGER
  )`);
});

// --- WebSocket for real-time updates ---
const wss = new WebSocketServer({ noServer: true });
const broadcast = (event, payload) => {
  const msg = JSON.stringify({ event, payload });
  wss.clients.forEach(c => { if (c.readyState === 1) c.send(msg); });
};

// Upgrade HTTP to WS
const server = app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
server.on("upgrade", (req, socket, head) => {
  if (req.url === "/ws") {
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

// --- Utility helpers ---
const now = () => Date.now();
const run = (sql, params=[]) => new Promise((res, rej)=> db.run(sql, params, function(err){ err?rej(err):res(this); }));
const all = (sql, params=[]) => new Promise((res, rej)=> db.all(sql, params, (err, rows)=> err?rej(err):res(rows)));
const get = (sql, params=[]) => new Promise((res, rej)=> db.get(sql, params, (err, row)=> err?rej(err):res(row)));

// --- Matching Engine ---
async function match(order) {
  // order: {id, side, type, price, quantity, remaining, status}
  const isBuy = order.side === "BUY";
  const oppSide = isBuy ? "SELL" : "BUY";
  // Fetch best opposing orders (price-time priority)
  const priceCond = order.type === "MARKET"
      ? "" 
      : isBuy ? "AND price <= ?" : "AND price >= ?";
  const params = order.type === "MARKET" ? [oppSide] : [oppSide, order.price];
  const sort = isBuy ? "price ASC, created_at ASC" : "price DESC, created_at ASC";
  const book = await all(
    `SELECT * FROM orders WHERE status IN ('OPEN','PARTIAL') AND side = ? ${priceCond} ORDER BY ${sort}`,
    params
  );

  let toFill = order.remaining;
  for (const opp of book) {
    if (toFill <= 0) break;
    // For LIMIT, ensure price-cross condition holds (for safety in case of stale rows)
    if (order.type === "LIMIT") {
      if (isBuy && opp.price > order.price) break;
      if (!isBuy && opp.price < order.price) break;
    }
    const fillQty = Math.min(toFill, opp.remaining);
    const tradePrice = opp.price ?? order.price; // MARKET uses opp price
    const tradeId = uuidv4();
    await run(`INSERT INTO trades(id, buy_order_id, sell_order_id, price, quantity, ts)
               VALUES(?,?,?,?,?,?)`, [
      tradeId, isBuy ? order.id : opp.id, isBuy ? opp.id : order.id, tradePrice, fillQty, now()
    ]);
    // update opp
    const oppRem = opp.remaining - fillQty;
    const oppStatus = oppRem === 0 ? "FILLED" : "PARTIAL";
    await run(`UPDATE orders SET remaining=?, status=? WHERE id=?`, [oppRem, oppStatus, opp.id]);
    // update incoming order
    toFill -= fillQty;
    const newStatus = toFill === 0 ? "FILLED" : "PARTIAL";
    await run(`UPDATE orders SET remaining=?, status=? WHERE id=?`, [toFill, newStatus, order.id]);

    broadcast("trade", { id: tradeId, price: tradePrice, quantity: fillQty, buyOrderId: isBuy ? order.id : opp.id, sellOrderId: isBuy ? opp.id : order.id });
  }
}

// --- Routes ---

// Place new order
app.post("/orders", async (req, res) => {
  try {
    const { side, type, price, quantity } = req.body;
    if (!["BUY","SELL"].includes(side)) return res.status(400).json({error:"invalid side"});
    if (!["LIMIT","MARKET"].includes(type)) return res.status(400).json({error:"invalid type"});
    if (type==="LIMIT" && (typeof price !== "number" || price<=0)) return res.status(400).json({error:"price required for LIMIT"});
    if (typeof quantity !== "number" || quantity<=0) return res.status(400).json({error:"invalid quantity"});
    const id = uuidv4();
    await run(`INSERT INTO orders(id, side, type, price, quantity, remaining, status, created_at)
               VALUES(?,?,?,?,?,?,?,?)`, [id, side, type, type==="LIMIT"?price:null, quantity, quantity, "OPEN", now()]);
    const order = await get(`SELECT * FROM orders WHERE id=?`, [id]);
    await match(order);
    const saved = await get(`SELECT * FROM orders WHERE id=?`, [id]);
    broadcast("order", saved);
    res.json(saved);
  } catch(e) {
    console.error(e);
    res.status(500).json({error:"server error"});
  }
});

// Cancel order
app.delete("/orders/:id", async (req, res) => {
  const id = req.params.id;
  const order = await get(`SELECT * FROM orders WHERE id=?`, [id]);
  if (!order) return res.status(404).json({error:"not found"});
  if (order.status === "FILLED" || order.status === "CANCELED") return res.status(400).json({error:"cannot cancel"});
  await run(`UPDATE orders SET status='CANCELED' WHERE id=?`, [id]);
  broadcast("cancel", { id });
  res.json({ok:true});
});

// Orderbook snapshot
app.get("/orderbook", async (req, res) => {
  const bids = await all(`SELECT price, SUM(remaining) as qty FROM orders WHERE side='BUY' AND status IN ('OPEN','PARTIAL') AND price IS NOT NULL GROUP BY price ORDER BY price DESC LIMIT 50`);
  const asks = await all(`SELECT price, SUM(remaining) as qty FROM orders WHERE side='SELL' AND status IN ('OPEN','PARTIAL') AND price IS NOT NULL GROUP BY price ORDER BY price ASC LIMIT 50`);
  res.json({ bids, asks });
});

// Trades
app.get("/trades", async (req, res) => {
  const rows = await all(`SELECT * FROM trades ORDER BY ts DESC LIMIT 100`);
  res.json(rows);
});

// Orders list (debug/demo)
app.get("/orders", async (req, res) => {
  const rows = await all(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 200`);
  res.json(rows);
});

// Health
app.get("/health", (req,res)=> res.json({ok:true}));
