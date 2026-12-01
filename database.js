const Database = require('better-sqlite3');
const path = require('path');

// Create or open SQLite database file
const db = new Database(path.join(__dirname, 'canteen.db'));

// Enable foreign keys & better concurrency
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create the 5 locked tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    user_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('STUDENT', 'FACULTY')),
    has_active_cash_order INTEGER NOT NULL DEFAULT 0 CHECK(has_active_cash_order IN (0, 1))
  );

  CREATE TABLE IF NOT EXISTS menu_items (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price INTEGER NOT NULL CHECK(price > 0),
    is_veg INTEGER NOT NULL DEFAULT 1 CHECK(is_veg IN (0, 1)),
    stock_count INTEGER NOT NULL DEFAULT 20 CHECK(stock_count >= 0),
    is_available INTEGER NOT NULL DEFAULT 1 CHECK(is_available IN (0, 1))
  );

  CREATE TABLE IF NOT EXISTS orders (
    order_id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_no TEXT UNIQUE NOT NULL,
    qr_secret TEXT UNIQUE NOT NULL,
    user_id TEXT NOT NULL,
    total_amount INTEGER NOT NULL CHECK(total_amount > 0),
    payment_mode TEXT NOT NULL CHECK(payment_mode IN ('CASH', 'ONLINE')),
    status TEXT NOT NULL DEFAULT 'INCOMING' CHECK(status IN ('INCOMING', 'WAIT_TO_COLLECT', 'COLLECTED', 'CANCELLED')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(user_id),
    CHECK (payment_mode != 'CASH' OR total_amount <= 200)
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL,
    item_name TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity > 0),
    price INTEGER NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(order_id) ON DELETE CASCADE,
    FOREIGN KEY (item_id) REFERENCES menu_items(item_id)
  );

  CREATE TABLE IF NOT EXISTS canteen_session (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    is_active INTEGER NOT NULL DEFAULT 0 CHECK(is_active IN (0, 1)),
    staff_role TEXT
  );
`);

// Initialize single canteen session row (paused = 0 initially)
db.prepare(`
  INSERT OR IGNORE INTO canteen_session (id, is_active, staff_role)
  VALUES (1, 0, NULL)
`).run();

// Seed initial canteen menu items if table is empty
const menuCount = db.prepare('SELECT COUNT(*) AS count FROM menu_items').get().count;

if (menuCount === 0) {
  const insertDish = db.prepare(`
    INSERT INTO menu_items (name, category, price, is_veg, stock_count, is_available)
    VALUES (?, ?, ?, ?, ?, 1)
  `);

  const initialMenu = [
    // Breakfast
    ['Idli Sambar (2 pcs)', 'Breakfast', 25, 1, 30],
    ['Masala Dosa', 'Breakfast', 50, 1, 20],
    ['Poori Masala', 'Breakfast', 45, 1, 20],
    ['Ven Pongal', 'Breakfast', 40, 1, 15],
    // Lunch & Meals
    ['South Indian Full Meals', 'Lunch & Meals', 80, 1, 25],
    ['Chicken Biryani', 'Lunch & Meals', 130, 0, 20],
    ['Veg Fried Rice', 'Lunch & Meals', 70, 1, 20],
    ['Curd Rice', 'Lunch & Meals', 40, 1, 25],
    // Snacks
    ['Samosa (2 pcs)', 'Snacks', 25, 1, 35],
    ['Egg Puff', 'Snacks', 25, 0, 25],
    ['Paneer Roll', 'Snacks', 60, 1, 15],
    ['Veg Burger', 'Snacks', 75, 1, 15],
    // Beverages
    ['Filter Coffee', 'Beverages', 20, 1, 40],
    ['Masala Tea', 'Beverages', 15, 1, 40],
    ['Fresh Lime Juice', 'Beverages', 30, 1, 25],
    ['Cold Badam Milk', 'Beverages', 45, 1, 20]
  ];

  const seedMany = db.transaction((dishes) => {
    for (const dish of dishes) {
      insertDish.run(...dish);
    }
  });

  seedMany(initialMenu);
  console.log('✅ Canteen database & 16 menu items initialized successfully!');
}

module.exports = db;