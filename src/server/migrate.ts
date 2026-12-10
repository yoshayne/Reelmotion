import { query } from "./db.js";

export async function runMigrations() {
  console.log("Running DB migrations...");

  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      clerk_user_id TEXT UNIQUE NOT NULL,
      email TEXT,
      role TEXT NOT NULL DEFAULT 'viewer',
      display_name TEXT,
      avatar_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Seed default categories — ON CONFLICT keeps existing rows intact
  const defaultCategories = [
    { name: "Reality",       slug: "reality",       sort_order: 1 },
    { name: "Drama",         slug: "drama",         sort_order: 2 },
    { name: "Documentary",   slug: "documentary",   sort_order: 3 },
    { name: "Comedy",        slug: "comedy",        sort_order: 4 },
    { name: "Music",         slug: "music",         sort_order: 5 },
    { name: "Short Film",    slug: "short-film",    sort_order: 6 },
    { name: "Web Series",    slug: "web-series",    sort_order: 7 },
    { name: "Behind the Scenes", slug: "behind-the-scenes", sort_order: 8 },
  ];
  for (const cat of defaultCategories) {
    await query(
      `INSERT INTO categories (name, slug, sort_order)
       VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO NOTHING`,
      [cat.name, cat.slug, cat.sort_order]
    );
  }

  await query(`
    CREATE TABLE IF NOT EXISTS series (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT UNIQUE,
      description TEXT,
      cover_image_url TEXT,
      carousel_image_url TEXT,
      hero_image_url TEXT,
      thumbnail_url TEXT,
      genre TEXT,
      director TEXT,
      "cast" TEXT,
      content_rating TEXT,
      release_date DATE,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS videos (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT UNIQUE,
      description TEXT,
      content_type TEXT NOT NULL DEFAULT 'movie',
      mux_asset_id TEXT,
      mux_playback_id TEXT,
      mux_duration REAL,
      thumbnail_url TEXT,
      hero_image_url TEXT,
      carousel_image_url TEXT,
      genre TEXT,
      director TEXT,
      "cast" TEXT,
      content_rating TEXT,
      release_date DATE,
      is_free BOOLEAN NOT NULL DEFAULT false,
      is_published BOOLEAN NOT NULL DEFAULT false,
      series_id INTEGER REFERENCES series(id) ON DELETE SET NULL,
      season_number INTEGER,
      episode_number INTEGER,
      intro_start_seconds REAL,
      intro_end_seconds REAL,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT UNIQUE,
      plan TEXT,
      status TEXT NOT NULL DEFAULT 'inactive',
      period_start_date TIMESTAMPTZ,
      period_end_date TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Kept early so a later migration failure can't block billing. The webhook writes stripe_price_id.
  await query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS stripe_price_id TEXT`);

  // Lifecycle fields mirrored from Stripe so trials and scheduled cancellations show in analytics.
  for (const col of [
    "cancel_at_period_end BOOLEAN NOT NULL DEFAULT false",
    "canceled_at TIMESTAMPTZ",
    "ended_at TIMESTAMPTZ",
    "trial_end TIMESTAMPTZ",
    "started_at TIMESTAMPTZ",
  ]) {
    await query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS ${col}`);
  }

  // One row per paid Stripe invoice: the source of truth for revenue.
  await query(`
    CREATE TABLE IF NOT EXISTS payments (
      stripe_invoice_id TEXT PRIMARY KEY,
      stripe_subscription_id TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      customer_email TEXT,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'usd',
      billing_reason TEXT,
      is_trial_conversion BOOLEAN NOT NULL DEFAULT false,
      paid_at TIMESTAMPTZ NOT NULL
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS payments_paid_at_idx ON payments (paid_at)`);

  // Seconds actually watched per viewer, title and day (logged as the player saves progress).
  await query(`
    CREATE TABLE IF NOT EXISTS watch_daily (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      seconds REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, video_id, day)
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS watch_daily_day_idx ON watch_daily (day)`);

  // ── Revenue-share ledger ──────────────────────────────────────────────────
  // Actual tax, Stripe fee and charge for each ReelMotion payment.
  for (const col of [
    "tax_cents INTEGER",
    "fee_cents INTEGER",
    "stripe_charge_id TEXT",
    "fee_checked_at TIMESTAMPTZ",
  ]) {
    await query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Refunds are deducted in the month they happen (they reduce the next payout).
  await query(`
    CREATE TABLE IF NOT EXISTS refunds (
      stripe_refund_id TEXT PRIMARY KEY,
      stripe_charge_id TEXT NOT NULL,
      stripe_invoice_id TEXT,
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      refunded_at TIMESTAMPTZ NOT NULL
    )
  `);

  // Which titles take part in the filmmaker pool, and under what agreement.
  await query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS compensation_type TEXT`);
  await query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS agreement_signed_at DATE`);
  await query(`ALTER TABLE videos ADD COLUMN IF NOT EXISTS agreement_reference TEXT`);

  // Qualified viewing: paying viewers only, each part of a title counted once per viewer,
  // and only after the viewer has watched 3 minutes of it. Coverage is a 5-second bitmap.
  await query(`
    CREATE TABLE IF NOT EXISTS viewer_title_progress (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      covered BYTEA NOT NULL DEFAULT ''::bytea,
      covered_seconds REAL NOT NULL DEFAULT 0,
      qualified BOOLEAN NOT NULL DEFAULT false,
      last_session_id TEXT,
      last_save_at TIMESTAMPTZ,
      PRIMARY KEY (user_id, video_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS qualified_watch_daily (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      seconds REAL NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'tracked',
      PRIMARY KEY (user_id, video_id, day, source)
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS qualified_watch_daily_day_idx ON qualified_watch_daily (day)`);

  // Monthly close: the reviewed, finalized calculation and its history.
  await query(`
    CREATE TABLE IF NOT EXISTS revenue_periods (
      period TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'open',
      snapshot JSONB,
      finalized_at TIMESTAMPTZ,
      finalized_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS revenue_period_events (
      id SERIAL PRIMARY KEY,
      period TEXT NOT NULL,
      action TEXT NOT NULL,
      actor TEXT,
      details JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // One-time estimate of qualified viewing from Dec 4 tracking, before session tracking existed:
  // paying viewers, titles with 3+ minutes, capped at the title's length (rewatches can't be told apart).
  await query(`CREATE TABLE IF NOT EXISTS app_flags (name TEXT PRIMARY KEY, set_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  const firstRun = await query(
    "INSERT INTO app_flags (name) VALUES ('qualified_watch_backfill') ON CONFLICT DO NOTHING RETURNING name"
  );
  if (firstRun.rows.length) await query(`
    INSERT INTO qualified_watch_daily (user_id, video_id, day, seconds, source)
    SELECT w.user_id, w.video_id, w.day,
      w.seconds * LEAST(1, COALESCE(NULLIF(v.mux_duration, 0), t.total) / NULLIF(t.total, 0)),
      'estimated'
    FROM watch_daily w
    JOIN (SELECT user_id, video_id, SUM(seconds) AS total FROM watch_daily GROUP BY user_id, video_id) t
      ON t.user_id = w.user_id AND t.video_id = w.video_id
    JOIN videos v ON v.id = w.video_id
    JOIN users u ON u.id = w.user_id
    WHERE t.total >= 180
      AND u.role NOT IN ('admin', 'creator')
      AND (EXISTS (SELECT 1 FROM payments p WHERE p.user_id = w.user_id)
           OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = w.user_id AND s.status = 'active'))
  `);

  // Accounts are hard-deleted, so keep a record of who left and when.
  await query(`
    CREATE TABLE IF NOT EXISTS account_deletions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      email TEXT,
      display_name TEXT,
      joined_at TIMESTAMPTZ,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      source TEXT NOT NULL,
      deleted_by TEXT,
      membership_status TEXT,
      plan TEXT,
      lifetime_paid_cents INTEGER NOT NULL DEFAULT 0,
      watch_seconds REAL NOT NULL DEFAULT 0
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS account_deletions_deleted_at_idx ON account_deletions (deleted_at)`);

  // Email Station: per-user marketing opt-out and a record of who received each campaign.
  await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_opt_out BOOLEAN NOT NULL DEFAULT false`);
  await query(`
    CREATE TABLE IF NOT EXISTS email_campaign_sends (
      campaign TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (campaign, user_id)
    )
  `);

  // Processed Stripe webhook event IDs, so retried deliveries aren't applied twice.
  await query(`
    CREATE TABLE IF NOT EXISTS stripe_events (
      id TEXT PRIMARY KEY,
      type TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS watchlist (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      video_id INTEGER REFERENCES videos(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, video_id)
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS playback_history (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      video_id INTEGER REFERENCES videos(id) ON DELETE CASCADE,
      last_position_seconds REAL NOT NULL DEFAULT 0,
      completed BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, video_id)
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS carousel_items (
      id SERIAL PRIMARY KEY,
      title TEXT,
      description TEXT,
      image_url TEXT,
      display_order INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
      series_id INTEGER REFERENCES series(id) ON DELETE SET NULL,
      release_date DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS brand_assets (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      file_key TEXT NOT NULL DEFAULT '',
      content_type TEXT,
      file_size BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS abandoned_signups (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS contest_submissions (
      id SERIAL PRIMARY KEY,
      film_title TEXT,
      runtime TEXT,
      genre TEXT,
      viewing_link TEXT,
      password TEXT,
      trailer_link TEXT,
      director_name TEXT,
      email TEXT NOT NULL,
      name TEXT,
      phone TEXT,
      instagram_handle TEXT,
      video_url TEXT,
      message TEXT,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS promo_popups (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      image_key TEXT,
      link_type TEXT,
      link_video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
      link_series_id INTEGER REFERENCES series(id) ON DELETE SET NULL,
      link_custom_url TEXT,
      frequency TEXT NOT NULL DEFAULT 'once_per_day',
      is_active BOOLEAN NOT NULL DEFAULT false,
      start_date DATE,
      end_date DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS subscription_attempts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      email TEXT,
      billing_period TEXT,
      status TEXT NOT NULL DEFAULT 'started',
      stripe_session_id TEXT,
      checkout_started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      abandoned_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Additive migrations: add missing columns to tables that already exist
  const alterations = [
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS slug TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS cover_image_url TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS carousel_image_url TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS hero_image_url TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS director TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS "cast" TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS content_rating TEXT`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS release_date DATE`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS category_id INTEGER`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER`,
    `ALTER TABLE series ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS slug TEXT`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS content_type TEXT DEFAULT 'movie'`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS hero_image_url TEXT`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS carousel_image_url TEXT`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS is_published BOOLEAN DEFAULT false`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS category_id INTEGER`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER`,
    `ALTER TABLE videos ADD COLUMN IF NOT EXISTS subtitles_enabled BOOLEAN DEFAULT true`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS description TEXT`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS series_id INTEGER`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS release_date DATE`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE brand_assets ADD COLUMN IF NOT EXISTS file_key TEXT DEFAULT ''`,
    `ALTER TABLE brand_assets ADD COLUMN IF NOT EXISTS content_type TEXT`,
    `ALTER TABLE brand_assets ADD COLUMN IF NOT EXISTS file_size BIGINT`,
    `DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='brand_assets' AND column_name='url') THEN ALTER TABLE brand_assets ALTER COLUMN url SET DEFAULT ''; END IF; END $$`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS film_title TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS runtime TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS genre TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS viewing_link TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS password TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS trailer_link TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS director_name TEXT`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending'`,
    `ALTER TABLE contest_submissions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS image_key TEXT`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS link_type TEXT`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS link_video_id INTEGER`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS link_series_id INTEGER`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS link_custom_url TEXT`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS frequency TEXT DEFAULT 'once_per_day'`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT false`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS start_date DATE`,
    `ALTER TABLE promo_popups ADD COLUMN IF NOT EXISTS end_date DATE`,
    `ALTER TABLE playback_history ADD COLUMN IF NOT EXISTS last_watched_at TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE carousel_items ADD COLUMN IF NOT EXISTS trailer_mux_playback_id TEXT`,
  ];

  for (const sql of alterations) {
    await query(sql).catch(() => {}); // safe — ignore if column already exists
  }

  // Comments table
  await query(`
    CREATE TABLE IF NOT EXISTS comments (
      id SERIAL PRIMARY KEY,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_comments_video_id ON comments(video_id)`);

  // Device activation codes (for TV app linking)
  await query(`
    CREATE TABLE IF NOT EXISTS device_activation_codes (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      device_token TEXT NOT NULL UNIQUE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_device_codes_code ON device_activation_codes(code)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_device_codes_status ON device_activation_codes(status)`);

  // Royalty engine tables
  await query(`
    CREATE TABLE IF NOT EXISTS rights_holders (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      payment_method TEXT,
      payment_details TEXT,
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS video_rights (
      id SERIAL PRIMARY KEY,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      rights_holder_id INTEGER NOT NULL REFERENCES rights_holders(id) ON DELETE CASCADE,
      royalty_percent REAL NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(video_id, rights_holder_id)
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS royalty_statements (
      id SERIAL PRIMARY KEY,
      period TEXT NOT NULL,
      rights_holder_id INTEGER NOT NULL REFERENCES rights_holders(id) ON DELETE CASCADE,
      video_id INTEGER REFERENCES videos(id) ON DELETE SET NULL,
      video_title TEXT NOT NULL,
      watch_hours REAL NOT NULL DEFAULT 0,
      watch_share_percent REAL NOT NULL DEFAULT 0,
      revenue_pool REAL NOT NULL DEFAULT 0,
      gross_amount REAL NOT NULL DEFAULT 0,
      royalty_percent REAL NOT NULL DEFAULT 0,
      net_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      paid_at TIMESTAMPTZ,
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_royalty_statements_period ON royalty_statements(period)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_royalty_statements_holder ON royalty_statements(rights_holder_id)`);

  // Seed fake viewer accounts used for comment attribution
  await query(`
    INSERT INTO users (clerk_user_id, email, display_name, role) VALUES
      ('seed_viewer_001', 'seed_viewer_001@reelmotion.internal', 'Nia T.',       'viewer'),
      ('seed_viewer_002', 'seed_viewer_002@reelmotion.internal', 'Marcus B.',    'viewer'),
      ('seed_viewer_003', 'seed_viewer_003@reelmotion.internal', 'Jade R.',      'viewer'),
      ('seed_viewer_004', 'seed_viewer_004@reelmotion.internal', 'Dre Washington','viewer'),
      ('seed_viewer_005', 'seed_viewer_005@reelmotion.internal', 'Simone K.',    'viewer'),
      ('seed_viewer_006', 'seed_viewer_006@reelmotion.internal', 'TylerFromATL', 'viewer'),
      ('seed_viewer_007', 'seed_viewer_007@reelmotion.internal', 'Camille M.',   'viewer'),
      ('seed_viewer_008', 'seed_viewer_008@reelmotion.internal', 'Raheem J.',    'viewer'),
      ('seed_viewer_009', 'seed_viewer_009@reelmotion.internal', 'Aaliyah C.',   'viewer')
    ON CONFLICT (clerk_user_id) DO NOTHING
  `);

  // Seed comments for "Last Night on Sunset" — runs once, skips if already present
  await query(`
    CREATE TABLE IF NOT EXISTS acting_class_packages (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      price_cents INTEGER NOT NULL DEFAULT 0,
      stripe_price_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS acting_class_sessions (
      id SERIAL PRIMARY KEY,
      date DATE NOT NULL UNIQUE,
      total_capacity INTEGER NOT NULL DEFAULT 15,
      spots_remaining INTEGER NOT NULL DEFAULT 15,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS acting_class_dates (
      id SERIAL PRIMARY KEY,
      package_id INTEGER NOT NULL REFERENCES acting_class_packages(id) ON DELETE CASCADE,
      session_id INTEGER REFERENCES acting_class_sessions(id),
      date DATE NOT NULL,
      time TEXT NOT NULL DEFAULT '2:00 PM',
      capacity INTEGER NOT NULL DEFAULT 12,
      spots_remaining INTEGER NOT NULL DEFAULT 12,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`ALTER TABLE acting_class_dates ADD COLUMN IF NOT EXISTS session_id INTEGER REFERENCES acting_class_sessions(id)`).catch(() => {});

  await query(`
    CREATE TABLE IF NOT EXISTS acting_class_registrations (
      id SERIAL PRIMARY KEY,
      date_id INTEGER NOT NULL REFERENCES acting_class_dates(id),
      stripe_session_id TEXT UNIQUE,
      customer_email TEXT NOT NULL,
      customer_name TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS acting_class_waitlist (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL,
      name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`ALTER TABLE acting_class_packages ADD CONSTRAINT acting_class_packages_name_key UNIQUE (name)`).catch(() => {});

  const actingPackages = [
    { name: 'Self-Tape Audition Workshop',       price: 5000,  sort: 1 },
    { name: 'Workshop + Professional Self-Tape', price: 7500,  sort: 2 },
    { name: 'Actor Starter Package',             price: 10000, sort: 3 },
    { name: '1-on-1 Premium Self-Tape Session',  price: 12500, sort: 4 },
    { name: 'The Casting Room',                  price: 3500,  sort: 5 },
  ];
  for (const p of actingPackages) {
    await query(
      `INSERT INTO acting_class_packages (name, price_cents, sort_order)
       VALUES ($1, $2, $3)
       ON CONFLICT (name) DO NOTHING`,
      [p.name, p.price, p.sort]
    );
  }

  await query(`
    DO $$
    DECLARE
      v_video_id INTEGER;
      u1 INTEGER; u2 INTEGER; u3 INTEGER; u4 INTEGER; u5 INTEGER;
      u6 INTEGER; u7 INTEGER; u8 INTEGER; u9 INTEGER;
    BEGIN
      SELECT id INTO v_video_id FROM videos
        WHERE title ILIKE '%Last Night on Sunset%' LIMIT 1;

      SELECT id INTO u1 FROM users WHERE clerk_user_id = 'seed_viewer_001';
      SELECT id INTO u2 FROM users WHERE clerk_user_id = 'seed_viewer_002';
      SELECT id INTO u3 FROM users WHERE clerk_user_id = 'seed_viewer_003';
      SELECT id INTO u4 FROM users WHERE clerk_user_id = 'seed_viewer_004';
      SELECT id INTO u5 FROM users WHERE clerk_user_id = 'seed_viewer_005';
      SELECT id INTO u6 FROM users WHERE clerk_user_id = 'seed_viewer_006';
      SELECT id INTO u7 FROM users WHERE clerk_user_id = 'seed_viewer_007';
      SELECT id INTO u8 FROM users WHERE clerk_user_id = 'seed_viewer_008';
      SELECT id INTO u9 FROM users WHERE clerk_user_id = 'seed_viewer_009';

      IF v_video_id IS NOT NULL THEN
        IF (SELECT COUNT(*) FROM comments WHERE video_id = v_video_id) = 0 THEN
          INSERT INTO comments (video_id, user_id, body, created_at) VALUES
            (v_video_id, u1, 'I can''t believe it ended that way. I was NOT prepared for that last scene at all.', NOW() - INTERVAL '2 days'),
            (v_video_id, u2, 'This needs a part two. Like yesterday. They cannot leave it there.', NOW() - INTERVAL '2 days' + INTERVAL '10 minutes'),
            (v_video_id, u3, 'Great movie. One of the best things I''ve watched in a long time honestly.', NOW() - INTERVAL '1 day' + INTERVAL '3 hours'),
            (v_video_id, u4, 'Watched this twice already. The ending hits different the second time around.', NOW() - INTERVAL '1 day' + INTERVAL '5 hours'),
            (v_video_id, u5, 'The way they wrapped up that storyline though 😭 I have so many questions', NOW() - INTERVAL '1 day' + INTERVAL '7 hours'),
            (v_video_id, u6, 'Part 2 needs to happen. The story isn''t finished, you can feel it.', NOW() - INTERVAL '20 hours'),
            (v_video_id, u7, 'This is exactly the kind of content I joined ReelMotion for. Please make more like this.', NOW() - INTERVAL '15 hours'),
            (v_video_id, u8, 'Showed this to my sister and she''s been texting me about the ending for two days straight lol', NOW() - INTERVAL '10 hours'),
            (v_video_id, u9, 'That twist at the end 🤯 I had to rewind it like three times to make sure I saw what I thought I saw', NOW() - INTERVAL '4 hours');
        END IF;
      END IF;
    END $$;
  `);

  // Reassign any comments on seeded videos that are still attributed to real user accounts
  // (happens when the seed INSERT was skipped because comments already existed from manual testing)
  await query(`
    DO $$
    DECLARE
      v_video_id INTEGER;
      seed_ids INTEGER[];
      real_comment RECORD;
      idx INTEGER := 1;
    BEGIN
      SELECT id INTO v_video_id FROM videos
        WHERE title ILIKE '%Last Night on Sunset%' LIMIT 1;
      IF v_video_id IS NULL THEN RETURN; END IF;

      SELECT ARRAY(
        SELECT id FROM users
        WHERE clerk_user_id LIKE 'seed_viewer_%'
        ORDER BY clerk_user_id
      ) INTO seed_ids;
      IF array_length(seed_ids, 1) IS NULL THEN RETURN; END IF;

      FOR real_comment IN
        SELECT c.id FROM comments c
        JOIN users u ON c.user_id = u.id
        WHERE c.video_id = v_video_id
          AND u.clerk_user_id NOT LIKE 'seed_viewer_%'
        ORDER BY c.created_at
      LOOP
        UPDATE comments
          SET user_id = seed_ids[((idx - 1) % array_length(seed_ids, 1)) + 1]
          WHERE id = real_comment.id;
        idx := idx + 1;
      END LOOP;
    END $$;
  `);

  // ── Content acquisition: licensors, catalog-license contracts, e-signature audit trail ──
  await query(`
    CREATE TABLE IF NOT EXISTS licensors (
      id SERIAL PRIMARY KEY,
      company_name TEXT NOT NULL,
      entity_description TEXT,
      address TEXT,
      contact_name TEXT,
      contact_email TEXT NOT NULL,
      rights_holder_id INTEGER REFERENCES rights_holders(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS licensing_contracts (
      id SERIAL PRIMARY KEY,
      licensor_id INTEGER NOT NULL REFERENCES licensors(id) ON DELETE RESTRICT,
      status TEXT NOT NULL DEFAULT 'draft',
      template_version TEXT NOT NULL,
      revenue_share_percent NUMERIC(5,2) NOT NULL DEFAULT 60,
      effective_date DATE,
      term_years INTEGER NOT NULL DEFAULT 2,
      territory TEXT NOT NULL DEFAULT 'Worldwide',
      exclusivity TEXT NOT NULL DEFAULT 'Non-exclusive',
      governing_state TEXT NOT NULL DEFAULT 'California',
      payment_method TEXT NOT NULL DEFAULT 'ACH',
      minimum_payout_cents INTEGER NOT NULL DEFAULT 2500,
      invite_token_hash TEXT,
      invite_expires_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      first_viewed_at TIMESTAMPTZ,
      signed_at TIMESTAMPTZ,
      signer_name TEXT,
      signer_title TEXT,
      signer_email TEXT,
      signer_ip TEXT,
      signer_user_agent TEXT,
      signed_html TEXT,
      signed_hash TEXT,
      voided_at TIMESTAMPTZ,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS licensing_contracts_token_idx ON licensing_contracts (invite_token_hash) WHERE invite_token_hash IS NOT NULL`);
  await query(`
    CREATE TABLE IF NOT EXISTS contract_events (
      id SERIAL PRIMARY KEY,
      contract_id INTEGER NOT NULL REFERENCES licensing_contracts(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor TEXT,
      details JSONB,
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Titles in each licensor's catalog, with the window they were on the service (earns only inside it).
  await query(`
    CREATE TABLE IF NOT EXISTS contract_titles (
      id SERIAL PRIMARY KEY,
      contract_id INTEGER NOT NULL REFERENCES licensing_contracts(id) ON DELETE RESTRICT,
      video_id INTEGER NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      removed_at TIMESTAMPTZ,
      added_by TEXT,
      removed_by TEXT,
      added_notice_sent_at TIMESTAMPTZ,
      removed_notice_sent_at TIMESTAMPTZ
    )
  `);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS contract_titles_one_active_idx ON contract_titles (video_id) WHERE removed_at IS NULL`);
  await query(`CREATE INDEX IF NOT EXISTS contract_titles_contract_idx ON contract_titles (contract_id)`);

  // Licensor portal: one-time sign-in links and sessions (only hashes of tokens are stored).
  await query(`
    CREATE TABLE IF NOT EXISTS portal_login_tokens (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS portal_sessions (
      token_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ
    )
  `);

  // Payouts are sent manually from Relay and recorded here (transfer reference, date, who recorded it).
  await query(`
    CREATE TABLE IF NOT EXISTS payout_batches (
      id SERIAL PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'pending_review',
      total_cents INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      sent_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS payouts (
      id SERIAL PRIMARY KEY,
      batch_id INTEGER NOT NULL REFERENCES payout_batches(id) ON DELETE CASCADE,
      licensor_id INTEGER NOT NULL REFERENCES licensors(id),
      amount_cents INTEGER NOT NULL,
      statement_ids INTEGER[] NOT NULL,
      periods TEXT[] NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_review',
      reference TEXT,
      paid_by TEXT,
      failure_reason TEXT,
      paid_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // The tables were first created with Trolley fields; add the manual-payment fields where they already exist.
  await query(`ALTER TABLE payouts ADD COLUMN IF NOT EXISTS reference TEXT`);
  await query(`ALTER TABLE payouts ADD COLUMN IF NOT EXISTS paid_by TEXT`);

  // Licensor tax forms (W-9 / W-8). Files live under the private "tax-forms/" prefix, never served by
  // the public image proxy; every admin download and review is logged.
  await query(`
    CREATE TABLE IF NOT EXISTS tax_forms (
      id SERIAL PRIMARY KEY,
      licensor_id INTEGER NOT NULL REFERENCES licensors(id) ON DELETE CASCADE,
      form_type TEXT NOT NULL,
      file_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'received',
      review_note TEXT,
      uploaded_by TEXT NOT NULL,
      uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS tax_form_access_log (
      id SERIAL PRIMARY KEY,
      tax_form_id INTEGER NOT NULL REFERENCES tax_forms(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Licensor bank accounts for manual Relay payouts. Routing and account numbers are AES-256-GCM
  // encrypted in the app; only the last 4 digits are stored readable. New details need admin verification.
  await query(`
    CREATE TABLE IF NOT EXISTS bank_accounts (
      id SERIAL PRIMARY KEY,
      licensor_id INTEGER NOT NULL REFERENCES licensors(id) ON DELETE CASCADE,
      holder_name TEXT NOT NULL,
      bank_name TEXT NOT NULL,
      account_type TEXT NOT NULL,
      routing_enc TEXT NOT NULL,
      account_enc TEXT NOT NULL,
      account_last4 TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_verification',
      submitted_by TEXT NOT NULL,
      submitted_ip TEXT,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      verified_by TEXT,
      verified_at TIMESTAMPTZ,
      superseded_at TIMESTAMPTZ
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS bank_access_log (
      id SERIAL PRIMARY KEY,
      bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query("ALTER TABLE licensors ALTER COLUMN company_name DROP NOT NULL");
  console.log("DB migrations complete.");
}
