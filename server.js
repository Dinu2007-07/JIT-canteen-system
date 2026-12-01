const express = require('express');
const path = require('path');
const crypto = require('crypto');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Constants for Canteen Security
const CANTEEN_MASTER_PASSKEY = 'JIT-CANTEEN-2026';
const STAFF_PINS = {
  '1122': 'STAFF',
  '9988': 'ADMIN'
};

// Helper: Attach items to order objects
function attachOrderItems(orders) {
  const getItems = db.prepare('SELECT item_id, item_name, quantity, price FROM order_items WHERE order_id = ?');
  const getUser = db.prepare('SELECT name, role FROM users WHERE user_id = ?');
  return orders.map(order => {
    const user = getUser.get(order.user_id) || { name: 'Unknown', role: 'STUDENT' };
    return {
      ...order,
      user_name: user.name,
      user_role: user.role,
      items: getItems.all(order.order_id)
    };
  });
}

// ==========================================
// 1. USER PORTAL APIs (Students & Faculty)
// ==========================================

// User Sign-In / Auto-Register
app.post('/api/users/login', (req, res) => {
  const { user_id, name, role } = req.body;
  if (!user_id || !name || !['STUDENT', 'FACULTY'].includes(role)) {
    return res.status(400).json({ error: 'Valid ID, Name, and Role are required.' });
  }

  const cleanId = user_id.trim().toUpperCase();
  const cleanName = name.trim();

  let user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
  if (!user) {
    db.prepare('INSERT INTO users (user_id, name, role, has_active_cash_order) VALUES (?, ?, ?, 0)')
      .run(cleanId, cleanName, role);
    user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
  } else {
    db.prepare('UPDATE users SET name = ?, role = ? WHERE user_id = ?').run(cleanName, role, cleanId);
    user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
  }

  res.json({ user });
});

// Get Live Menu
app.get('/api/menu', (req, res) => {
  const items = db.prepare('SELECT * FROM menu_items ORDER BY category, item_id').all();
  res.json({ menu: items });
});

// Place New Order (Enforces Stock, <=200 Cash Rule, & 1 Active Cash Order Lock)
app.post('/api/orders', (req, res) => {
  const { user_id, items, payment_mode } = req.body;

  if (!user_id || !Array.isArray(items) || items.length === 0 || !['CASH', 'ONLINE'].includes(payment_mode)) {
    return res.status(400).json({ error: 'Invalid order details.' });
  }

  const cleanId = user_id.trim().toUpperCase();
  const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
  if (!user) {
    return res.status(404).json({ error: 'User not found. Please sign in again.' });
  }

  // Enforce 1 active unpaid cash order lock
  if (payment_mode === 'CASH' && user.has_active_cash_order === 1) {
    return res.status(400).json({
      error: 'You already have 1 active unpaid Cash order. Collect it at the counter first, or pay Online.'
    });
  }

  const createOrderTx = db.transaction(() => {
    let totalAmount = 0;
    const validatedItems = [];

    for (const entry of items) {
      const dbItem = db.prepare('SELECT * FROM menu_items WHERE item_id = ?').get(entry.item_id);
      if (!dbItem || dbItem.is_available === 0 || dbItem.stock_count < entry.quantity) {
        throw new Error(`${dbItem ? dbItem.name : 'Item'} is out of stock or insufficient quantity.`);
      }
      totalAmount += dbItem.price * entry.quantity;
      validatedItems.push({ ...dbItem, quantity: entry.quantity });
    }

    // Enforce >200 Online-only rule
    if (payment_mode === 'CASH' && totalAmount > 200) {
      throw new Error('Online payment is mandatory for orders above ₹200 to prevent food wastage.');
    }

    // Generate next token number & unique QR secret
    const lastOrder = db.prepare('SELECT MAX(order_id) AS maxId FROM orders').get();
    const nextNum = (lastOrder.maxId || 0) + 101;
    const tokenNo = `JIT-${nextNum}`;
    const qrSecret = `${tokenNo}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

    const info = db.prepare(`
      INSERT INTO orders (token_no, qr_secret, user_id, total_amount, payment_mode, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'INCOMING', ?, ?)
    `).run(tokenNo, qrSecret, cleanId, totalAmount, payment_mode, now, now);

    const orderId = info.lastInsertRowid;
    const insertOrderItem = db.prepare(`
      INSERT INTO order_items (order_id, item_id, item_name, quantity, price)
      VALUES (?, ?, ?, ?, ?)
    `);
    const deductStock = db.prepare(`
      UPDATE menu_items SET stock_count = stock_count - ? WHERE item_id = ?
    `);

    for (const vItem of validatedItems) {
      insertOrderItem.run(orderId, vItem.item_id, vItem.name, vItem.quantity, vItem.price);
      deductStock.run(vItem.quantity, vItem.item_id);
    }

    if (payment_mode === 'CASH') {
      db.prepare('UPDATE users SET has_active_cash_order = 1 WHERE user_id = ?').run(cleanId);
    }

    const createdOrder = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
    return attachOrderItems([createdOrder])[0];
  });

  try {
    const order = createOrderTx();
    const updatedUser = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
    res.json({ order, user: updatedUser });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Get User Orders History
app.get('/api/orders/user/:userId', (req, res) => {
  const cleanId = req.params.userId.trim().toUpperCase();
  const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(cleanId);
  const orders = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY order_id DESC').all(cleanId);
  res.json({
    user,
    orders: attachOrderItems(orders)
  });
});

// ==========================================
// 2. CANTEEN PORTAL APIs (Counter & Admin)
// ==========================================

// Check Session Pause Status
app.get('/api/canteen/session', (req, res) => {
  const session = db.prepare('SELECT * FROM canteen_session WHERE id = 1').get();
  res.json({ session });
});

// Canteen Login (2-Layer Passkey + PIN & Auto-Pause Lock)
app.post('/api/canteen/login', (req, res) => {
  const { passkey, pin, forceReset } = req.body;
  const session = db.prepare('SELECT * FROM canteen_session WHERE id = 1').get();

  if (passkey !== CANTEEN_MASTER_PASSKEY) {
    return res.status(401).json({ error: 'Invalid Canteen Master Passkey.' });
  }

  // Block if already active unless emergency reset is used
  if (session.is_active === 1 && !forceReset) {
    return res.status(403).json({
      paused: true,
      error: 'Canteen Login Currently Paused — Active Counter Session in Progress.'
    });
  }

  const staffRole = STAFF_PINS[pin];
  if (!staffRole) {
    return res.status(401).json({ error: 'Invalid 4-Digit Staff PIN.' });
  }

  db.prepare('UPDATE canteen_session SET is_active = 1, staff_role = ? WHERE id = 1').run(staffRole);
  res.json({ success: true, staff_role: staffRole });
});

// Canteen Logout (Unpauses Login)
app.post('/api/canteen/logout', (req, res) => {
  db.prepare('UPDATE canteen_session SET is_active = 0, staff_role = NULL WHERE id = 1').run();
  res.json({ success: true });
});

// Get All Canteen Orders + Daily Sales Summary
app.get('/api/canteen/orders', (req, res) => {
  const allOrders = db.prepare('SELECT * FROM orders ORDER BY order_id ASC').all();
  const enriched = attachOrderItems(allOrders);

  const collected = enriched.filter(o => o.status === 'COLLECTED');
  const cashCollected = collected.filter(o => o.payment_mode === 'CASH').reduce((sum, o) => sum + o.total_amount, 0);
  const onlineCollected = collected.filter(o => o.payment_mode === 'ONLINE').reduce((sum, o) => sum + o.total_amount, 0);

  res.json({
    orders: enriched,
    summary: {
      totalOrders: enriched.length,
      collectedCount: collected.length,
      cancelledCount: enriched.filter(o => o.status === 'CANCELLED').length,
      cashCollected,
      onlineCollected,
      totalRevenue: cashCollected + onlineCollected
    }
  });
});

// Move Order: INCOMING -> WAIT_TO_COLLECT
app.patch('/api/canteen/orders/:id/complete', (req, res) => {
  const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const result = db.prepare(`
    UPDATE orders SET status = 'WAIT_TO_COLLECT', updated_at = ?
    WHERE order_id = ? AND status = 'INCOMING'
  `).run(now, req.params.id);

  if (result.changes === 0) {
    return res.status(400).json({ error: 'Order cannot be marked complete.' });
  }
  res.json({ success: true });
});

// Verify QR Secret or Token Number
app.post('/api/canteen/orders/verify', (req, res) => {
  const { query } = req.body;
  if (!query) return res.status(400).json({ error: 'Enter QR code or Token Number.' });

  const cleanQuery = query.trim().toUpperCase();
  const normalizedToken = /^\d+$/.test(cleanQuery) ? `JIT-${cleanQuery}` : cleanQuery;

  const order = db.prepare(`
    SELECT * FROM orders WHERE qr_secret = ? OR token_no = ?
  `).get(cleanQuery, normalizedToken);

  if (!order) {
    return res.status(404).json({ error: 'Invalid QR Code or Token Number not found.' });
  }

  if (order.status === 'COLLECTED' || order.status === 'CANCELLED') {
    return res.status(409).json({
      error: `Alert: Token ${order.token_no} is already ${order.status}!`,
      order: attachOrderItems([order])[0]
    });
  }

  res.json({ order: attachOrderItems([order])[0] });
});

// Mark Order Collected (Unlocks Cash Order Limit)
app.post('/api/canteen/orders/:id/collect', (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status === 'COLLECTED' || order.status === 'CANCELLED') {
    return res.status(400).json({ error: `Order is already ${order.status}.` });
  }

  const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const collectTx = db.transaction(() => {
    db.prepare(`UPDATE orders SET status = 'COLLECTED', updated_at = ? WHERE order_id = ?`)
      .run(now, order.order_id);

    if (order.payment_mode === 'CASH') {
      db.prepare('UPDATE users SET has_active_cash_order = 0 WHERE user_id = ?').run(order.user_id);
    }
  });

  collectTx();
  res.json({ success: true });
});

// Cancel Cash Order at Counter (Restores Stock & Unlocks User)
app.post('/api/canteen/orders/:id/cancel', (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  if (order.payment_mode !== 'CASH') {
    return res.status(400).json({ error: 'Only unpaid Cash orders can be cancelled at the counter.' });
  }
  if (order.status === 'COLLECTED' || order.status === 'CANCELLED') {
    return res.status(400).json({ error: `Order is already ${order.status}.` });
  }

  const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const cancelTx = db.transaction(() => {
    db.prepare(`UPDATE orders SET status = 'CANCELLED', updated_at = ? WHERE order_id = ?`)
      .run(now, order.order_id);

    const items = db.prepare('SELECT item_id, quantity FROM order_items WHERE order_id = ?').all(order.order_id);
    const restoreStock = db.prepare('UPDATE menu_items SET stock_count = stock_count + ? WHERE item_id = ?');
    for (const item of items) {
      restoreStock.run(item.quantity, item.item_id);
    }

    db.prepare('UPDATE users SET has_active_cash_order = 0 WHERE user_id = ?').run(order.user_id);
  });

  cancelTx();
  res.json({ success: true });
});

// Add New Dish (Admin)
app.post('/api/canteen/menu', (req, res) => {
  const { name, category, price, is_veg, stock_count } = req.body;
  if (!name || !category || !price || price <= 0) {
    return res.status(400).json({ error: 'Valid dish name, category, and price are required.' });
  }

  db.prepare(`
    INSERT INTO menu_items (name, category, price, is_veg, stock_count, is_available)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(name.trim(), category, Number(price), is_veg ? 1 : 0, Number(stock_count) || 20);

  res.json({ success: true });
});

// Toggle Availability or Update Stock/Price
app.patch('/api/canteen/menu/:id', (req, res) => {
  const { is_available, stock_count, price } = req.body;
  const item = db.prepare('SELECT * FROM menu_items WHERE item_id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found.' });

  const newAvail = is_available !== undefined ? (is_available ? 1 : 0) : item.is_available;
  const newStock = stock_count !== undefined ? Math.max(0, Number(stock_count)) : item.stock_count;
  const newPrice = price !== undefined && Number(price) > 0 ? Number(price) : item.price;

  db.prepare('UPDATE menu_items SET is_available = ?, stock_count = ?, price = ? WHERE item_id = ?')
    .run(newAvail, newStock, newPrice, req.params.id);

  res.json({ success: true });
});

app.listen(PORT, () => {
  console.log(`🚀 JIT Canteen Server running at http://localhost:${PORT}`);
  console.log(`   👉 User Portal:    http://localhost:${PORT}/index.html`);
  console.log(`   👉 Canteen Portal: http://localhost:${PORT}/canteen.html`);
});