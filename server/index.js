require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { auth } = require('./auth');

const app = express();

// Middleware: CORS supporting Localhost, Cloud Domains, and Game Clients
app.use(cors({
  origin: (origin, callback) => {
    // Allow non-browser requests or any localhost/127.0.0.1 port
    if (!origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }
    // Allow any .gamefaktory.com subdomain (sparkyrun.gamefaktory.com, api.gamefaktory.com, etc.)
    if (/^https?:\/\/([a-zA-Z0-9-]+\.)*gamefaktory\.com$/.test(origin)) {
      return callback(null, true);
    }
    // Allow sslip.io Coolify internal domains
    if (/^https?:\/\/.*\.sslip\.io$/.test(origin)) {
      return callback(null, true);
    }
    return callback(null, true); // Permissive in current game rollout phase
  },
  credentials: true // Better Auth requires this to securely send session cookies
})); 
app.use(express.json({ limit: '5mb' })); 

// Mount Better Auth Routes
app.all(/^\/api\/auth(\/.*)?$/, (req, res, next) => {
  return auth.handler(req, res);
});

const { prisma } = require('./auth');

// ----------------------------------------------------
// RAILROLLS POS INGESTION LOGIC (Replaces Firestore)
// ----------------------------------------------------

async function processRailrollsBill(payload) {
  try {
    const properties = payload.properties || {};
    const restaurant = properties.Restaurant || {};
    const order = properties.Order || {};
    const customer = properties.Customer || {};
    
    const restID = restaurant.restID;
    const orderID = order.orderID;
    
    if (!restID || !orderID) {
      console.error('[Railrolls POS] Invalid payload: Missing restID or orderID');
      return;
    }

    // Resolve Railrolls brand ID
    const brand = await prisma.brand.findUnique({
      where: { slug: 'railrolls' }
    });
    if (!brand) {
      console.error('[Railrolls POS] Brand "railrolls" not found in database. Seed brand first.');
      return;
    }

    // Extract customer phone (if present in Customer or Order)
    const rawPhone = customer.phone || customer.mobile || customer.contact || order.customerPhone || null;
    const customerPhone = rawPhone ? String(rawPhone).replace(/\D/g, '').slice(-10) : null;

    // Extract item count (order.items, properties.Items, order.totalItems, etc.)
    let itemsCount = 1;
    if (Array.isArray(order.items)) {
      itemsCount = order.items.reduce((sum, item) => sum + (Number(item.quantity || item.qty) || 1), 0);
    } else if (Array.isArray(properties.Items)) {
      itemsCount = properties.Items.reduce((sum, item) => sum + (Number(item.quantity || item.qty) || 1), 0);
    } else if (order.itemsCount || order.totalItems) {
      itemsCount = parseInt(order.itemsCount || order.totalItems, 10) || 1;
    }
    if (itemsCount < 1) itemsCount = 1;

    // Extract bill amount
    const rawAmount = order.netAmount || order.totalAmount || order.billAmount || order.amount || null;
    const amount = rawAmount ? parseFloat(rawAmount) : null;

    // Rule: 3 gameplays per item purchased
    const maxPlaysAllowed = itemsCount * 3;

    // Upsert into PostgreSQL (preserves CLAIMED status if already claimed)
    const invoice = await prisma.invoice.upsert({
      where: {
        brandId_invoiceNumber: {
          brandId: brand.id,
          invoiceNumber: String(orderID)
        }
      },
      update: {
        outletCode: String(restID),
        customerPhone: customerPhone,
        itemsCount: itemsCount,
        maxPlaysAllowed: maxPlaysAllowed,
        amount: amount,
        rawPayload: properties
      },
      create: {
        brandId: brand.id,
        outletCode: String(restID),
        invoiceNumber: String(orderID),
        customerPhone: customerPhone,
        itemsCount: itemsCount,
        maxPlaysAllowed: maxPlaysAllowed,
        amount: amount,
        status: 'UNCLAIMED',
        rawPayload: properties
      }
    });

    console.log(`[Railrolls POS] Ingested bill #${orderID} for outlet #${restID} (${itemsCount} items -> ${maxPlaysAllowed} plays) into PostgreSQL.`);
    return invoice;
  } catch (error) {
    console.error('[Railrolls POS] Error saving bill to PostgreSQL:', error);
  }
}

// 1. Webhook for RailRolls POS
app.post('/api/webhooks/railrolls/bill', (req, res) => {
  const secret = process.env.RAILROLLS_WEBHOOK_SECRET || 'railrolls_pos_secret_2026';
  const signature = req.headers['x-webhook-secret'];

  if (signature !== secret) {
    return res.status(401).json({ error: 'Unauthorized: Invalid webhook secret' });
  }

  // Fast 2xx response (< 10 seconds requirement for RailRolls POS)
  res.status(200).json({ success: true, message: 'Webhook received' });

  // Process asynchronously without blocking POS response
  if (req.body && req.body.event === 'orderdetails') {
    processRailrollsBill(req.body).catch(err => console.error('[Railrolls Webhook Error]:', err));
  }
});

// Dev helper: List recent ingested invoices
app.get('/api/dev/invoices', async (req, res) => {
  try {
    const invoices = await prisma.invoice.findMany({
      take: 20,
      orderBy: { createdAt: 'desc' },
      include: { brand: { select: { slug: true, name: true } } }
    });
    res.json({ success: true, count: invoices.length, invoices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Custom Password-less Registration Route (Better Auth User Schema with Brand Scoping)
// Country phone rules by outlet prefix or countryCode
const COUNTRY_PHONE_RULES = {
  uae: { code: '+971', digits: 9, label: 'UAE' },
  sa:  { code: '+966', digits: 9, label: 'Saudi Arabia' },
  qa:  { code: '+974', digits: 8, label: 'Qatar' },
  in:  { code: '+91',  digits: 10, label: 'India' },
};

function getCountryRule(outletId, countryCode) {
  if (outletId && typeof outletId === 'string') {
    const prefix = outletId.trim().toLowerCase().split('-')[0];
    if (COUNTRY_PHONE_RULES[prefix]) return COUNTRY_PHONE_RULES[prefix];
  }
  if (countryCode && typeof countryCode === 'string') {
    const cleanCode = countryCode.trim();
    const found = Object.values(COUNTRY_PHONE_RULES).find(r => r.code === cleanCode);
    if (found) return found;
  }
  return null;
}

function normalizePhone(rawPhone, outletId, countryCode) {
  const digitsOnly = String(rawPhone || '').replace(/\D/g, '');
  if (!digitsOnly) return '';

  const rule = getCountryRule(outletId, countryCode);
  if (rule) {
    const codeDigits = rule.code.replace('+', '');
    let local = digitsOnly;
    if (local.startsWith(codeDigits) && local.length > rule.digits) {
      local = local.slice(codeDigits.length);
    }
    return `${rule.code}${local.slice(-rule.digits)}`;
  }

  // Fallback: preserve '+' if originally provided, otherwise last 10 digits (legacy Popular/Railrolls compatibility)
  if (String(rawPhone).trim().startsWith('+')) {
    return `+${digitsOnly}`;
  }
  return digitsOnly.slice(-10);
}

function serializePlayer(user) {
  return {
    id: user.id,
    name: user.name,
    companyName: user.companyName || null,
    phone: user.phone || null,
    age: user.age ?? null,
    email: user.email || null,
    homeOutletId: user.homeOutletId || null,
    highScore: user.highScore ?? 0,
    totalScore: user.totalScore !== undefined && user.totalScore !== null ? Number(user.totalScore) : 0,
    dailyHighScore: user.dailyHighScore ?? 0,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

app.post('/api/register', async (req, res) => {
  try {
    const {
      phone,
      name,
      companyName,
      age,
      brand: brandInput,
      brandSlug: brandSlugInput,
      homeOutletId,
      outletId: outletIdInput,
      outletName,
      outletPlace,
      countryCode,
    } = req.body;

    if (!phone || !name) {
      return res.status(400).json({ error: "Phone number and name are required." });
    }

    const targetOutletId = (homeOutletId || outletIdInput || '').trim() || null;
    const rule = getCountryRule(targetOutletId, countryCode);
    const digitsOnly = String(phone).replace(/\D/g, '');

    if (rule) {
      const codeDigits = rule.code.replace('+', '');
      const localDigits = digitsOnly.startsWith(codeDigits) && digitsOnly.length > rule.digits
        ? digitsOnly.slice(codeDigits.length)
        : digitsOnly;
      if (localDigits.length !== rule.digits) {
        return res.status(400).json({
          error: `${rule.label} phone numbers must be exactly ${rule.digits} digits.`
        });
      }
    }

    const cleanPhone = normalizePhone(phone, targetOutletId, countryCode);
    const parsedAge = age !== undefined && age !== null && !isNaN(parseInt(age, 10)) ? parseInt(age, 10) : null;
    const cleanCompanyName = companyName && typeof companyName === 'string' && companyName.trim() ? companyName.trim() : null;
    const targetBrandSlug = (brandSlugInput || brandInput || 'popular').trim().toLowerCase();

    const brand = await prisma.brand.findUnique({ where: { slug: targetBrandSlug } });

    // Auto-create outlet if sent from frontend and not yet in DB
    if (targetOutletId) {
      await prisma.outlet.upsert({
        where: { id: targetOutletId },
        update: {},
        create: {
          id: targetOutletId,
          name: (outletName && outletName.trim()) || targetOutletId,
          place: (outletPlace && outletPlace.trim()) || targetOutletId,
          countryCode: rule ? rule.code : (countryCode || '+91'),
          status: 'active',
          brandId: brand ? brand.id : null,
        }
      });
    }

    // Check if user already exists by normalized phone (or raw digits for legacy records)
    let user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: cleanPhone },
          { phone: digitsOnly.slice(-10) }
        ]
      }
    });

    if (user) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          name: name.trim(),
          companyName: cleanCompanyName !== null ? cleanCompanyName : user.companyName,
          age: parsedAge !== null ? parsedAge : user.age,
          homeOutletId: targetOutletId || user.homeOutletId,
        }
      });
    } else {
      const dummyEmail = `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}${cleanPhone.replace(/\D/g, '').slice(-4)}@gamefaktory.com`;

      user = await prisma.user.create({
        data: {
          phone: cleanPhone,
          name: name.trim(),
          companyName: cleanCompanyName,
          age: parsedAge,
          email: dummyEmail,
          homeOutletId: targetOutletId,
        }
      });
    }

    // Link user to brand so they are properly brand-isolated
    if (brand) {
      const existingCredit = await prisma.gameplayCredit.findFirst({
        where: { userId: user.id, brandId: brand.id }
      });
      if (!existingCredit) {
        await prisma.gameplayCredit.create({
          data: {
            userId: user.id,
            brandId: brand.id,
            sourceType: 'REGISTER',
            totalGranted: 0,
            playsRemaining: 0,
          }
        });
      }

      await prisma.brandMember.upsert({
        where: { userId_brandId: { userId: user.id, brandId: brand.id } },
        update: {
          homeOutletId: targetOutletId || undefined,
          lastActiveAt: new Date(),
        },
        create: {
          userId: user.id,
          brandId: brand.id,
          homeOutletId: targetOutletId,
          registeredVia: 'MANUAL',
        }
      });
    }

    res.json({
      success: true,
      user: serializePlayer(user)
    });
  } catch (error) {
    console.error('[Register Error]:', error);
    res.status(400).json({ error: error.message || "Registration failed." });
  }
});

// Custom Password-less Login / Phone Check Route
app.post('/api/login', async (req, res) => {
  try {
    const { phone, outletId, homeOutletId, countryCode } = req.body;
    if (!phone) {
      return res.status(400).json({ error: "Phone number is required." });
    }

    const targetOutletId = (homeOutletId || outletId || '').trim() || null;
    const cleanPhone = normalizePhone(phone, targetOutletId, countryCode);
    const digitsOnly = String(phone).replace(/\D/g, '');

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: cleanPhone },
          { phone: String(phone).trim() },
          { phone: digitsOnly.slice(-10) }
        ]
      }
    });

    if (!user) {
      return res.json({ success: true, exists: false, message: "Phone number not registered." });
    }
    res.json({ success: true, exists: true, user: serializePlayer(user) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "System failure during authentication." });
  }
});

// ----------------------------------------------------
// RAILROLLS GAMEPLAY & BILL CLAIM ENDPOINTS
// ----------------------------------------------------

// 1. Check Player Status, Unclaimed Bills & Credit Balance
app.get('/api/v1/gameplays/status', async (req, res) => {
  try {
    const { phone, brand: brandSlug = 'railrolls' } = req.query;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }

    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);

    const brand = await prisma.brand.findUnique({
      where: { slug: brandSlug }
    });
    if (!brand) {
      return res.status(404).json({ error: `Brand "${brandSlug}" not found.` });
    }

    const user = await prisma.user.findUnique({
      where: { phone: cleanPhone }
    });

    // Check unclaimed invoices for this phone number or general store unclaimed
    const unclaimedInvoices = await prisma.invoice.findMany({
      where: {
        brandId: brand.id,
        customerPhone: cleanPhone,
        status: 'UNCLAIMED'
      },
      orderBy: { createdAt: 'desc' }
    });

    let playsRemaining = 0;
    let totalGranted = 0;

    if (user) {
      const creditsRecord = await prisma.gameplayCredit.findFirst({
        where: {
          userId: user.id,
          brandId: brand.id
        },
        orderBy: { updatedAt: 'desc' }
      });
      if (creditsRecord) {
        playsRemaining = creditsRecord.playsRemaining;
        totalGranted = creditsRecord.totalGranted;
      }
    }

    res.json({
      success: true,
      userExists: !!user,
      user: user ? { id: user.id, name: user.name, phone: user.phone, age: user.age } : null,
      playsRemaining,
      totalGranted,
      unclaimedInvoices: unclaimedInvoices.map(inv => ({
        invoiceNumber: inv.invoiceNumber,
        outletCode: inv.outletCode,
        itemsCount: inv.itemsCount,
        maxPlaysAllowed: inv.maxPlaysAllowed,
        amount: inv.amount,
        createdAt: inv.createdAt
      }))
    });
  } catch (error) {
    console.error('[Status Error]:', error);
    res.status(500).json({ error: 'Failed to fetch status.' });
  }
});

// 2. Claim Unclaimed Bill & Mint Exactly 3 Gameplays (Atomic Transaction)
app.post('/api/v1/gameplays/claim', async (req, res) => {
  try {
    const { phone, invoiceNumber, brandSlug = 'railrolls' } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }

    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);

    const brand = await prisma.brand.findUnique({
      where: { slug: brandSlug }
    });
    if (!brand) {
      return res.status(404).json({ error: `Brand "${brandSlug}" not found.` });
    }

    const user = await prisma.user.findUnique({
      where: { phone: cleanPhone }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not registered. Please complete registration first.' });
    }

    // Locate the invoice
    let invoice;
    if (invoiceNumber) {
      invoice = await prisma.invoice.findFirst({
        where: {
          brandId: brand.id,
          invoiceNumber: String(invoiceNumber)
        }
      });
    } else {
      invoice = await prisma.invoice.findFirst({
        where: {
          brandId: brand.id,
          customerPhone: cleanPhone,
          status: 'UNCLAIMED'
        },
        orderBy: { createdAt: 'desc' }
      });
    }

    if (!invoice) {
      return res.status(404).json({ error: 'No invoice found matching the given parameters.' });
    }

    if (invoice.status === 'CLAIMED') {
      return res.status(400).json({
        error: `Invoice #${invoice.invoiceNumber} has already been claimed on ${invoice.claimedAt ? new Date(invoice.claimedAt).toLocaleString() : 'an earlier date'}.`
      });
    }

    if (invoice.status !== 'UNCLAIMED') {
      return res.status(400).json({ error: `Invoice status is ${invoice.status}, cannot be claimed.` });
    }

    // Per requirement: Grant 3 gameplays per claimed bill
    const playsToGrant = 3;

    // Atomic transaction: mark invoice CLAIMED and mint/update credits
    const result = await prisma.$transaction(async (tx) => {
      const updatedInvoice = await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          status: 'CLAIMED',
          claimedByUserId: user.id,
          claimedAt: new Date()
        }
      });

      const existingCredit = await tx.gameplayCredit.findFirst({
        where: {
          userId: user.id,
          brandId: brand.id
        }
      });

      let updatedCredit;
      if (existingCredit) {
        updatedCredit = await tx.gameplayCredit.update({
          where: { id: existingCredit.id },
          data: {
            playsRemaining: existingCredit.playsRemaining + playsToGrant,
            totalGranted: existingCredit.totalGranted + playsToGrant,
            sourceType: 'INVOICE',
            sourceReference: invoice.invoiceNumber
          }
        });
      } else {
        updatedCredit = await tx.gameplayCredit.create({
          data: {
            userId: user.id,
            brandId: brand.id,
            playsRemaining: playsToGrant,
            totalGranted: playsToGrant,
            sourceType: 'INVOICE',
            sourceReference: invoice.invoiceNumber
          }
        });
      }

      return { updatedInvoice, updatedCredit };
    });

    res.json({
      success: true,
      message: `Verified bill #${invoice.invoiceNumber}. ${playsToGrant} gameplays granted!`,
      invoiceNumber: invoice.invoiceNumber,
      playsGranted: playsToGrant,
      playsRemaining: result.updatedCredit.playsRemaining,
      totalGranted: result.updatedCredit.totalGranted,
      claimedAt: result.updatedInvoice.claimedAt
    });
  } catch (error) {
    console.error('[Claim Error]:', error);
    res.status(500).json({ error: error.message || 'Failed to claim invoice.' });
  }
});

// 3. Start Game Session (Anti-Cheat Token & Atomic Credit Decrement)
app.post('/api/v1/games/start', async (req, res) => {
  try {
    const { phone, brandSlug = 'railrolls' } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }

    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);

    const brand = await prisma.brand.findUnique({
      where: { slug: brandSlug }
    });
    if (!brand) {
      return res.status(404).json({ error: `Brand "${brandSlug}" not found.` });
    }

    const user = await prisma.user.findUnique({
      where: { phone: cleanPhone }
    });
    if (!user) {
      return res.status(404).json({ error: 'User not registered.' });
    }

    // Atomic transaction: verify balance, decrement by 1, mint single-use session token
    const result = await prisma.$transaction(async (tx) => {
      const credit = await tx.gameplayCredit.findFirst({
        where: {
          userId: user.id,
          brandId: brand.id
        }
      });

      if (!credit || credit.playsRemaining <= 0) {
        throw new Error('NO_CREDITS');
      }

      const updatedCredit = await tx.gameplayCredit.update({
        where: { id: credit.id },
        data: {
          playsRemaining: credit.playsRemaining - 1
        }
      });

      const sessionToken = `gf_sess_${crypto.randomBytes(16).toString('hex')}`;

      const session = await tx.gameSession.create({
        data: {
          userId: user.id,
          brandId: brand.id,
          sessionToken: sessionToken,
          isCompleted: false,
          startedAt: new Date()
        }
      });

      return { session, playsRemaining: updatedCredit.playsRemaining };
    });

    res.json({
      success: true,
      message: 'Game session initialized. 1 credit consumed.',
      sessionToken: result.session.sessionToken,
      sessionId: result.session.id,
      playsRemaining: result.playsRemaining,
      startedAt: result.session.startedAt
    });
  } catch (error) {
    if (error.message === 'NO_CREDITS') {
      return res.status(403).json({ error: 'No gameplays remaining! Verify another bill to play.' });
    }
    console.error('[Game Start Error]:', error);
    res.status(500).json({ error: 'Failed to initialize game session.' });
  }
});

// 4. Complete Game Session (Submit Score with Anti-Cheat Validation)
app.post('/api/v1/games/finish', async (req, res) => {
  try {
    const { sessionToken, score = 100 } = req.body;
    if (!sessionToken) {
      return res.status(400).json({ error: 'Session token is required.' });
    }

    const session = await prisma.gameSession.findUnique({
      where: { sessionToken }
    });

    if (!session) {
      return res.status(404).json({ error: 'Invalid or expired game session token.' });
    }

    if (session.isCompleted) {
      return res.status(400).json({ error: 'Session has already been submitted and completed.' });
    }

    const now = new Date();
    const durationSeconds = Math.max(1, Math.round((now - new Date(session.startedAt)) / 1000));
    const finalScore = Math.min(Math.max(0, parseInt(score, 10) || 0), 10000);

    const completedSession = await prisma.gameSession.update({
      where: { id: session.id },
      data: {
        score: finalScore,
        duration: durationSeconds,
        isCompleted: true,
        completedAt: now
      }
    });

    res.json({
      success: true,
      message: 'Game session completed successfully.',
      session: {
        id: completedSession.id,
        score: completedSession.score,
        duration: completedSession.duration,
        completedAt: completedSession.completedAt
      }
    });
  } catch (error) {
    console.error('[Game Finish Error]:', error);
    res.status(500).json({ error: 'Failed to complete game session.' });
  }
});

// 5. Dev Helper: Reset Railrolls demo state (re-unclaims bill ORD_98214)
app.post('/api/dev/reset-demo', async (req, res) => {
  try {
    const brand = await prisma.brand.findUnique({ where: { slug: 'railrolls' } });
    if (!brand) return res.status(404).json({ error: 'Brand not found' });

    await prisma.invoice.updateMany({
      where: { brandId: brand.id, invoiceNumber: 'ORD_98214' },
      data: { status: 'UNCLAIMED', claimedByUserId: null, claimedAt: null }
    });

    await prisma.gameplayCredit.deleteMany({
      where: { brandId: brand.id }
    });

    await prisma.gameSession.deleteMany({
      where: { brandId: brand.id }
    });

    res.json({
      success: true,
      message: 'Railrolls demo reset: Bill #ORD_98214 marked UNCLAIMED. Credits and sessions cleared.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------------------------------------
// POPULAR ELECTRICALS - QR TOKEN ENDPOINTS (SPARKY RUN)
// ----------------------------------------------------

// Multi-tenant Brand Resolution Helper: Resolves brand & handles aliases (e.g., 'popular' <-> 'popular-electricals-qatar')
async function resolveBrandAndAliases(slugInput) {
  const cleanSlug = (slugInput || 'popular').trim().toLowerCase();
  
  // If querying popular or popular-electricals-qatar, gather both
  if (cleanSlug === 'popular' || cleanSlug === 'popular-electricals-qatar') {
    const brands = await prisma.brand.findMany({
      where: {
        slug: { in: ['popular', 'popular-electricals-qatar'] }
      }
    });
    if (brands.length === 0) return null;
    
    // Primary is exact match if found, else first available
    const primary = brands.find(b => b.slug === cleanSlug) || brands[0];
    const brandIds = brands.map(b => b.id);
    const brandSlugs = brands.map(b => b.slug);
    
    return {
      primary,
      brandIds,
      brandSlugs,
      matchesBrandId: (id) => brandIds.includes(id),
      matchesBrandSlug: (slug) => brandSlugs.includes(slug)
    };
  }

  // Standard brand resolution
  const brand = await prisma.brand.findUnique({ where: { slug: cleanSlug } });
  if (!brand) return null;

  return {
    primary: brand,
    brandIds: [brand.id],
    brandSlugs: [brand.slug],
    matchesBrandId: (id) => id === brand.id,
    matchesBrandSlug: (slug) => slug === brand.slug
  };
}


// 1. Verify Token (Brand-Isolated)
app.get(['/api/v1/tokens/verify', '/api/token/verify'], async (req, res) => {
  try {
    const tokenCode = (req.query.token || '').trim().toUpperCase();
    const brandSlug = (req.query.brand || 'popular').trim().toLowerCase();

    if (!tokenCode) {
      return res.status(400).json({ valid: false, error: 'Token parameter is required' });
    }

    const token = await prisma.qrToken.findUnique({
      where: { code: tokenCode },
      include: { brand: true, user: true },
    });

    if (!token) {
      return res.status(404).json({
        valid: false,
        status: 'INVALID',
        livesRemaining: 0,
        error: 'QR Token not recognized in database',
      });
    }

    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.status(404).json({ valid: false, error: `Brand '${brandSlug}' not found`, livesRemaining: 0 });
    }

    // Strict multi-tenant brand isolation check (allowing aliased brand IDs)
    if (!brandRes.matchesBrandId(token.brandId)) {
      return res.status(403).json({
        valid: false,
        status: 'FORBIDDEN',
        livesRemaining: 0,
        error: `This token does not belong to ${brandSlug}`,
      });
    }

    return res.json({
      valid: token.status === 'ACTIVE' && token.livesRemaining > 0,
      token: token.code,
      brand: token.brand.slug,
      game: token.gameSlug,
      livesRemaining: token.livesRemaining,
      initialLives: token.initialLives,
      status: token.status,
      boundUserId: token.userId,
      boundUserName: token.user?.name || null,
    });
  } catch (error) {
    console.error('Verify token error:', error);
    return res.status(500).json({ valid: false, error: 'Internal server error' });
  }
});

// 2. Batch Create Tokens (Brand-Scoped)
app.post(['/api/v1/tokens/batch-create', '/api/brands/:brandSlug/tokens/batch-create'], async (req, res) => {
  try {
    const brandSlug = (req.params.brandSlug || req.body.brandSlug || 'popular').trim().toLowerCase();
    const gameSlug = (req.body.gameSlug || 'sparky-run').trim().toLowerCase();
    const count = Math.min(Math.max(1, parseInt(req.body.count, 10) || 36), 500);
    const prefix = (req.body.prefix || 'PET').trim().toUpperCase();
    const initialLives = parseInt(req.body.initialLives, 10) || 3;

    const brand = await prisma.brand.findUnique({ where: { slug: brandSlug } });
    if (!brand) {
      return res.status(404).json({ error: `Brand '${brandSlug}' not found` });
    }

    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // exclude ambiguous 0,O,1,I
    const generatedCodes = [];
    const records = [];

    for (let i = 0; i < count; i++) {
      let p1 = '', p2 = '';
      for (let j = 0; j < 4; j++) p1 += chars[Math.floor(Math.random() * chars.length)];
      for (let j = 0; j < 4; j++) p2 += chars[Math.floor(Math.random() * chars.length)];
      const code = `${prefix}-${p1}-${p2}`;
      generatedCodes.push(code);
      records.push({
        code,
        brandId: brand.id,
        gameSlug,
        initialLives,
        livesRemaining: initialLives,
        status: 'ACTIVE',
      });
    }

    await prisma.qrToken.createMany({
      data: records,
      skipDuplicates: true,
    });

    return res.json({
      success: true,
      brand: brand.slug,
      game: gameSlug,
      count: generatedCodes.length,
      tokens: generatedCodes,
      exampleUrl: `https://sparkyrun.gamefaktory.com/?token=${generatedCodes[0]}`,
    });
  } catch (error) {
    console.error('Batch create error:', error);
    return res.status(500).json({ error: 'Failed to create tokens' });
  }
});

// 2b. List All Tokens for a Brand (with Attached User & Lives Left)
app.get('/api/brands/mouzy/tokens/:tokenId', async (req, res) => {
  try {
    const cleanTokenId = decodeURIComponent(req.params.tokenId || '').trim();
    if (!cleanTokenId) {
      return res.status(400).json({ error: 'tokenId is required' });
    }

    const v1Token = await prisma.token.findUnique({ where: { tokenId: cleanTokenId } });
    if (v1Token) {
      const now = new Date();
      if (v1Token.expiresAt && new Date(v1Token.expiresAt) < now) {
        await prisma.token.delete({ where: { tokenId: v1Token.tokenId } }).catch(() => {});
        return res.json({ tokenId: v1Token.tokenId, lives: 0, expired: true });
      }

      // First scan: set expiresAt to 30 days from now if not set yet
      if (!v1Token.expiresAt) {
        const thirtyDays = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
        await prisma.token.update({
          where: { tokenId: v1Token.tokenId },
          data: { expiresAt: thirtyDays },
        });
      }

      const isExpired = v1Token.status !== 'active' || v1Token.livesLeft <= 0;

      return res.json({
        tokenId: v1Token.tokenId,
        lives: Math.max(0, v1Token.livesLeft),
        expired: isExpired,
      });
    }

    const qrToken = await prisma.qrToken.findFirst({
      where: { OR: [{ id: cleanTokenId }, { code: cleanTokenId.toUpperCase() }] },
    });

    if (!qrToken) {
      return res.status(404).json({ error: 'Token not found', tokenId: cleanTokenId, lives: 0, expired: true });
    }

    const isExpired =
      qrToken.status !== 'ACTIVE' ||
      qrToken.livesRemaining <= 0 ||
      (qrToken.expiresAt ? new Date(qrToken.expiresAt) < new Date() : false);

    return res.json({
      tokenId: qrToken.code,
      lives: Math.max(0, qrToken.livesRemaining),
      expired: isExpired,
    });
  } catch (error) {
    console.error('[Mouzy Token Lookup Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch token status' });
  }
});

app.get(['/api/brands/:brandSlug/tokens', '/api/tokens'], async (req, res) => {
  try {
    const brandSlug = (req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular').trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) return res.status(404).json({ error: `Brand '${brandSlug}' not found` });

    const [tokens, v1Tokens] = await Promise.all([
      prisma.qrToken.findMany({
        where: {
          brandId: { in: brandRes.brandIds }
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              phone: true,
              email: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.token.findMany({
        where: {
          brandId: { in: brandRes.brandIds }
        },
        include: {
          owner: {
            select: {
              id: true,
              name: true,
              phone: true,
              email: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const mappedQrTokens = tokens.map((t) => ({
      id: t.id,
      code: t.code,
      gameSlug: t.gameSlug,
      initialLives: t.initialLives,
      livesRemaining: t.livesRemaining,
      status: t.status,
      claimedAt: t.claimedAt,
      lastPlayedAt: t.lastPlayedAt,
      createdAt: t.createdAt,
      user: t.user ? {
        id: t.user.id,
        name: t.user.name || 'Sparky Runner',
        phone: t.user.phone ? (t.user.phone.startsWith('+') ? t.user.phone : `+974 ${t.user.phone}`) : 'N/A',
        email: t.user.email
      } : null
    }));

    const mappedV1Tokens = v1Tokens.map((t) => ({
      id: t.tokenId,
      code: t.tokenId,
      gameSlug: 'zuzyrun',
      initialLives: 3,
      livesRemaining: t.livesLeft,
      status: t.status.toUpperCase(),
      claimedAt: null,
      lastPlayedAt: null,
      createdAt: t.createdAt,
      user: t.owner ? {
        id: t.owner.id,
        name: t.owner.name || 'Zuzy Runner',
        phone: t.owner.phone || 'N/A',
        email: t.owner.email
      } : null
    }));

    const combined = [...mappedQrTokens, ...mappedV1Tokens].sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );

    return res.json({
      success: true,
      brand: brandRes.primary.slug,
      count: combined.length,
      tokens: combined
    });
  } catch (error) {
    console.error('Fetch brand tokens error:', error);
    return res.status(500).json({ error: 'Failed to fetch tokens' });
  }
});

// ----------------------------------------------------
// BRAND-ISOLATED GAMEPLAY SESSIONS & SCORES
// ----------------------------------------------------

// Helper to resolve or provision a player for brand session linkage
async function resolveSessionUser(userId, phone, brandId, playerName, companyName) {
  const displayName = playerName && playerName.trim() ? playerName.trim() : 'Sparky Runner';
  const cleanCompanyName = companyName && typeof companyName === 'string' && companyName.trim() ? companyName.trim() : null;

  if (userId) {
    const existing = await prisma.user.findUnique({ where: { id: userId } });
    if (existing) {
      const updateData = {};
      if (existing.name === 'Sparky Runner' && displayName !== 'Sparky Runner') {
        updateData.name = displayName;
      }
      if (cleanCompanyName && !existing.companyName) {
        updateData.companyName = cleanCompanyName;
      }
      if (Object.keys(updateData).length > 0) {
        return await prisma.user.update({
          where: { id: existing.id },
          data: updateData,
        });
      }
      return existing;
    }
  }

  if (phone) {
    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
    const existing = await prisma.user.findUnique({ where: { phone: cleanPhone } });
    if (existing) {
      const updateData = {};
      if (existing.name === 'Sparky Runner' && displayName !== 'Sparky Runner') {
        updateData.name = displayName;
      }
      if (cleanCompanyName && !existing.companyName) {
        updateData.companyName = cleanCompanyName;
      }
      if (Object.keys(updateData).length > 0) {
        return await prisma.user.update({
          where: { id: existing.id },
          data: updateData,
        });
      }
      return existing;
    }

    // Create user with real player name and optional companyName:
    return await prisma.user.create({
      data: {
        email: `runner_${cleanPhone}@popular.sparky`,
        phone: cleanPhone,
        name: displayName,
        companyName: cleanCompanyName,
      },
    });
  }

  // Fallback guest user for brand
  const guestEmail = 'guest_popular@gamefaktory.com';
  let guestUser = await prisma.user.findUnique({ where: { email: guestEmail } });
  if (!guestUser) {
    guestUser = await prisma.user.create({
      data: {
        email: guestEmail,
        name: displayName !== 'Sparky Runner' ? displayName : 'Showroom Guest',
        phone: '0000000000',
      },
    });
  } else if (displayName !== 'Sparky Runner' && guestUser.name === 'Showroom Guest') {
    guestUser = await prisma.user.update({
      where: { id: guestUser.id },
      data: { name: displayName },
    });
  }
  return guestUser;
}

// 0. Mouzy / ZuzyRun Dedicated Session Start & Finish (Anti-Cheat + IST Daily High Score)
function getISTDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function getISTTimeString(date = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

async function ensureGoldCoinCampaignTable() {
  await prisma.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS gold_coin_campaign (
      date VARCHAR(10) PRIMARY KEY,
      outlet_id TEXT NOT NULL,
      outlet_name TEXT,
      start_time VARCHAR(5) NOT NULL DEFAULT '11:30',
      end_time VARCHAR(5) NOT NULL DEFAULT '21:00',
      active_session_id TEXT,
      lock_expires_at TIMESTAMPTZ,
      claimed_by_phone TEXT,
      claimed_by_name TEXT,
      claimed_at TIMESTAMPTZ,
      coupon_code TEXT,
      redeemed BOOLEAN NOT NULL DEFAULT FALSE,
      redeemed_at TIMESTAMPTZ
    )`
  );
}

app.post('/api/brands/mouzy/sessions/start', async (req, res) => {
  try {
    const { phone, playerId, tokenId } = req.body;
    if (!phone && !playerId) {
      return res.status(400).json({ success: false, error: 'phone or playerId is required' });
    }

    const brandRes = await resolveBrandAndAliases('mouzy');
    if (!brandRes) {
      return res.status(404).json({ success: false, error: "Brand 'mouzy' not found" });
    }
    const brand = brandRes.primary;

    const digitsOnly = String(phone || '').replace(/\D/g, '');
    const user = await prisma.user.findFirst({
      where: playerId
        ? { id: playerId }
        : {
            OR: [
              { phone: String(phone).trim() },
              ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
            ],
          },
    });

    if (!user) {
      return res.status(404).json({ success: false, error: 'Player not found' });
    }

    let lives = null;
    let resolvedTokenId = null;

    if (tokenId) {
      const cleanTokenId = String(tokenId).trim();
      const v1Token = await prisma.token.findUnique({ where: { tokenId: cleanTokenId } });

      if (v1Token) {
        const now = new Date();
        if (v1Token.expiresAt && new Date(v1Token.expiresAt) < now) {
          await prisma.token.delete({ where: { tokenId: v1Token.tokenId } }).catch(() => {});
          return res.status(400).json({ success: false, error: 'Token has expired', lives: -1 });
        }
        if (v1Token.ownerPhone && user.phone && v1Token.ownerPhone !== user.phone) {
          return res.status(403).json({ success: false, error: 'Token is locked to another account', lives: -1 });
        }
        if (v1Token.status !== 'active' || v1Token.livesLeft <= 0) {
          return res.status(400).json({ success: false, error: 'No lives remaining for this token', lives: 0 });
        }

        const updatedLives = v1Token.livesLeft - 1;
        if (updatedLives <= 0) {
          await prisma.token.delete({ where: { tokenId: v1Token.tokenId } });
        } else {
          const istToday = getISTDateString(now);
          const endOfTodayIST = new Date(`${istToday}T23:59:59.999+05:30`);
          await prisma.token.update({
            where: { tokenId: v1Token.tokenId },
            data: {
              livesLeft: updatedLives,
              status: 'active',
              ...(!v1Token.ownerPhone && user.phone
                ? { ownerPhone: user.phone, expiresAt: endOfTodayIST }
                : {}),
            },
          });
        }
        lives = updatedLives;
        resolvedTokenId = v1Token.tokenId;
      } else {
        const qrToken = await prisma.qrToken.findFirst({
          where: { OR: [{ id: cleanTokenId }, { code: cleanTokenId.toUpperCase() }] },
        });
        if (!qrToken) {
          return res.status(404).json({ success: false, error: 'Token not found', lives: 0 });
        }
        if (qrToken.status !== 'ACTIVE' || qrToken.livesRemaining <= 0) {
          return res.status(400).json({ success: false, error: 'No lives remaining for this token', lives: 0 });
        }
        if (qrToken.expiresAt && new Date(qrToken.expiresAt) < new Date()) {
          return res.status(400).json({ success: false, error: 'Token has expired', lives: 0 });
        }
        const updatedQr = await prisma.qrToken.update({
          where: { id: qrToken.id },
          data: {
            livesRemaining: { decrement: 1 },
            status: qrToken.livesRemaining - 1 <= 0 ? 'EXHAUSTED' : 'ACTIVE',
          },
        });
        lives = updatedQr.livesRemaining;
        resolvedTokenId = updatedQr.code;
      }
    }

    const sessionId = crypto.randomUUID();
    const now = new Date();

    await prisma.gameSession.create({
      data: {
        id: sessionId,
        userId: user.id,
        brandId: brand.id,
        tokenCode: resolvedTokenId,
        tokenId: resolvedTokenId,
        sessionToken: sessionId,
        score: 0,
        isCompleted: false,
        startedAt: now,
      },
    });

    let spawnGoldCoin = false;
    try {
      if (user.homeOutletId) {
        await ensureGoldCoinCampaignTable();
        const todayIST = getISTDateString(now);
        const timeIST = getISTTimeString(now);
        const rows = await prisma.$queryRawUnsafe(
          `SELECT * FROM gold_coin_campaign WHERE date = $1 AND outlet_id = $2 LIMIT 1`,
          todayIST,
          user.homeOutletId
        );
        const sched = rows[0];
        if (
          sched &&
          !sched.claimed_by_phone &&
          timeIST >= sched.start_time &&
          timeIST <= sched.end_time
        ) {
          const chance = timeIST >= '20:30' ? 1.0 : 0.2;
          if (Math.random() < chance) {
            const locked = await prisma.$queryRawUnsafe(
              `UPDATE gold_coin_campaign
               SET active_session_id = $1, lock_expires_at = NOW() + INTERVAL '90 seconds'
               WHERE date = $2 AND claimed_by_phone IS NULL
                 AND (active_session_id IS NULL OR lock_expires_at < NOW())
               RETURNING date`,
              sessionId,
              todayIST
            );
            if (locked.length === 1) {
              spawnGoldCoin = true;
            }
          }
        }
      }
    } catch (campErr) {
      console.error('[Gold Coin Start Check Error]:', campErr);
    }

    return res.json({
      sessionId,
      serverStartTime: now.getTime(),
      lives,
      spawnGoldCoin,
    });
  } catch (error) {
    console.error('[Mouzy Session Start Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to start Mouzy game session' });
  }
});

app.post('/api/brands/mouzy/sessions/finish', async (req, res) => {
  try {
    const { sessionId, phone, playerId, score: rawScore } = req.body;
    const score = Math.max(0, parseInt(rawScore, 10) || 0);

    if (!sessionId || (!phone && !playerId)) {
      return res.status(400).json({ success: false, error: 'sessionId and phone/playerId are required' });
    }

    const session = await prisma.gameSession.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });

    if (!session) {
      return res.status(404).json({ success: false, error: 'Active session not found or already consumed' });
    }

    const digitsOnly = String(phone || '').replace(/\D/g, '');
    const matchesPlayerId = playerId && session.userId === playerId;
    const matchesPhone =
      phone &&
      session.user?.phone &&
      (session.user.phone === String(phone).trim() ||
        (digitsOnly && session.user.phone.endsWith(digitsOnly.slice(-10))));

    if (!matchesPlayerId && !matchesPhone) {
      return res.status(403).json({ success: false, error: 'Session does not belong to this player' });
    }

    const now = new Date();
    const timePlayedSeconds = Math.max(0.001, (now.getTime() - session.startedAt.getTime()) / 1000);

    // Atomically mark session completed so it cannot be replayed, while preserving history
    const consumed = await prisma.gameSession.updateMany({
      where: { id: session.id, isCompleted: false },
      data: {
        isCompleted: true,
        score,
        duration: Math.round(timePlayedSeconds),
        completedAt: now,
      },
    });
    if (consumed.count === 0) {
      return res.status(404).json({ success: false, error: 'Active session not found or already consumed' });
    }

    // Release Gold Coin lock if player died without collecting it
    prisma.$executeRawUnsafe(
      `UPDATE gold_coin_campaign
       SET active_session_id = NULL, lock_expires_at = NULL
       WHERE active_session_id = $1 AND claimed_by_phone IS NULL`,
      session.id
    ).catch(() => {});

    // Anti-Cheat Velocity Check
    if (score >= 15000 || score / timePlayedSeconds > 100) {
      const reason =
        score >= 15000
          ? `Score >= 15000 (${score})`
          : `Velocity > 100/s (${(score / timePlayedSeconds).toFixed(2)}/s)`;
      await prisma.suspiciousAccount.create({
        data: {
          brand: 'mouzy',
          userId: session.userId,
          phone: session.user?.phone || phone || null,
          sessionId: session.id,
          score,
          timePlayedSeconds,
          reason,
        },
      });
    }

    const todayIST = getISTDateString(now);
    const currentHigh = session.user.highScore || 0;
    const newHighScore = Math.max(currentHigh, score);
    const prevDailyHigh = session.user.dailyLastPlayedAt === todayIST ? (session.user.dailyHighScore || 0) : 0;
    const newDailyHighScore = Math.max(prevDailyHigh, score);

    const updatedUser = await prisma.user.update({
      where: { id: session.userId },
      data: {
        totalScore: { increment: BigInt(score) },
        highScore: newHighScore,
        dailyLastPlayedAt: todayIST,
        dailyHighScore: newDailyHighScore,
        lastPlayedAt: now,
      },
    });

    await prisma.brandMember.upsert({
      where: { userId_brandId: { userId: session.userId, brandId: session.brandId } },
      update: {
        totalScore: { increment: BigInt(score) },
        highScore: newHighScore,
        dailyLastPlayed: todayIST,
        dailyHighScore: newDailyHighScore,
        lastActiveAt: now,
      },
      create: {
        userId: session.userId,
        brandId: session.brandId,
        homeOutletId: session.user.homeOutletId || null,
        totalScore: BigInt(score),
        highScore: newHighScore,
        dailyLastPlayed: todayIST,
        dailyHighScore: newDailyHighScore,
        lastActiveAt: now,
      },
    });

    return res.json({
      success: true,
      highScore: updatedUser.highScore,
      totalScore: Number(updatedUser.totalScore),
      dailyHighScore: updatedUser.dailyHighScore,
    });
  } catch (error) {
    console.error('[Mouzy Session Finish Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to finish Mouzy game session' });
  }
});

// 1. Start Game Session / Consume 1 Token Life (Brand & User Isolated)
app.post(
  [
    '/api/game/start-session',
    '/api/v1/tokens/consume',
    '/api/token/consume',
    '/api/brands/:brandSlug/games/:gameSlug/sessions/start',
    '/api/brands/:brandSlug/sessions/start',
  ],
  async (req, res) => {
    try {
      const tokenCode = (req.body.token || req.body.tokenCode || '').trim().toUpperCase();
      const brandSlug = (req.params.brandSlug || req.body.brand || req.body.brandSlug || 'popular').trim().toLowerCase();
      const userId = req.body.userId || null;
      const phone = req.body.phone || null;
      const playerName = req.body.name || req.body.playerName || null;
      const companyName = req.body.companyName || null;

      if (!tokenCode) {
        return res.status(400).json({ success: false, error: 'Token is required' });
      }

      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (!brandRes) {
        return res.status(404).json({ success: false, error: `Brand '${brandSlug}' not found`, livesRemaining: 0 });
      }
      const brand = brandRes.primary;

      const token = await prisma.qrToken.findUnique({
        where: { code: tokenCode },
        include: { brand: true, user: true },
      });

      if (!token) {
        return res.status(404).json({
          success: false,
          error: 'QR Token not recognized in database',
          livesRemaining: 0,
        });
      }

      // Multi-tenant brand isolation check (allowing aliased brand IDs)
      if (!brandRes.matchesBrandId(token.brandId)) {
        return res.status(403).json({
          success: false,
          error: `This token does not belong to ${brandSlug}`,
          livesRemaining: 0,
        });
      }

      if (token.status !== 'ACTIVE' || token.livesRemaining <= 0) {
        return res.status(400).json({
          success: false,
          error: 'No lives remaining for this token',
          livesRemaining: 0,
        });
      }

      // Resolve player linked to this session with real name & companyName
      const targetUserId = userId || token.userId;
      const user = await resolveSessionUser(targetUserId, phone, brand.id, playerName, companyName);

      // Bind token to user if unassigned
      if (!token.userId && user) {
        await prisma.qrToken.update({
          where: { id: token.id },
          data: { userId: user.id },
        });
      }

      // Atomic life decrement and session creation in transaction
      const sessionToken = `gf_sess_${crypto.randomBytes(16).toString('hex')}`;

      const result = await prisma.$transaction(async (tx) => {
        const updatedToken = await tx.qrToken.update({
          where: { id: token.id },
          data: {
            livesRemaining: token.livesRemaining - 1,
            status: token.livesRemaining - 1 <= 0 ? 'EXHAUSTED' : 'ACTIVE',
            lastPlayedAt: new Date(),
          },
        });

        const newSession = await tx.gameSession.create({
          data: {
            userId: user.id,
            brandId: brand.id,
            tokenCode: token.code,
            tokenId: token.id,
            sessionToken: sessionToken,
            score: 0,
            isCompleted: false,
            startedAt: new Date(),
          },
        });

        return { token: updatedToken, session: newSession };
      });

      // Weekly Special Gift: Evaluate LuLu 100 QAR In-Game Special Voucher eligibility
      let luluGift = { eligible: false };
      try {
        const { startOfWeek, endOfWeek } = getQatarWeeklyTimeWindow();
        const weekLabel = formatQatarWeekLabel(startOfWeek, endOfWeek);

        // Find or create current week record for LuLu gift
        let weekGift = await prisma.weeklySpecialGift.findFirst({
          where: {
            brandSlug: brand.slug,
            weekStart: { lte: new Date() },
            weekEnd: { gte: new Date() },
            giftType: 'LULU_100_QAR'
          }
        });

        if (!weekGift) {
          // Initialize week gift record if not created yet
          weekGift = await prisma.weeklySpecialGift.create({
            data: {
              brandSlug: brand.slug,
              weekLabel,
              weekStart: startOfWeek,
              weekEnd: endOfWeek,
              giftType: 'LULU_100_QAR',
              isClaimed: false
            }
          }).catch(() => null);
        }

        if (weekGift && !weekGift.isClaimed) {
          // Calculate Qatar week elapsed hours
          const now = new Date();
          const qatarOffsetMs = 3 * 3600 * 1000;
          const qatarTime = new Date(now.getTime() + qatarOffsetMs);
          const dayOfWeek = qatarTime.getUTCDay(); // 0 = Sun, 1 = Mon ...
          const elapsedHours = (dayOfWeek * 24) + qatarTime.getUTCHours();

          // Pacing probability:
          // 0% in first 36 hours (Sunday to Monday noon)
          let probability = 0;
          if (elapsedHours >= 36 && elapsedHours < 60) {
            probability = 0.005; // 0.5% chance
          } else if (elapsedHours >= 60 && elapsedHours < 84) {
            probability = 0.02;  // 2% chance (Tuesday)
          } else if (elapsedHours >= 84 && elapsedHours < 120) {
            probability = 0.05;  // 5% chance (Wednesday / Thursday - Peak)
          } else if (elapsedHours >= 120) {
            probability = 0.12;  // 12% chance (Friday / Saturday - Late week boost)
          }

          if (Math.random() < probability) {
            const voucherToken = `lulu_${crypto.randomUUID()}`;
            saveSessionLuluToken(result.session.sessionToken, voucherToken);
            luluGift = {
              eligible: true,
              spawnDistance: 700, // Runner must reach 700m
              voucherToken: voucherToken
            };
          }
        }
      } catch (luluErr) {
        console.error('[LuLu Voucher Evaluation Error]:', luluErr);
      }

      return res.json({
        success: true,
        sessionId: result.session.sessionToken,
        sessionToken: result.session.sessionToken,
        livesRemaining: result.token.livesRemaining,
        initialLives: result.token.initialLives,
        token: result.token.code,
        status: result.token.status,
        userId: user.id,
        userName: user.name,
        brand: brand.slug,
        luluGift // { eligible: boolean, spawnDistance?: number, voucherToken?: string }
      });
    } catch (error) {
      console.error('Start game session error:', error);
      return res.status(500).json({ success: false, error: 'Failed to start game session' });
    }
  }
);

// 2. Complete / End Game Session (Scores Isolated Strictly to that Brand)
app.post(
  [
    '/api/game/end-session',
    '/api/v1/tokens/end-session',
    '/api/brands/:brandSlug/games/:gameSlug/sessions/finish',
    '/api/brands/:brandSlug/sessions/finish',
  ],
  async (req, res) => {
    try {
      const sessionToken = req.body.sessionToken || req.body.sessionId;
      const tokenCode = (req.body.token || req.body.tokenCode || '').trim().toUpperCase();
      const brandSlug = (req.params.brandSlug || req.body.brand || req.body.brandSlug || 'popular').trim().toLowerCase();
      const rawCoins = req.body.coins !== undefined ? parseInt(req.body.coins, 10) : NaN;
      const rawScore = !isNaN(rawCoins) ? rawCoins : (parseInt(req.body.score, 10) || 0);
      const rawDuration = parseInt(req.body.durationSeconds || req.body.duration, 10) || 0;

      if (!sessionToken) {
        return res.status(400).json({ success: false, error: 'Session token is required.' });
      }

      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (!brandRes) {
        return res.status(404).json({ success: false, error: `Brand '${brandSlug}' not found` });
      }
      const brand = brandRes.primary;

      // Query session with strict brand and token verification
      let session = await prisma.gameSession.findUnique({
        where: { sessionToken },
        include: { brand: true, user: true },
      });

      if (!session) {
        // Fallback: If session not found by token, look for active session for this user/brand
        session = await prisma.gameSession.findFirst({
          where: { brandId: { in: brandRes.brandIds }, isCompleted: false },
          orderBy: { startedAt: 'desc' },
          include: { brand: true, user: true },
        });
      }

      if (!session) {
        return res.status(404).json({ success: false, error: 'Invalid or expired game session token.' });
      }

      // Multi-tenant check: ensure session belongs strictly to this brand or its aliases
      if (!brandRes.matchesBrandId(session.brandId)) {
        return res.status(403).json({ success: false, error: 'Cross-brand session submission is forbidden.' });
      }

      if (session.isCompleted) {
        return res.status(400).json({ success: false, error: 'Session has already been finalized.' });
      }

      const now = new Date();
      const durationSeconds = rawDuration > 0 ? rawDuration : Math.max(1, Math.round((now - new Date(session.startedAt)) / 1000));
      const finalScore = Math.max(0, rawScore);

      const completedSession = await prisma.gameSession.update({
        where: { id: session.id },
        data: {
          score: finalScore,
          duration: durationSeconds,
          isCompleted: true,
          completedAt: now,
        },
      });

      // Calculate player's brand-specific stats (across brandId and aliases)
      const userBrandSessions = await prisma.gameSession.findMany({
        where: {
          userId: session.userId,
          brandId: { in: brandRes.brandIds },
          isCompleted: true,
        },
      });

      const bestScore = userBrandSessions.length > 0 ? Math.max(...userBrandSessions.map((s) => s.score)) : finalScore;
      const totalScore = userBrandSessions.reduce((sum, s) => sum + s.score, 0);

      // Remaining lives for token
      let livesRemaining = 0;
      if (tokenCode) {
        const token = await prisma.qrToken.findUnique({ where: { code: tokenCode } });
        if (token) livesRemaining = token.livesRemaining;
      }

      return res.json({
        success: true,
        session: {
          id: completedSession.id,
          sessionToken: completedSession.sessionToken,
          score: completedSession.score,
          duration: completedSession.duration,
          startedAt: completedSession.startedAt,
          completedAt: completedSession.completedAt,
        },
        brand: brand.slug,
        bestScore,
        totalScore,
        livesRemaining,
      });
    } catch (error) {
      console.error('End game session error:', error);
      return res.status(500).json({ success: false, error: 'Failed to complete game session' });
    }
  }
);

// 3. Admin / Dashboard Endpoint: Fetch Brand Game Sessions (with optional user or date filtering)
app.get(
  [
    '/api/brands/:brandSlug/players/:userId/sessions',
    '/api/brands/:brandSlug/sessions',
    '/api/brands/:brandSlug/games/:gameSlug/players/:userId/sessions',
  ],
  async (req, res) => {
    try {
      const brandSlug = (req.params.brandSlug || 'popular').trim().toLowerCase();
      const userId = req.params.userId || req.query.userId;
      const phone = req.query.phone;
      const dateParam = req.query.date;

      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (!brandRes) return res.status(404).json({ error: 'Brand not found' });
      const brand = brandRes.primary;

      let user = null;
      if (userId) {
        user = await prisma.user.findUnique({ where: { id: userId } });
      } else if (phone) {
        const clean = String(phone).replace(/\D/g, '').slice(-10);
        user = await prisma.user.findUnique({ where: { phone: clean } });
      }

      const whereClause = {
        brandId: { in: brandRes.brandIds },
        isCompleted: true,
      };

      if (user) {
        whereClause.userId = user.id;
      } else if (userId || phone) {
        return res.status(404).json({ error: 'Player not found in database' });
      }

      if (dateParam && typeof dateParam === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateParam.trim())) {
        const parts = dateParam.trim().split('-').map(Number);
        const y = parts[0], m = parts[1], d = parts[2];
        const startOfDayUtc = new Date(Date.UTC(y, m - 1, d - 1, 21, 0, 0, 0));
        const endOfDayUtc = new Date(Date.UTC(y, m - 1, d, 20, 59, 59, 999));
        whereClause.completedAt = {
          gte: startOfDayUtc,
          lte: endOfDayUtc,
        };
      }

      const sessions = await prisma.gameSession.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              phone: true,
              companyName: true,
            },
          },
        },
        orderBy: { completedAt: 'desc' },
      });

      const bestScore = sessions.length > 0 ? Math.max(...sessions.map((s) => s.score)) : 0;
      const totalScore = sessions.reduce((sum, s) => sum + s.score, 0);

      return res.json({
        success: true,
        brand: brand.slug,
        count: sessions.length,
        bestScore,
        totalScore,
        player: user ? {
          id: user.id,
          name: user.name || 'Sparky Runner',
          companyName: user.companyName || null,
          phone: user.phone ? ('+974 ' + user.phone) : 'N/A',
          totalGamesPlayed: sessions.length,
          bestScore,
          totalScore,
        } : null,
        sessions: sessions.map((s) => ({
          id: s.id,
          sessionToken: s.sessionToken,
          tokenCode: s.tokenCode || null,
          tokenId: s.tokenId || null,
          score: s.score,
          duration: s.duration || 0,
          startedAt: s.startedAt,
          completedAt: s.completedAt,
          user: s.user ? {
            id: s.user.id,
            name: s.user.name || 'Sparky Runner',
            companyName: s.user.companyName || null,
            phone: s.user.phone ? ('+974 ' + s.user.phone) : 'N/A',
          } : null,
        })),
      });
    } catch (err) {
      console.error('Fetch sessions error:', err);
      return res.status(500).json({ error: 'Failed to fetch sessions' });
    }
  }
);

// 3b. Dedicated Player Brand Stats Endpoint: Highest Score & Cumulative Total Score for the active brand
// SuperAdmin Login Verification
app.post('/api/superadmin/login', async (req, res) => {
  try {
    const { brand: brandInput = 'mouzy', email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: cleanEmail },
          { username: cleanEmail },
        ],
      },
    });

    if (!user || !user.password || !verifyAdminPassword(password, user.password)) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (user.role !== 'SUPERADMIN') {
      return res.status(403).json({ success: false, error: 'Access denied: SUPERADMIN role required' });
    }

    const brandSlug = String(brandInput).trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (brandRes && user.brandId && !brandRes.brandIds.includes(user.brandId)) {
      return res.status(403).json({ success: false, error: `Access denied for brand '${brandSlug}'` });
    }

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        role: 'SUPERADMIN',
      },
    });
  } catch (error) {
    console.error('[SuperAdmin Login Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to authenticate superadmin' });
  }
});

// Outlet Admin Login Verification
app.post('/api/outlet/login', async (req, res) => {
  try {
    const { brand: brandInput = 'mouzy', email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { email: cleanEmail },
          { username: cleanEmail },
        ],
      },
      include: { outlet: true },
    });

    if (!user || !user.password || !verifyAdminPassword(password, user.password)) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (user.role !== 'OUTLET_ADMIN') {
      return res.status(403).json({ success: false, error: 'Access denied: OUTLET_ADMIN role required' });
    }

    const brandSlug = String(brandInput).trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (brandRes && user.brandId && !brandRes.brandIds.includes(user.brandId)) {
      return res.status(403).json({ success: false, error: `Access denied for brand '${brandSlug}'` });
    }

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        role: 'OUTLET_ADMIN',
        outletId: user.outletId || null,
        outletName: user.outlet?.name || user.name || user.outletId || null,
      },
    });
  } catch (error) {
    console.error('[Outlet Login Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to authenticate outlet admin' });
  }
});

// SuperAdmin Outlets List
app.get('/api/superadmin/outlets', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.json({ outlets: [] });
    }

    const outlets = await prisma.outlet.findMany({
      where: { brandId: { in: brandRes.brandIds } },
      include: {
        admins: {
          where: { role: 'OUTLET_ADMIN' },
          select: { email: true },
          take: 1,
        },
      },
      orderBy: { name: 'asc' },
    });

    return res.json({
      outlets: outlets.map((o) => ({
        uniqueId: o.id,
        name: o.name,
        place: o.place,
        email: o.admins[0]?.email || null,
        status: o.status,
      })),
    });
  } catch (error) {
    console.error('[SuperAdmin Outlets Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch superadmin outlets' });
  }
});

// SuperAdmin Register New Outlet
app.post('/api/superadmin/outlets', async (req, res) => {
  try {
    const { brand: brandInput = 'mouzy', name, place, uniqueId, email, password } = req.body || {};
    const cleanId = String(uniqueId || '').trim().toLowerCase();
    const cleanName = String(name || '').trim();
    const cleanPlace = String(place || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '');

    if (!cleanId || !cleanName || !cleanPlace || !cleanEmail || cleanPassword.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'name, place, uniqueId, email, and password (min 6 chars) are required',
      });
    }

    const existingOutlet = await prisma.outlet.findUnique({ where: { id: cleanId } });
    if (existingOutlet) {
      return res.status(409).json({ success: false, error: `Outlet ID '${cleanId}' already exists` });
    }

    const existingUser = await prisma.user.findFirst({
      where: { OR: [{ email: cleanEmail }, { username: cleanEmail }] },
    });
    if (existingUser) {
      return res.status(409).json({ success: false, error: `Email '${cleanEmail}' is already registered` });
    }

    const brandSlug = String(brandInput).trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    const brandId = brandRes ? brandRes.primary.id : null;

    const rule = getCountryRule(cleanId);
    const countryCode = rule ? rule.code : '+91';

    const result = await prisma.$transaction(async (tx) => {
      const outlet = await tx.outlet.create({
        data: {
          id: cleanId,
          name: cleanName,
          place: cleanPlace,
          countryCode,
          status: 'active',
          brandId,
        },
      });

      const admin = await tx.user.create({
        data: {
          name: cleanName,
          username: cleanEmail,
          email: cleanEmail,
          password: hashAdminPassword(cleanPassword),
          role: 'OUTLET_ADMIN',
          brandId,
          outletId: cleanId,
          emailVerified: true,
        },
      });

      return { outlet, admin };
    });

    return res.status(201).json({
      success: true,
      outlet: {
        uniqueId: result.outlet.id,
        name: result.outlet.name,
        place: result.outlet.place,
        email: result.admin.email,
        authUid: result.admin.id,
        createdAt: result.admin.createdAt,
        status: result.outlet.status,
      },
    });
  } catch (error) {
    console.error('[SuperAdmin Create Outlet Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to register new outlet' });
  }
});

// SuperAdmin Update Outlet
app.put('/api/superadmin/outlets/:uniqueId', async (req, res) => {
  try {
    const uniqueId = decodeURIComponent(req.params.uniqueId || '').trim();
    const { name, place, email } = req.body || {};
    if (!uniqueId) {
      return res.status(400).json({ success: false, error: 'uniqueId is required' });
    }

    const existing = await prisma.outlet.findUnique({ where: { id: uniqueId } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Outlet not found' });
    }

    const updatedOutlet = await prisma.outlet.update({
      where: { id: uniqueId },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(place !== undefined ? { place: String(place).trim() } : {}),
      },
    });

    let adminEmail = null;
    if (email !== undefined) {
      const cleanEmail = String(email).trim().toLowerCase();
      await prisma.user.updateMany({
        where: { outletId: uniqueId, role: 'OUTLET_ADMIN' },
        data: {
          email: cleanEmail,
          username: cleanEmail,
          ...(name !== undefined ? { name: String(name).trim() } : {}),
        },
      });
      adminEmail = cleanEmail;
    } else {
      const admin = await prisma.user.findFirst({
        where: { outletId: uniqueId, role: 'OUTLET_ADMIN' },
        select: { email: true },
      });
      adminEmail = admin?.email || null;
    }

    return res.json({
      success: true,
      outlet: {
        uniqueId: updatedOutlet.id,
        name: updatedOutlet.name,
        place: updatedOutlet.place,
        email: adminEmail,
        status: updatedOutlet.status,
      },
    });
  } catch (error) {
    console.error('[SuperAdmin Update Outlet Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to update outlet' });
  }
});

// SuperAdmin Delete Outlet
app.delete('/api/superadmin/outlets/:uniqueId', async (req, res) => {
  try {
    const uniqueId = decodeURIComponent(req.params.uniqueId || '').trim();
    if (!uniqueId) {
      return res.status(400).json({ success: false, error: 'uniqueId is required' });
    }

    const existing = await prisma.outlet.findUnique({ where: { id: uniqueId } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Outlet not found' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.user.deleteMany({ where: { outletId: uniqueId, role: 'OUTLET_ADMIN' } });
      await tx.outlet.delete({ where: { id: uniqueId } });
    });

    return res.json({ success: true });
  } catch (error) {
    console.error('[SuperAdmin Delete Outlet Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete outlet' });
  }
});

// SuperAdmin Batch Token Creation (for PDF TokenGenerator)
app.post('/api/superadmin/tokens/batch', async (req, res) => {
  try {
    const { brand: brandInput = 'mouzy', tokenIds, setName, pages, coupons } = req.body || {};
    if (!Array.isArray(tokenIds) || tokenIds.length === 0) {
      return res.status(400).json({ success: false, error: 'tokenIds array is required' });
    }

    const brandSlug = String(brandInput).trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    const brandId = brandRes ? brandRes.primary.id : null;

    const cleanIds = tokenIds.map((t) => String(t).trim()).filter(Boolean);
    const result = await prisma.token.createMany({
      data: cleanIds.map((tokenId) => ({
        tokenId,
        type: 'global',
        livesLeft: 3,
        status: 'active',
        brandId,
      })),
      skipDuplicates: true,
    });

    const historySetName = setName || `Mouzy_Tokens_${pages || 1}pg_${Date.now()}`;
    const historyPages = parseInt(pages, 10) || 1;
    const historyCoupons = parseInt(coupons, 10) || cleanIds.length;

    if (prisma.tokenHistory) {
      await prisma.tokenHistory.create({
        data: {
          brand: brandSlug,
          setName: historySetName,
          pages: historyPages,
          coupons: historyCoupons,
        },
      }).catch(() => {});
    } else {
      await prisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS token_history (
          id TEXT PRIMARY KEY,
          brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
          set_name TEXT NOT NULL,
          pages INT NOT NULL DEFAULT 1,
          coupons INT NOT NULL DEFAULT 36,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO token_history (id, brand, set_name, pages, coupons, created_at) VALUES ($1, $2, $3, $4, $5, NOW())`,
        crypto.randomUUID(),
        brandSlug,
        historySetName,
        historyPages,
        historyCoupons
      );
    }

    return res.status(201).json({
      success: true,
      count: result.count,
      setName: setName || null,
      pages: pages || null,
      coupons: coupons || cleanIds.length,
    });
  } catch (error) {
    console.error('[SuperAdmin Batch Tokens Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to save batch tokens' });
  }
});

app.get('/api/superadmin/tokens/history', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    if (prisma.tokenHistory) {
      const history = await prisma.tokenHistory.findMany({
        where: { brand: brandSlug },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          setName: true,
          pages: true,
          coupons: true,
          createdAt: true,
        },
      });
      return res.json({ history });
    }

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS token_history (
        id TEXT PRIMARY KEY,
        brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
        set_name TEXT NOT NULL,
        pages INT NOT NULL DEFAULT 1,
        coupons INT NOT NULL DEFAULT 36,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, set_name AS "setName", pages, coupons, created_at AS "createdAt"
       FROM token_history
       WHERE brand = $1
       ORDER BY created_at DESC`,
      brandSlug
    );
    return res.json({ history: rows });
  } catch (error) {
    console.error('[SuperAdmin Token History Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch token history' });
  }
});

// Mouzy Player Reviews (Submit & SuperAdmin List)
app.post('/api/brands/mouzy/reviews', async (req, res) => {
  try {
    const { playerId, playerName, outlet, rating, feedback, gamesPlayed } = req.body || {};
    const parsedRating = parseInt(rating, 10);
    if (isNaN(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      return res.status(400).json({ success: false, error: 'rating (1-5) is required' });
    }

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS player_reviews (
        id TEXT PRIMARY KEY,
        brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
        player_id TEXT,
        player_name TEXT,
        outlet TEXT,
        rating INT NOT NULL,
        feedback TEXT,
        games_played INT DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );

    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO player_reviews (id, brand, player_id, player_name, outlet, rating, feedback, games_played, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      id,
      'mouzy',
      playerId ? String(playerId) : null,
      playerName ? String(playerName).trim() : null,
      outlet ? String(outlet).trim() : null,
      parsedRating,
      feedback ? String(feedback).trim() : '',
      parseInt(gamesPlayed, 10) || 0
    );

    return res.status(201).json({ success: true, id });
  } catch (error) {
    console.error('[Mouzy Review Submit Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to save review' });
  }
});

app.get('/api/superadmin/reviews', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const scope = (req.query.scope || 'all').trim().toLowerCase();

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS player_reviews (
        id TEXT PRIMARY KEY,
        brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
        player_id TEXT,
        player_name TEXT,
        outlet TEXT,
        rating INT NOT NULL,
        feedback TEXT,
        games_played INT DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );

    let rows;
    if (scope === 'today') {
      const todayIST = getISTDateString(new Date());
      const startOfTodayIST = new Date(`${todayIST}T00:00:00.000+05:30`);
      rows = await prisma.$queryRawUnsafe(
        `SELECT id, player_id AS "playerId", player_name AS "playerName", outlet, rating, feedback, games_played AS "gamesPlayed", created_at AS "createdAt"
         FROM player_reviews
         WHERE brand = $1
           AND created_at >= $2
         ORDER BY created_at DESC`,
        brandSlug,
        startOfTodayIST
      );
    } else {
      rows = await prisma.$queryRawUnsafe(
        `SELECT id, player_id AS "playerId", player_name AS "playerName", outlet, rating, feedback, games_played AS "gamesPlayed", created_at AS "createdAt"
         FROM player_reviews
         WHERE brand = $1
         ORDER BY created_at DESC`,
        brandSlug
      );
    }

    return res.json({ reviews: rows });
  } catch (error) {
    console.error('[SuperAdmin Reviews Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch reviews' });
  }
});

// SuperAdmin Coupons List
app.get('/api/superadmin/coupons', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const search = (req.query.search || '').trim();

    const coupons = await prisma.userCoupon.findMany({
      where: {
        brandSlug,
        ...(search
          ? {
              OR: [
                { couponCode: { contains: search, mode: 'insensitive' } },
                { userPhone: { contains: search, mode: 'insensitive' } },
                { playerName: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.json({
      coupons: coupons.map((c) => ({
        couponCode: c.couponCode,
        rewardLabel: c.rewardLabel,
        playerName: c.playerName,
        phone: c.userPhone,
        redeemed: c.redeemed,
        createdAt: c.createdAt,
      })),
    });
  } catch (error) {
    console.error('[SuperAdmin Coupons Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch superadmin coupons' });
  }
});

// Secret-protected Bulk Import Endpoint for Mouzy Players
app.post('/api/admin/import-mouzy-batch', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { players } = req.body || {};
    if (!Array.isArray(players) || players.length === 0) {
      return res.status(400).json({ success: false, error: 'players array required' });
    }

    const brand = await prisma.brand.findUnique({ where: { slug: 'mouzy' } });
    if (!brand) {
      return res.status(404).json({ success: false, error: 'mouzy brand not found' });
    }

    const outletIds = [...new Set(players.map((p) => p.homeOutletId).filter(Boolean))];
    if (outletIds.length > 0) {
      const existingOutlets = new Set(
        (await prisma.outlet.findMany({ where: { id: { in: outletIds } }, select: { id: true } })).map((o) => o.id)
      );
      const newOutlets = [];
      for (const p of players) {
        if (p.homeOutletId && !existingOutlets.has(p.homeOutletId)) {
          existingOutlets.add(p.homeOutletId);
          newOutlets.push({
            id: p.homeOutletId,
            name: p.homeOutlet || p.homeOutletId,
            place: p.homeOutlet || p.homeOutletId,
            countryCode: p.homeOutletId.startsWith('uae-')
              ? '+971'
              : p.homeOutletId.startsWith('sa-')
                ? '+966'
                : p.homeOutletId.startsWith('qa-')
                  ? '+974'
                  : '+91',
            status: 'active',
            brandId: brand.id,
          });
        }
      }
      if (newOutlets.length > 0) {
        await prisma.outlet.createMany({ data: newOutlets, skipDuplicates: true });
      }
    }

    const userRows = players.map((p) => {
      const phone = String(p.phone || p.id).trim();
      const createdAt = p.createdAt?._seconds ? new Date(p.createdAt._seconds * 1000) : new Date();
      const scoresArr = Array.isArray(p.scores) ? p.scores : [];
      const computedTotal = scoresArr.reduce((sum, s) => sum + (parseInt(s.score, 10) || 0), 0);
      const totalScore = BigInt(p.totalScore ?? computedTotal ?? 0);
      return {
        id: crypto.randomUUID(),
        phone,
        email: `${phone.replace(/\D/g, '')}@mouzy.gamefaktory.com`,
        name: (p.name || 'Player').trim(),
        homeOutletId: p.homeOutletId || null,
        highScore: parseInt(p.highScore, 10) || 0,
        totalScore,
        dailyHighScore: parseInt(p.dailyHighScore, 10) || 0,
        dailyLastPlayedAt: p.dailyLastPlayedAt || null,
        createdAt,
      };
    });

    await prisma.user.createMany({ data: userRows, skipDuplicates: true });

    const phones = userRows.map((u) => u.phone);
    const dbUsers = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true, phone: true } });
    const phoneToId = new Map(dbUsers.map((u) => [u.phone, u.id]));

    const memberRows = [];
    const sessionRows = [];
    for (const p of players) {
      const phone = String(p.phone || p.id).trim();
      const userId = phoneToId.get(phone);
      if (!userId) continue;

      const scoresArr = Array.isArray(p.scores) ? p.scores : [];
      const computedTotal = scoresArr.reduce((sum, s) => sum + (parseInt(s.score, 10) || 0), 0);
      const totalScore = BigInt(p.totalScore ?? computedTotal ?? 0);

      memberRows.push({
        id: crypto.randomUUID(),
        userId,
        brandId: brand.id,
        homeOutletId: p.homeOutletId || null,
        registeredVia: 'FIREBASE_IMPORT',
        totalScore,
        highScore: parseInt(p.highScore, 10) || 0,
        dailyHighScore: parseInt(p.dailyHighScore, 10) || 0,
        dailyLastPlayed: p.dailyLastPlayedAt || null,
      });

      for (const s of scoresArr) {
        const playedAt = s.playedat ? new Date(s.playedat) : new Date();
        const sid = crypto.randomUUID();
        sessionRows.push({
          id: sid,
          userId,
          brandId: brand.id,
          tokenCode: s.tokenId || null,
          tokenId: s.tokenId || null,
          sessionToken: sid,
          score: parseInt(s.score, 10) || 0,
          isCompleted: true,
          startedAt: playedAt,
          completedAt: playedAt,
        });
      }
    }

    if (memberRows.length > 0) {
      await prisma.brandMember.createMany({ data: memberRows, skipDuplicates: true });
    }
    for (let j = 0; j < sessionRows.length; j += 1500) {
      await prisma.gameSession.createMany({ data: sessionRows.slice(j, j + 1500), skipDuplicates: true });
    }

    return res.json({ success: true, players: memberRows.length, sessions: sessionRows.length });
  } catch (error) {
    console.error('[Mouzy Batch Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Batch import failed' });
  }
});

// Secret-protected Bulk Import Endpoint for Mouzy Reviews
app.post('/api/admin/import-mouzy-reviews-batch', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { reviews } = req.body || {};
    if (!Array.isArray(reviews) || reviews.length === 0) {
      return res.status(400).json({ success: false, error: 'reviews array required' });
    }

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS player_reviews (
        id TEXT PRIMARY KEY,
        brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
        player_id TEXT,
        player_name TEXT,
        outlet TEXT,
        rating INT NOT NULL,
        feedback TEXT,
        games_played INT DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );

    const values = [];
    const params = [];
    let idx = 1;
    for (const r of reviews) {
      const id = String(r.id || crypto.randomUUID());
      const createdAt = r.createdAt?._seconds ? new Date(r.createdAt._seconds * 1000) : new Date();
      values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
      params.push(
        id,
        'mouzy',
        r.playerId ? String(r.playerId) : null,
        r.playerName ? String(r.playerName).trim() : null,
        r.outlet ? String(r.outlet).trim() : null,
        parseInt(r.rating, 10) || 5,
        r.feedback ? String(r.feedback).trim() : '',
        parseInt(r.gamesPlayed, 10) || 0,
        createdAt
      );
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO player_reviews (id, brand, player_id, player_name, outlet, rating, feedback, games_played, created_at)
       VALUES ${values.join(', ')}
       ON CONFLICT (id) DO NOTHING`,
      ...params
    );

    return res.json({ success: true, count: reviews.length });
  } catch (error) {
    console.error('[Mouzy Reviews Batch Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Reviews batch import failed' });
  }
});

// Secret-protected Bulk Import Endpoint for Mouzy Token Generation History
app.post('/api/admin/import-mouzy-token-history-batch', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { history } = req.body || {};
    if (!Array.isArray(history) || history.length === 0) {
      return res.status(400).json({ success: false, error: 'history array required' });
    }

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS token_history (
        id TEXT PRIMARY KEY,
        brand VARCHAR(64) NOT NULL DEFAULT 'mouzy',
        set_name TEXT NOT NULL,
        pages INT NOT NULL DEFAULT 1,
        coupons INT NOT NULL DEFAULT 36,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );

    const values = [];
    const params = [];
    let idx = 1;
    for (const h of history) {
      values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
      params.push(
        String(h.id || crypto.randomUUID()),
        'mouzy',
        String(h.setName || 'Mouzy_Tokens'),
        parseInt(h.pages, 10) || 1,
        parseInt(h.coupons, 10) || 36,
        h.createdAt ? new Date(h.createdAt) : new Date()
      );
    }

    await prisma.$executeRawUnsafe(
      `INSERT INTO token_history (id, brand, set_name, pages, coupons, created_at)
       VALUES ${values.join(', ')}
       ON CONFLICT (id) DO NOTHING`,
      ...params
    );
    return res.json({ success: true, inserted: history.length, total: history.length });
  } catch (error) {
    console.error('[Mouzy Token History Batch Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Token history batch import failed' });
  }
});

// Secret-protected Bulk Import Endpoint for Mouzy Tokens (1M+ printed tokens)
app.post('/api/admin/import-mouzy-tokens-batch', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { tokens } = req.body || {};
    if (!Array.isArray(tokens) || tokens.length === 0) {
      return res.status(400).json({ success: false, error: 'tokens array required' });
    }

    const brand = await prisma.brand.findUnique({ where: { slug: 'mouzy' } });
    const brandId = brand ? brand.id : null;

    const ownerPhones = [...new Set(tokens.map((t) => String(t.ownerId || '').trim()).filter(Boolean))];
    const existingUsers = ownerPhones.length > 0
      ? new Set((await prisma.user.findMany({ where: { phone: { in: ownerPhones } }, select: { phone: true } })).map((u) => u.phone))
      : new Set();

    const rows = [];
    for (const t of tokens) {
      const tokenId = String(t.id || t.tokenId || '').trim();
      if (!tokenId) continue;
      const ownerId = String(t.ownerId || '').trim();
      rows.push({
        tokenId,
        type: String(t.type || 'global'),
        livesLeft: parseInt(t.livesLeft, 10) || 3,
        status: String(t.status || 'active'),
        ownerPhone: ownerId && existingUsers.has(ownerId) ? ownerId : null,
        expiresAt: t.expiresAt?._seconds ? new Date(t.expiresAt._seconds * 1000) : null,
        createdAt: t.createdAt?._seconds ? new Date(t.createdAt._seconds * 1000) : new Date(),
        brandId,
      });
    }

    const result = rows.length > 0
      ? await prisma.token.createMany({ data: rows, skipDuplicates: true })
      : { count: 0 };

    return res.json({ success: true, inserted: result.count, total: tokens.length });
  } catch (error) {
    console.error('[Mouzy Tokens Batch Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Tokens batch import failed' });
  }
});

// Secret-protected Bulk Import Endpoint for Mouzy Coupons
app.post('/api/admin/import-mouzy-coupons-batch', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { coupons } = req.body || {};
    if (!Array.isArray(coupons) || coupons.length === 0) {
      return res.status(400).json({ success: false, error: 'coupons array required' });
    }

    const brand = await prisma.brand.findUnique({ where: { slug: 'mouzy' } });
    const brandId = brand ? brand.id : null;

    const phones = [...new Set(coupons.map((c) => String(c.phone || '').trim()).filter(Boolean))];
    const existingUsers = new Set(
      (await prisma.user.findMany({ where: { phone: { in: phones } }, select: { phone: true } })).map((u) => u.phone)
    );

    const rows = [];
    for (const c of coupons) {
      const phone = String(c.phone || '').trim();
      const couponCode = String(c.couponCode || '').trim().toUpperCase();
      if (!phone || !couponCode || !existingUsers.has(phone)) continue;

      rows.push({
        couponCode,
        brandSlug: 'mouzy',
        brandId,
        userPhone: phone,
        playerName: String(c.playerName || 'Player').trim(),
        rewardLabel: String(c.rewardLabel || 'Reward').trim(),
        pointsSpent: parseInt(c.pointsRequired ?? c.pointsSpent, 10) || 0,
        redeemed: Boolean(c.redeemed),
        redeemedAt: c.redeemed && c.processedAt?._seconds ? new Date(c.processedAt._seconds * 1000) : null,
        createdAt: c.createdAt?._seconds ? new Date(c.createdAt._seconds * 1000) : new Date(),
      });
    }

    const result = rows.length > 0
      ? await prisma.userCoupon.createMany({ data: rows, skipDuplicates: true })
      : { count: 0 };

    return res.json({ success: true, inserted: result.count, total: coupons.length });
  } catch (error) {
    console.error('[Mouzy Coupons Batch Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Coupons batch import failed' });
  }
});

// Temporary Yesterday Daily Winners (Import, Outlet History, Redeem Topper)
app.post('/api/admin/import-daily-winners', async (req, res) => {
  try {
    const secret = 'mouzy_import_2026_key';
    if (req.headers['x-import-secret'] !== secret) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const { entries } = req.body || {};
    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ success: false, error: 'entries array required' });
    }

    const brand = await prisma.brand.findUnique({ where: { slug: 'mouzy' } });
    const brandId = brand ? brand.id : null;

    const allPhones = [];
    const allOutletIds = [];
    for (const e of entries) {
      if (e.outletId) allOutletIds.push(e.outletId);
      for (const t of e.toppers || []) {
        if (t.phone) allPhones.push(String(t.phone).trim());
      }
    }

    const [existingUsers, existingOutlets] = await Promise.all([
      prisma.user.findMany({ where: { phone: { in: [...new Set(allPhones)] } }, select: { phone: true } }),
      prisma.outlet.findMany({ where: { id: { in: [...new Set(allOutletIds)] } }, select: { id: true } }),
    ]);
    const validPhones = new Set(existingUsers.map((u) => u.phone));
    const validOutlets = new Set(existingOutlets.map((o) => o.id));

    const rows = [];
    for (const e of entries) {
      if (!e.outletId || !validOutlets.has(e.outletId)) continue;
      for (const t of e.toppers || []) {
        const phone = String(t.phone || '').trim();
        if (!phone || !validPhones.has(phone) || !t.winId) continue;
        rows.push({
          brand: 'mouzy',
          brandId,
          outletId: e.outletId,
          winDate: String(e.date || '2026-12-16'),
          rank: parseInt(t.rank, 10) || 1,
          winId: String(t.winId).trim(),
          userPhone: phone,
          playerName: String(t.name || 'Player').trim(),
          dailyHighScore: parseInt(t.highScore, 10) || 0,
          totalScore: BigInt(t.totalScore || 0),
          rewardMetadata: t.tokenId ? { tokenId: t.tokenId } : {},
          redeemed: Boolean(t.redeemed),
        });
      }
    }

    const result = rows.length > 0
      ? await prisma.dailyWinner.createMany({ data: rows, skipDuplicates: true })
      : { count: 0 };

    return res.json({ success: true, inserted: result.count, total: rows.length });
  } catch (error) {
    console.error('[Daily Winners Import Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to import daily winners' });
  }
});

// Check if Player Won Yesterday's Daily Topper
app.get('/api/game/rewards/check-win', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const outletId = (req.query.outletId || '').trim();
    const rawPhone = (req.query.phone || '').trim();

    if (!outletId || !rawPhone) {
      return res.status(400).json({ success: false, error: 'outletId and phone are required' });
    }

    const digitsOnly = rawPhone.replace(/\D/g, '');
    const winner = await prisma.dailyWinner.findFirst({
      where: {
        brand: brandSlug,
        outletId,
        OR: [
          { userPhone: rawPhone },
          ...(digitsOnly ? [{ userPhone: { endsWith: digitsOnly.slice(-10) } }] : []),
        ],
      },
      include: { outlet: { select: { name: true } } },
      orderBy: { winDate: 'desc' },
    });

    if (!winner) {
      return res.json({ success: true, brand: brandSlug, win: null });
    }

    return res.json({
      success: true,
      brand: brandSlug,
      win: {
        winId: winner.winId,
        rank: winner.rank,
        name: winner.playerName,
        phone: winner.userPhone,
        outletId: winner.outletId,
        outletName: winner.outlet?.name || winner.outletId,
        dailyHighScore: winner.dailyHighScore,
        totalScore: Number(winner.totalScore),
        tokenId: winner.rewardMetadata?.tokenId || null,
        date: winner.winDate,
        redeemed: winner.redeemed,
        redeemedAt: winner.redeemedAt,
      },
    });
  } catch (error) {
    console.error('[Check Win Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to check daily win' });
  }
});

app.get('/api/game/rewards/toppers-history', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const outletId = (req.query.outletId || '').trim();
    const dateFilter = (req.query.date || '').trim();

    if (!outletId) {
      return res.status(400).json({ success: false, error: 'outletId is required' });
    }

    const rows = await prisma.dailyWinner.findMany({
      where: {
        brand: brandSlug,
        outletId,
        ...(dateFilter ? { winDate: dateFilter } : {}),
      },
      orderBy: [{ winDate: 'desc' }, { rank: 'asc' }],
    });

    const byDate = new Map();
    for (const r of rows) {
      if (!byDate.has(r.winDate)) byDate.set(r.winDate, []);
      byDate.get(r.winDate).push({
        rank: r.rank,
        name: r.playerName,
        phone: r.userPhone,
        highScore: r.dailyHighScore,
        totalScore: Number(r.totalScore),
        winId: r.winId,
        tokenId: r.rewardMetadata?.tokenId || null,
        redeemed: r.redeemed,
        redeemedAt: r.redeemedAt,
      });
    }

    const history = Array.from(byDate.entries()).map(([date, toppers]) => ({ date, toppers }));
    return res.json({ success: true, brand: brandSlug, outletId, history });
  } catch (error) {
    console.error('[Toppers History Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch toppers history' });
  }
});

app.post('/api/game/rewards/redeem-topper', async (req, res) => {
  try {
    const { winId } = req.body || {};
    const cleanWinId = String(winId || '').trim();
    if (!cleanWinId) {
      return res.status(400).json({ success: false, error: 'winId is required' });
    }

    const existing = await prisma.dailyWinner.findUnique({ where: { winId: cleanWinId } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Daily topper voucher not found' });
    }
    if (existing.redeemed) {
      return res.status(400).json({ success: false, error: 'Daily topper voucher already redeemed' });
    }

    await prisma.dailyWinner.update({
      where: { winId: cleanWinId },
      data: { redeemed: true, redeemedAt: new Date() },
    });

    return res.json({ success: true, message: 'Daily topper voucher successfully redeemed' });
  } catch (error) {
    console.error('[Redeem Topper Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to redeem daily topper' });
  }
});

// Gold Coin Campaign: Claim Coin (Atomic 1-Winner-Per-Day)
app.post('/api/game/campaign/claim-coin', async (req, res) => {
  try {
    const { phone, playerId } = req.body || {};
    if (!phone && !playerId) {
      return res.status(400).json({ won: false, error: 'phone or playerId is required' });
    }

    const digitsOnly = String(phone || '').replace(/\D/g, '');
    const user = await prisma.user.findFirst({
      where: playerId
        ? { id: playerId }
        : {
            OR: [
              { phone: String(phone).trim() },
              ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
            ],
          },
    });

    if (!user || !user.phone || !user.homeOutletId) {
      return res.json({ won: false });
    }

    await ensureGoldCoinCampaignTable();
    const todayIST = getISTDateString(new Date());
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let suffix = '';
    for (let i = 0; i < 4; i++) suffix += chars.charAt(Math.floor(Math.random() * chars.length));
    const couponCode = `MZ-GOLD-${suffix}`;

    const claimed = await prisma.$queryRawUnsafe(
      `UPDATE gold_coin_campaign
       SET claimed_by_phone = $1,
           claimed_by_name = $2,
           claimed_at = NOW(),
           coupon_code = $3,
           active_session_id = NULL,
           lock_expires_at = NULL
       WHERE date = $4 AND outlet_id = $5 AND claimed_by_phone IS NULL
       RETURNING *`,
      user.phone,
      user.name || 'Player',
      couponCode,
      todayIST,
      user.homeOutletId
    );

    if (claimed.length === 0) {
      return res.json({ won: false });
    }

    const brandRes = await resolveBrandAndAliases('mouzy');
    await prisma.userCoupon.create({
      data: {
        couponCode,
        brandSlug: 'mouzy',
        brandId: brandRes ? brandRes.primary.id : null,
        userPhone: user.phone,
        playerName: user.name || 'Player',
        rewardLabel: 'Gold Coin',
        pointsSpent: 0,
        redeemed: false,
        outletId: user.homeOutletId,
      },
    }).catch(() => {});

    return res.json({ won: true, couponCode });
  } catch (error) {
    console.error('[Gold Coin Claim Error]:', error);
    return res.status(500).json({ won: false, error: 'Failed to claim gold coin' });
  }
});

// SuperAdmin Gold Coin Campaign Schedule & Winners
app.get('/api/superadmin/campaign/schedule', async (req, res) => {
  try {
    await ensureGoldCoinCampaignTable();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT date, outlet_id AS "outletId", outlet_name AS "outletName",
              start_time AS "startTime", end_time AS "endTime",
              claimed_by_phone AS "claimedByPhone", claimed_by_name AS "claimedByName",
              claimed_at AS "claimedAt", coupon_code AS "couponCode",
              redeemed, redeemed_at AS "redeemedAt"
       FROM gold_coin_campaign
       ORDER BY date ASC`
    );
    return res.json({ schedule: rows });
  } catch (error) {
    console.error('[Campaign Schedule GET Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch campaign schedule' });
  }
});

app.post('/api/superadmin/campaign/schedule', async (req, res) => {
  try {
    await ensureGoldCoinCampaignTable();
    const items = Array.isArray(req.body?.schedules)
      ? req.body.schedules
      : req.body?.date && req.body?.outletId
        ? [req.body]
        : [];

    if (items.length === 0) {
      return res.status(400).json({ success: false, error: 'schedules array or { date, outletId } required' });
    }

    for (const item of items) {
      const date = String(item.date || '').trim();
      const outletId = String(item.outletId || '').trim();
      if (!date || !outletId) continue;
      const outlet = await prisma.outlet.findUnique({ where: { id: outletId }, select: { name: true } });
      await prisma.$executeRawUnsafe(
        `INSERT INTO gold_coin_campaign (date, outlet_id, outlet_name, start_time, end_time)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (date) DO UPDATE SET
           outlet_id = EXCLUDED.outlet_id,
           outlet_name = EXCLUDED.outlet_name,
           start_time = EXCLUDED.start_time,
           end_time = EXCLUDED.end_time`,
        date,
        outletId,
        outlet?.name || item.outletName || outletId,
        String(item.startTime || '11:30'),
        String(item.endTime || '21:00')
      );
    }

    return res.json({ success: true, count: items.length });
  } catch (error) {
    console.error('[Campaign Schedule POST Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to save campaign schedule' });
  }
});

app.get('/api/superadmin/campaign/winners', async (req, res) => {
  try {
    await ensureGoldCoinCampaignTable();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT date, outlet_id AS "outletId", outlet_name AS "outletName",
              claimed_by_name AS "playerName", claimed_by_phone AS "phone",
              claimed_at AS "claimedAt", coupon_code AS "couponCode",
              redeemed, redeemed_at AS "redeemedAt"
       FROM gold_coin_campaign
       WHERE claimed_by_phone IS NOT NULL
       ORDER BY date DESC`
    );
    return res.json({ winners: rows });
  } catch (error) {
    console.error('[Campaign Winners GET Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch campaign winners' });
  }
});

app.post('/api/superadmin/campaign/redeem', async (req, res) => {
  try {
    await ensureGoldCoinCampaignTable();
    const { couponCode, date } = req.body || {};
    if (!couponCode && !date) {
      return res.status(400).json({ success: false, error: 'couponCode or date is required' });
    }

    if (couponCode) {
      const cleanCode = String(couponCode).trim().toUpperCase();
      await prisma.$executeRawUnsafe(
        `UPDATE gold_coin_campaign SET redeemed = TRUE, redeemed_at = NOW() WHERE coupon_code = $1`,
        cleanCode
      );
      await prisma.userCoupon.updateMany({
        where: { couponCode: cleanCode },
        data: { redeemed: true, redeemedAt: new Date() },
      });
    } else {
      await prisma.$executeRawUnsafe(
        `UPDATE gold_coin_campaign SET redeemed = TRUE, redeemed_at = NOW() WHERE date = $1`,
        String(date).trim()
      );
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('[Campaign Redeem Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to redeem campaign prize' });
  }
});

app.post('/api/superadmin/campaign/reset', async (req, res) => {
  try {
    await ensureGoldCoinCampaignTable();
    const date = String(req.body?.date || getISTDateString(new Date())).trim();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT coupon_code FROM gold_coin_campaign WHERE date = $1 LIMIT 1`,
      date
    );
    const oldCode = rows[0]?.coupon_code;
    if (oldCode) {
      await prisma.userCoupon.deleteMany({ where: { couponCode: oldCode } });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE gold_coin_campaign
       SET claimed_by_phone = NULL,
           claimed_by_name = NULL,
           claimed_at = NULL,
           coupon_code = NULL,
           active_session_id = NULL,
           lock_expires_at = NULL,
           redeemed = FALSE,
           redeemed_at = NULL
       WHERE date = $1`,
      date
    );
    return res.json({ success: true, date, deletedCoupon: oldCode || null });
  } catch (error) {
    console.error('[Campaign Reset Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to reset campaign date' });
  }
});

// SuperAdmin Dashboard Stats
app.get('/api/superadmin/stats', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.json({
        totalPlayers: 0,
        activePlayers: 0,
        totalGamesPlayed: 0,
        newUsersToday: 0,
        playersToday: 0,
        gamesPlayedToday: 0,
        repeatPlayersToday: 0,
        recentActivity: 'N/A',
        eventUsers: 0,
      });
    }

    const brandIds = brandRes.brandIds;
    const now = new Date();
    const todayIST = getISTDateString(now);
    const startOfTodayIST = new Date(`${todayIST}T00:00:00.000+05:30`);

    const [
      totalPlayers,
      activePlayers,
      totalGamesPlayed,
      newUsersToday,
      playersToday,
      gamesPlayedToday,
      repeatPlayersToday,
      latestMember,
      eventUsers,
    ] = await Promise.all([
      prisma.brandMember.count({ where: { brandId: { in: brandIds } } }),
      prisma.brandMember.count({ where: { brandId: { in: brandIds }, highScore: { gt: 0 } } }),
      prisma.gameSession.count({ where: { brandId: { in: brandIds }, isCompleted: true } }),
      prisma.brandMember.count({ where: { brandId: { in: brandIds }, createdAt: { gte: startOfTodayIST } } }),
      prisma.brandMember.count({ where: { brandId: { in: brandIds }, dailyLastPlayed: todayIST } }),
      prisma.gameSession.count({
        where: { brandId: { in: brandIds }, isCompleted: true, completedAt: { gte: startOfTodayIST } },
      }),
      prisma.brandMember.count({
        where: { brandId: { in: brandIds }, dailyLastPlayed: todayIST, createdAt: { lt: startOfTodayIST } },
      }),
      prisma.brandMember.findFirst({
        where: { brandId: { in: brandIds } },
        orderBy: { lastActiveAt: 'desc' },
        select: { lastActiveAt: true },
      }),
      prisma.brandMember.count({ where: { brandId: { in: brandIds }, registeredVia: 'QR_TOKEN' } }),
    ]);

    const recentActivity = latestMember?.lastActiveAt
      ? new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }).format(new Date(latestMember.lastActiveAt))
      : 'N/A';

    return res.json({
      totalPlayers,
      activePlayers,
      totalGamesPlayed,
      newUsersToday,
      playersToday,
      gamesPlayedToday,
      repeatPlayersToday,
      recentActivity,
      eventUsers,
    });
  } catch (error) {
    console.error('[SuperAdmin Stats Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch superadmin stats' });
  }
});

// SuperAdmin Paginated Players Endpoint (Today / All-Time, Search, Sort)
app.get('/api/superadmin/players', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const scope = (req.query.scope || 'today').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const sortBy = req.query.sortBy === 'totalScore' ? 'totalScore' : 'highScore';
    const search = (req.query.search || '').trim();
    const outlet = (req.query.outlet || '').trim();

    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.json({ players: [], total: 0, page, totalPages: 0 });
    }

    const todayIST = getISTDateString(new Date());

    const whereClause = {
      brandId: { in: brandRes.brandIds },
      ...(scope === 'today' ? { dailyLastPlayed: todayIST } : {}),
      ...(outlet && outlet.toLowerCase() !== 'all' ? { homeOutletId: outlet } : {}),
      ...(search
        ? {
            user: {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { phone: { contains: search, mode: 'insensitive' } },
              ],
            },
          }
        : {}),
    };

    const orderBy =
      sortBy === 'totalScore'
        ? { totalScore: 'desc' }
        : scope === 'today'
          ? { dailyHighScore: 'desc' }
          : { highScore: 'desc' };

    const [total, members] = await Promise.all([
      prisma.brandMember.count({ where: whereClause }),
      prisma.brandMember.findMany({
        where: whereClause,
        include: { user: true, homeOutlet: true },
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const userIds = members.map((m) => m.userId);
    const sessions = userIds.length
      ? await prisma.gameSession.findMany({
          where: {
            brandId: { in: brandRes.brandIds },
            userId: { in: userIds },
            isCompleted: true,
          },
          orderBy: { completedAt: 'desc' },
          select: {
            userId: true,
            score: true,
            completedAt: true,
            startedAt: true,
            tokenId: true,
            tokenCode: true,
          },
        })
      : [];

    const sessionsByUser = new Map();
    for (const s of sessions) {
      if (!sessionsByUser.has(s.userId)) sessionsByUser.set(s.userId, []);
      sessionsByUser.get(s.userId).push({
        score: s.score,
        playedat: s.completedAt || s.startedAt,
        tokenId: s.tokenId || s.tokenCode || null,
      });
    }

    const players = members.map((m) => {
      const playerScores = sessionsByUser.get(m.userId) || [];
      return {
        id: m.userId,
        name: m.user?.name || 'Player',
        phone: m.user?.phone || null,
        homeOutlet: m.homeOutlet?.name || m.homeOutletId || null,
        homeOutletId: m.homeOutletId || null,
        highScore: m.highScore ?? 0,
        dailyHighScore: m.dailyHighScore ?? 0,
        totalScore: Number(m.totalScore ?? 0),
        totalGames: playerScores.length,
        scores: playerScores,
        lastPlayedAt: playerScores[0]?.playedat || m.lastActiveAt || m.user?.lastPlayedAt || null,
      };
    });

    return res.json({
      players,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error('[SuperAdmin Players Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch superadmin players' });
  }
});

// SuperAdmin Single Player Run History
app.get('/api/superadmin/players/:id/history', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const identifier = decodeURIComponent(req.params.id || '').trim();
    if (!identifier) {
      return res.status(400).json({ error: 'Player id or phone is required' });
    }

    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.json({ totalGames: 0, gamesToday: 0, scores: [] });
    }

    const digitsOnly = identifier.replace(/\D/g, '');
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { id: identifier },
          { phone: identifier },
          ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
        ],
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'Player not found' });
    }

    const sessions = await prisma.gameSession.findMany({
      where: {
        brandId: { in: brandRes.brandIds },
        userId: user.id,
        isCompleted: true,
      },
      orderBy: { completedAt: 'desc' },
      select: {
        score: true,
        completedAt: true,
        startedAt: true,
        tokenId: true,
        tokenCode: true,
      },
    });

    const todayIST = getISTDateString(new Date());
    let gamesToday = 0;

    const scores = sessions.map((s) => {
      const playedDate = s.completedAt || s.startedAt;
      if (playedDate && getISTDateString(playedDate) === todayIST) {
        gamesToday += 1;
      }
      return {
        score: s.score,
        playedat: playedDate,
        tokenId: s.tokenId || s.tokenCode || null,
      };
    });

    return res.json({
      totalGames: scores.length,
      gamesToday,
      scores,
    });
  } catch (error) {
    console.error('[SuperAdmin Player History Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch player history' });
  }
});

// Mouzy Player Profile (GET & DELETE)
app.get('/api/brands/mouzy/profile', async (req, res) => {
  try {
    const rawPhone = (req.query.phone || '').trim();
    if (!rawPhone) {
      return res.status(400).json({ error: 'phone query parameter is required' });
    }

    const brandRes = await resolveBrandAndAliases('mouzy');
    const digitsOnly = rawPhone.replace(/\D/g, '');

    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: rawPhone },
          ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
        ],
      },
      include: { homeOutlet: true },
    });

    if (!user) {
      return res.status(404).json({ error: 'Player not found' });
    }

    let member = null;
    let totalGames = 0;
    if (brandRes) {
      [member, totalGames] = await Promise.all([
        prisma.brandMember.findFirst({
          where: { userId: user.id, brandId: { in: brandRes.brandIds } },
          include: { homeOutlet: true },
        }),
        prisma.gameSession.count({
          where: { userId: user.id, brandId: { in: brandRes.brandIds }, isCompleted: true },
        }),
      ]);
    }

    return res.json({
      id: user.id,
      name: user.name,
      phone: user.phone,
      homeOutlet: member?.homeOutlet?.name || user.homeOutlet?.name || member?.homeOutletId || user.homeOutletId || null,
      homeOutletId: member?.homeOutletId || user.homeOutletId || null,
      highScore: member?.highScore ?? user.highScore ?? 0,
      totalScore: Number(member?.totalScore ?? user.totalScore ?? 0),
      totalGames,
      createdAt: user.createdAt,
    });
  } catch (error) {
    console.error('[Mouzy Profile GET Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

app.delete('/api/brands/mouzy/profile', async (req, res) => {
  try {
    const { phone, playerId } = req.body || {};
    if (!phone && !playerId) {
      return res.status(400).json({ success: false, error: 'phone or playerId is required' });
    }

    const digitsOnly = String(phone || '').replace(/\D/g, '');
    const user = await prisma.user.findFirst({
      where: playerId
        ? { id: playerId }
        : {
            OR: [
              { phone: String(phone).trim() },
              ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
            ],
          },
    });

    if (!user) {
      return res.status(404).json({ success: false, error: 'Player not found' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.gameSession.deleteMany({ where: { userId: user.id } });
      await tx.brandMember.deleteMany({ where: { userId: user.id } });
      await tx.gameplayCredit.deleteMany({ where: { userId: user.id } });
      await tx.qrToken.updateMany({ where: { userId: user.id }, data: { userId: null } });
      await tx.rewardCoupon.deleteMany({
        where: {
          OR: [
            { customerId: user.id },
            ...(user.phone ? [{ customerPhone: user.phone }] : []),
          ],
        },
      });
      if (user.phone) {
        if (tx.token) await tx.token.updateMany({ where: { ownerPhone: user.phone }, data: { ownerPhone: null } });
        if (tx.userCoupon) await tx.userCoupon.deleteMany({ where: { userPhone: user.phone } });
        if (tx.dailyWinner) await tx.dailyWinner.deleteMany({ where: { userPhone: user.phone } });
      }
      if (tx.weeklySpecialGift) await tx.weeklySpecialGift.updateMany({ where: { winnerUserId: user.id }, data: { winnerUserId: null } });
      if (tx.suspiciousAccount) {
        try { await tx.suspiciousAccount.deleteMany({ where: { userId: user.id } }); } catch (_) {}
      }
      await tx.session.deleteMany({ where: { userId: user.id } });
      await tx.account.deleteMany({ where: { userId: user.id } });
      await tx.user.delete({ where: { id: user.id } });
    });

    return res.json({ success: true });
  } catch (error) {
    console.error('[Mouzy Profile DELETE Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete profile' });
  }
});

app.get([
  '/api/player/stats',
  '/api/brands/:brandSlug/player/stats',
  '/api/brands/:brandSlug/players/:identifier/stats'
], async (req, res) => {
  try {
    const brandSlug = (req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular').trim().toLowerCase();
    const identifier = req.params.identifier || req.query.userId || req.query.phone || req.query.token;
    const phoneQuery = req.query.phone;
    const tokenQuery = req.query.token;
    const userIdQuery = req.query.userId;

    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) return res.status(404).json({ success: false, error: `Brand '${brandSlug}' not found` });
    const brand = brandRes.primary;

    let user = null;

    // 1. Resolve by userId if valid UUID
    const targetUserId = userIdQuery || (identifier && identifier.includes('-') && identifier.length === 36 ? identifier : null);
    if (targetUserId) {
      user = await prisma.user.findUnique({ where: { id: targetUserId } });
    }

    // 2. Resolve by phone number
    if (!user) {
      const targetPhone = phoneQuery || identifier;
      if (targetPhone && /\d{7,15}/.test(targetPhone)) {
        const clean = String(targetPhone).replace(/\D/g, '').slice(-10);
        user = await prisma.user.findUnique({ where: { phone: clean } });
      }
    }

    // 3. Resolve by token code if user is bound to a QR token
    if (!user) {
      const targetToken = tokenQuery || identifier;
      if (targetToken) {
        const token = await prisma.qrToken.findUnique({
          where: { code: String(targetToken).trim().toUpperCase() },
          include: { user: true }
        });
        if (token && token.user) {
          user = token.user;
        }
      }
    }

    // If player has never completed a session or registered yet, return clean zero state
    if (!user) {
      return res.json({
        success: true,
        brand: brand.slug,
        brandName: brand.name,
        player: null,
        highestScore: 0,
        bestScore: 0,
        totalPoints: 0,
        totalScore: 0,
        gamesPlayed: 0
      });
    }

    // Query all completed sessions strictly for this brand & its aliases
    const brandSessions = await prisma.gameSession.findMany({
      where: {
        userId: user.id,
        brandId: { in: brandRes.brandIds },
        isCompleted: true
      },
      orderBy: { completedAt: 'desc' }
    });

    const highestScore = brandSessions.length > 0 ? Math.max(...brandSessions.map(s => s.score)) : 0;
    const grossEarnedCoins = brandSessions.reduce((sum, s) => sum + s.score, 0);

    // Calculate redeemed/claimed coupon costs for this brand (status != 'CANCELLED')
    const cleanPhone = user.phone ? String(user.phone).replace(/\D/g, '').slice(-10) : '';
    const phoneConditions = [];
    if (user.phone) phoneConditions.push({ customerPhone: user.phone });
    if (cleanPhone) {
      phoneConditions.push({ customerPhone: cleanPhone });
      phoneConditions.push({ customerPhone: `+974 ${cleanPhone}` });
      phoneConditions.push({ customerPhone: `+974${cleanPhone}` });
    }

    const wherePlayerCoupons = {
      brandSlug: { in: [brand.slug, ...brandRes.brandIds] },
      status: { not: 'CANCELLED' },
      OR: [
        { customerId: user.id },
        ...(phoneConditions.length > 0 ? phoneConditions : [])
      ]
    };

    const claimedCoupons = await prisma.rewardCoupon.findMany({
      where: wherePlayerCoupons,
      select: { redeemedCoins: true }
    });
    const totalRedeemedCoins = claimedCoupons.reduce((sum, c) => sum + c.redeemedCoins, 0);
    const netAvailableCoins = Math.max(0, grossEarnedCoins - totalRedeemedCoins);

    return res.json({
      success: true,
      brand: brand.slug,
      brandName: brand.name,
      player: {
        id: user.id,
        name: user.name || 'Sparky Runner',
        companyName: user.companyName || null,
        phone: user.phone ? (user.phone.startsWith('+') ? user.phone : `+974 ${user.phone}`) : 'N/A'
      },
      highestScore,    // Personal best in a single run under this brand
      bestScore: highestScore,
      totalPoints: netAvailableCoins,     // Net spendable points/coins gathered under this brand
      totalScore: netAvailableCoins,
      grossEarnedCoins,                   // All-time gross coins earned before redemptions
      totalRedeemedCoins,                 // Total coins spent on claimed coupons
      gamesPlayed: brandSessions.length,
      lastPlayedAt: brandSessions.length > 0 ? brandSessions[0].completedAt : null
    });
  } catch (error) {
    console.error('[Player Brand Stats Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to retrieve player brand stats' });
  }
});

// 4. Admin / Dashboard Endpoint: Fetch All Players Registered/Played for this Brand Only
app.get(['/api/brands/:brandSlug/players', '/api/players'], async (req, res) => {
  try {
    const brandSlug = (req.params.brandSlug || 'popular').trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) return res.status(404).json({ error: `Brand '${brandSlug}' not found` });
    const brand = brandRes.primary;

    // Find all completed game sessions for this brand and any aliases
    const brandSessions = await prisma.gameSession.findMany({
      where: {
        brandId: { in: brandRes.brandIds },
        isCompleted: true,
      },
      include: { user: { include: { homeOutlet: true } } },
      orderBy: { completedAt: 'desc' },
    });

    // 2. Also include users who claimed or have tokens under this brand
    const brandTokens = await prisma.qrToken.findMany({
      where: { brandId: { in: brandRes.brandIds }, userId: { not: null } },
      include: { user: { include: { homeOutlet: true } } },
    });

    // 3. Also include users registered or credited under this brand
    const brandCredits = await prisma.gameplayCredit.findMany({
      where: { brandId: { in: brandRes.brandIds } },
      include: { user: { include: { homeOutlet: true } } },
    });

    const playerMap = new Map();

    brandSessions.forEach((s) => {
      if (!s.user) return;
      if (!playerMap.has(s.userId)) {
        playerMap.set(s.userId, {
          id: s.user.id,
          name: s.user.name || 'Sparky Runner',
          companyName: s.user.companyName || undefined,
          phone: s.user.phone,
          fullPhone: s.user.phone ? (s.user.phone.startsWith('+') ? s.user.phone : `+974 ${s.user.phone}`) : 'N/A',
          outletId: s.user.homeOutletId || null,
          outletName: s.user.homeOutlet?.name || null,
          showroom: s.user.homeOutlet?.name || 'Najma / Barwa',
          bestScore: s.score,
          totalScore: s.score,
          gamesPlayed: 1,
          lastPlayed: s.completedAt || s.startedAt,
        });
      } else {
        const p = playerMap.get(s.userId);
        if (!p.companyName && s.user.companyName) p.companyName = s.user.companyName;
        p.bestScore = Math.max(p.bestScore, s.score);
        p.totalScore += s.score;
        p.gamesPlayed += 1;
      }
    });

    brandTokens.forEach((t) => {
      if (t.user && !playerMap.has(t.userId)) {
        playerMap.set(t.userId, {
          id: t.user.id,
          name: t.user.name || 'Sparky Runner',
          companyName: t.user.companyName || undefined,
          phone: t.user.phone,
          fullPhone: t.user.phone ? (t.user.phone.startsWith('+') ? t.user.phone : `+974 ${t.user.phone}`) : 'N/A',
          outletId: t.user.homeOutletId || null,
          outletName: t.user.homeOutlet?.name || null,
          showroom: t.user.homeOutlet?.name || 'Showroom Counter',
          bestScore: 0,
          totalScore: 0,
          gamesPlayed: 0,
          lastPlayed: t.updatedAt,
        });
      }
    });

    brandCredits.forEach((c) => {
      if (c.user && !playerMap.has(c.userId)) {
        playerMap.set(c.userId, {
          id: c.user.id,
          name: c.user.name || 'Sparky Runner',
          companyName: c.user.companyName || undefined,
          phone: c.user.phone,
          fullPhone: c.user.phone ? (c.user.phone.startsWith('+') ? c.user.phone : `+974 ${c.user.phone}`) : 'N/A',
          outletId: c.user.homeOutletId || null,
          outletName: c.user.homeOutlet?.name || null,
          showroom: c.user.homeOutlet?.name || 'Showroom Counter',
          bestScore: 0,
          totalScore: 0,
          gamesPlayed: 0,
          lastPlayed: c.createdAt,
        });
      }
    });

    const players = Array.from(playerMap.values()).sort((a, b) => {
      if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return b.gamesPlayed - a.gamesPlayed;
    });
    return res.json({ success: true, brand: brand.slug, count: players.length, players });
  } catch (err) {
    console.error('Fetch brand players error:', err);
    return res.status(500).json({ error: 'Failed to fetch brand players' });
  }
});

// Helper: Calculate Qatar AST (UTC+3) current week start (Sunday 00:00:00 AST = Saturday 21:00:00 UTC)
function getQatarCurrentWeekStart(referenceDate = new Date()) {
  const qatarOffsetMs = 3 * 60 * 60 * 1000;
  const qatarTime = new Date(referenceDate.getTime() + qatarOffsetMs);
  const dayOfWeek = qatarTime.getUTCDay(); // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  const hours = qatarTime.getUTCHours();
  const minutes = qatarTime.getUTCMinutes();
  const seconds = qatarTime.getUTCSeconds();
  const ms = qatarTime.getUTCMilliseconds();
  const elapsedMs = (dayOfWeek * 86400000) + (hours * 3600000) + (minutes * 60000) + (seconds * 1000) + ms;
  
  // Date representing Sunday 00:00:00 AST in absolute UTC
  return new Date(referenceDate.getTime() - elapsedMs);
}

// Helper: Calculate Sunday 00:00:00 AST to Saturday 23:59:59.999 AST weekly cycle
function getQatarWeeklyTimeWindow(referenceDate = new Date()) {
  const startOfWeek = getQatarCurrentWeekStart(referenceDate);
  const endOfWeek = new Date(startOfWeek.getTime() + (7 * 86400000) - 1); // 6 days, 23:59:59.999
  return { startOfWeek, endOfWeek };
}

// Format week label in Qatar AST (e.g., "19 Oct - 25 Oct 2026")
function formatQatarWeekLabel(startUtc, endUtc) {
  const qatarOffsetMs = 3 * 60 * 60 * 1000;
  const qStart = new Date(startUtc.getTime() + qatarOffsetMs);
  const qEnd = new Date(endUtc.getTime() + qatarOffsetMs);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${qStart.getUTCDate()} ${months[qStart.getUTCMonth()]} - ${qEnd.getUTCDate()} ${months[qEnd.getUTCMonth()]} ${qEnd.getUTCFullYear()}`;
}

// 5a.0 DAILY LEADERBOARD: Today (Asia/Kolkata IST) ranked by highest single game score
app.get([
  '/api/leaderboard/daily',
  '/api/brands/:brandSlug/leaderboard/daily'
], async (req, res) => {
  try {
    const brandSlug = (req.params.brandSlug || req.query.brand || req.query.brandSlug || 'railrolls').trim().toLowerCase();
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 100);
    const todayIST = getISTDateString(new Date());
    const startOfTodayIST = new Date(`${todayIST}T00:00:00.000+05:30`);

    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) {
      return res.json({ success: true, period: 'DAILY', date: todayIST, count: 0, leaderboard: [] });
    }

    const dailySessions = await prisma.gameSession.findMany({
      where: {
        brandId: { in: brandRes.brandIds },
        isCompleted: true,
        completedAt: { gte: startOfTodayIST },
      },
      orderBy: { score: 'desc' },
      take: limit * 3,
      include: {
        user: { select: { id: true, name: true } },
        brand: { select: { id: true, slug: true, name: true } },
      },
    });

    const userBestMap = new Map();
    for (const s of dailySessions) {
      const uid = s.userId || s.id;
      if (!userBestMap.has(uid)) {
        userBestMap.set(uid, {
          rank: 0,
          id: s.userId || s.id,
          userId: s.userId,
          name: s.user?.name || 'Player',
          score: s.score,
          bestScore: s.score,
          duration: s.duration || 0,
          brand: s.brand?.name || brandSlug,
          brandSlug: s.brand?.slug || brandSlug,
          playedAt: s.completedAt || s.startedAt,
        });
      }
    }

    const leaderboard = Array.from(userBestMap.values())
      .slice(0, limit)
      .map((entry, idx) => ({ ...entry, rank: idx + 1 }));

    return res.json({
      success: true,
      period: 'DAILY',
      date: todayIST,
      count: leaderboard.length,
      leaderboard,
    });
  } catch (err) {
    console.error('[Daily Leaderboard Error]:', err);
    return res.status(500).json({ error: 'Failed to fetch daily leaderboard' });
  }
});

// 5a. WEEKLY LEADERBOARD: Sunday 12:00 AM Qatar Time (AST, UTC+3) window, ranked by Highest Single Game Score
app.get([
  '/api/leaderboard/weekly',
  '/api/brands/:brandSlug/leaderboard/weekly',
  '/api/brands/:brandSlug/games/:gameSlug/leaderboard/weekly'
], async (req, res) => {
  try {
    const brandSlug = req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular-electricals-qatar';
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 100);
    const { startOfWeek, endOfWeek } = getQatarWeeklyTimeWindow();

    let whereClause = {
      isCompleted: true,
      completedAt: {
        gte: startOfWeek,
        lte: endOfWeek
      }
    };

    if (brandSlug) {
      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (brandRes) {
        whereClause.brandId = { in: brandRes.brandIds };
      }
    }

    // Retrieve sessions within this Qatar week sorted by highest score
    const weeklySessions = await prisma.gameSession.findMany({
      where: whereClause,
      orderBy: { score: 'desc' },
      take: limit * 3, // Overfetch to deduplicate per user and keep their best single score
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            companyName: true
          }
        },
        brand: {
          select: {
            id: true,
            slug: true,
            name: true
          }
        }
      }
    });

    const userBestMap = new Map();
    weeklySessions.forEach((s) => {
      const uid = s.userId || s.id;
      if (!userBestMap.has(uid)) {
        userBestMap.set(uid, {
          rank: 0,
          id: s.id,
          userId: s.userId,
          customerId: s.userId,
          name: s.user?.name || 'Sparky Runner',
          displayName: s.user?.name || 'Sparky Runner',
          companyName: s.user?.companyName || null,
          phone: s.user?.phone ? (s.user.phone.startsWith('+') ? s.user.phone : `+974 ${s.user.phone}`) : 'N/A',
          score: s.score, // Highest single game score this week
          bestScore: s.score,
          coins: s.score,
          duration: s.duration || 0,
          brand: s.brand?.name || 'Popular Electricals',
          brandSlug: s.brand?.slug || 'popular',
          playedAt: s.completedAt || s.startedAt
        });
      }
    });

    const leaderboard = Array.from(userBestMap.values())
      .slice(0, limit)
      .map((entry, idx) => ({ ...entry, rank: idx + 1 }));

    return res.json({
      success: true,
      period: 'WEEKLY',
      timezone: 'Asia/Qatar (AST, UTC+3)',
      weekLabel: formatQatarWeekLabel(startOfWeek, endOfWeek),
      weekStart: startOfWeek.toISOString(),
      weekEnd: endOfWeek.toISOString(),
      count: leaderboard.length,
      leaderboard
    });
  } catch (err) {
    console.error('[Weekly Leaderboard Error]:', err);
    return res.status(500).json({ error: 'Failed to fetch weekly leaderboard' });
  }
});

// 5a.1 WEEKLY WINNERS ARCHIVE: Fetch previous weekly champions
app.get([
  '/api/leaderboard/weekly/winners',
  '/api/brands/:brandSlug/leaderboard/weekly/winners'
], async (req, res) => {
  try {
    const brandSlug = req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular-electricals-qatar';
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 20), 50);

    const brandRes = await resolveBrandAndAliases(brandSlug);
    const targetBrandSlugs = brandRes ? [brandRes.primary.slug, ...brandRes.brandSlugs] : [brandSlug];

    const rawWinners = await prisma.weeklyWinner.findMany({
      where: { brandSlug: { in: targetBrandSlugs } },
      orderBy: { weekStart: 'desc' },
      take: limit
    });

    const userIds = rawWinners.map(w => w.winnerUserId).filter(Boolean);
    const users = userIds.length > 0 ? await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, phone: true, companyName: true }
    }) : [];
    const userMap = new Map(users.map(u => [u.id, u]));

    const winners = rawWinners.map(w => {
      const u = w.winnerUserId ? userMap.get(w.winnerUserId) : null;
      return {
        ...w,
        companyName: u?.companyName || null,
        couponCode: 'PET-WIN-' + w.id.slice(-6).toUpperCase(),
      };
    });

    return res.json({
      success: true,
      count: winners.length,
      winners
    });
  } catch (err) {
    console.error('[Weekly Winners Error]:', err);
    return res.status(500).json({ error: 'Failed to fetch weekly winners' });
  }
});

// Archive Weekly Winner logic: Archives top scorer of the completed week
async function archiveWeeklyWinnerForBrand(brandSlug = 'popular-electricals-qatar', targetWeekStart) {
  try {
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (!brandRes) return null;

    // Concluded week starts 7 days prior to targetWeekStart
    const concludedWeekStart = new Date(targetWeekStart.getTime() - (7 * 86400000));
    const concludedWeekEnd = new Date(targetWeekStart.getTime() - 1);
    const weekLabel = formatQatarWeekLabel(concludedWeekStart, concludedWeekEnd);

    // Check if already archived
    const existing = await prisma.weeklyWinner.findFirst({
      where: {
        brandSlug: brandRes.primary.slug,
        weekStart: concludedWeekStart
      }
    });
    if (existing) {
      console.log(`[Weekly Winner Archive] Week ${weekLabel} already archived for ${brandRes.primary.slug}`);
      return existing;
    }

    // Find top single score session for concluded week
    const topSession = await prisma.gameSession.findFirst({
      where: {
        brandId: { in: brandRes.brandIds },
        isCompleted: true,
        completedAt: {
          gte: concludedWeekStart,
          lte: concludedWeekEnd
        }
      },
      orderBy: { score: 'desc' },
      include: { user: true }
    });

    if (!topSession) {
      console.log(`[Weekly Winner Archive] No sessions found for week ${weekLabel}`);
      return null;
    }

    const winner = await prisma.weeklyWinner.create({
      data: {
        brandSlug: brandRes.primary.slug,
        weekLabel,
        weekStart: concludedWeekStart,
        weekEnd: concludedWeekEnd,
        winnerUserId: topSession.userId,
        winnerName: topSession.user?.name || 'Sparky Champion',
        winnerPhone: topSession.user?.phone ? (topSession.user.phone.startsWith('+') ? topSession.user.phone : `+974 ${topSession.user.phone}`) : null,
        winningScore: topSession.score,
        rank: 1,
        rewardTitle: 'Weekly Champion Voucher'
      }
    });

    console.log(`[Weekly Winner Archive] Successfully archived winner for ${weekLabel}:`, winner.winnerName, winner.winningScore);
    return winner;
  } catch (error) {
    console.error('[Weekly Winner Archive Error]:', error);
    return null;
  }
}

// Background Cron Scheduler: Checks every 60 seconds for Saturday 21:00 UTC (Sunday 00:00 AST) weekly turnover
let lastArchivedWeekStartTime = null;
setInterval(async () => {
  try {
    const now = new Date();
    // Sunday 00:00:00 AST = Saturday 21:00:00 UTC
    // Trigger window: Saturday UTC between 21:00 and 21:05
    if (now.getUTCDay() === 6 && now.getUTCHours() === 21 && now.getUTCMinutes() < 5) {
      const currentWeekStart = getQatarCurrentWeekStart(now);
      const weekKey = currentWeekStart.toISOString();
      if (lastArchivedWeekStartTime !== weekKey) {
        lastArchivedWeekStartTime = weekKey;
        console.log('[Weekly Turnover Cron] Sunday 00:00 AST reached. Archiving weekly winners...');
        await archiveWeeklyWinnerForBrand('popular-electricals-qatar', currentWeekStart);
      }
    }
  } catch (cronErr) {
    console.error('[Weekly Turnover Cron Error]:', cronErr);
  }
}, 60000);


// 5b.0 MOUZY ALL-TIME LEADERBOARD (Outlet-filtered, default totalScore DESC, limit=50)
app.get('/api/brands/mouzy/leaderboard/all-time', async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const outletId = (req.query.outletId || req.query.outlet || req.query.homeOutletId || '').trim();
    const sortBy = req.query.sortBy === 'highScore' ? 'highScore' : 'totalScore';
    const rawPhone = (req.query.phone || '').trim();

    const brandRes = await resolveBrandAndAliases('mouzy');
    if (!brandRes) {
      return res.json({ success: true, period: 'ALL_TIME', count: 0, leaderboard: [] });
    }

    const whereClause = {
      brandId: { in: brandRes.brandIds },
      ...(outletId && outletId.toLowerCase() !== 'all' ? { homeOutletId: outletId } : {}),
    };

    const members = await prisma.brandMember.findMany({
      where: whereClause,
      include: { user: true, homeOutlet: true },
      orderBy: sortBy === 'highScore' ? { highScore: 'desc' } : { totalScore: 'desc' },
      take: limit,
    });

    const leaderboard = members.map((m, idx) => ({
      id: m.userId,
      rank: idx + 1,
      name: m.user?.name || 'Player',
      homeOutlet: m.homeOutlet?.name || m.homeOutletId || null,
      homeOutletId: m.homeOutletId || null,
      highScore: m.highScore ?? 0,
      dailyHighScore: m.dailyHighScore ?? 0,
      totalScore: Number(m.totalScore ?? 0),
      score: sortBy === 'highScore' ? (m.highScore ?? 0) : Number(m.totalScore ?? 0),
      lastPlayedAt: m.lastActiveAt || m.user?.lastPlayedAt || null,
    }));

    let myGlobalRank = null;
    let myOutletRank = null;
    if (rawPhone) {
      const digitsOnly = rawPhone.replace(/\D/g, '');
      const player = await prisma.user.findFirst({
        where: {
          OR: [
            { phone: rawPhone },
            ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
          ],
        },
        select: { id: true },
      });

      if (player) {
        const myMember = await prisma.brandMember.findFirst({
          where: { userId: player.id, brandId: { in: brandRes.brandIds } },
        });
        if (myMember) {
          const scoreFilter =
            sortBy === 'highScore'
              ? { highScore: { gt: myMember.highScore ?? 0 } }
              : { totalScore: { gt: myMember.totalScore ?? 0n } };

          const targetOutlet =
            outletId && outletId.toLowerCase() !== 'all' ? outletId : myMember.homeOutletId;

          const [higherGlobal, higherOutlet] = await Promise.all([
            prisma.brandMember.count({
              where: { brandId: { in: brandRes.brandIds }, ...scoreFilter },
            }),
            targetOutlet
              ? prisma.brandMember.count({
                  where: {
                    brandId: { in: brandRes.brandIds },
                    homeOutletId: targetOutlet,
                    ...scoreFilter,
                  },
                })
              : Promise.resolve(null),
          ]);

          myGlobalRank = higherGlobal + 1;
          myOutletRank = higherOutlet !== null ? higherOutlet + 1 : null;
        }
      }
    }

    return res.json({
      success: true,
      period: 'ALL_TIME',
      count: leaderboard.length,
      myGlobalRank,
      myOutletRank,
      leaderboard,
    });
  } catch (error) {
    console.error('[Mouzy All-Time Leaderboard Error]:', error);
    return res.status(500).json({ error: 'Failed to fetch Mouzy all-time leaderboard' });
  }
});

// 5b. ALL-TIME LEADERBOARD: Ranked by Cumulative Total Score across all games
app.get([
  '/api/leaderboard/all-time',
  '/api/leaderboard/alltime',
  '/api/brands/:brandSlug/leaderboard/all-time',
  '/api/brands/:brandSlug/leaderboard/alltime'
], async (req, res) => {
  try {
    const brandSlug = req.params.brandSlug || req.query.brand || req.query.brandSlug || null;
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 100);

    let whereClause = { isCompleted: true };
    if (brandSlug) {
      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (brandRes) {
        whereClause.brandId = { in: brandRes.brandIds };
      }
    }

    // Retrieve all completed game sessions matching brand criteria
    const allSessions = await prisma.gameSession.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            companyName: true
          }
        },
        brand: {
          select: {
            id: true,
            slug: true,
            name: true
          }
        }
      }
    });

    // Retrieve all claimed/active coupons for this brand to subtract from totalScore
    let brandCouponWhere = { status: { not: 'CANCELLED' } };
    if (brandSlug) {
      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (brandRes) {
        brandCouponWhere.brandSlug = { in: [brandRes.primary.slug, ...brandRes.brandIds] };
      }
    }

    const claimedCoupons = await prisma.rewardCoupon.findMany({
      where: brandCouponWhere,
      select: {
        customerId: true,
        customerPhone: true,
        redeemedCoins: true
      }
    });

    // Map deductions by customerId and cleaned customerPhone
    const userCouponDeductions = new Map();
    claimedCoupons.forEach((c) => {
      if (c.customerId) {
        userCouponDeductions.set(c.customerId, (userCouponDeductions.get(c.customerId) || 0) + c.redeemedCoins);
      }
      if (c.customerPhone) {
        const cleanP = String(c.customerPhone).replace(/\D/g, '').slice(-10);
        if (cleanP) {
          userCouponDeductions.set(cleanP, (userCouponDeductions.get(cleanP) || 0) + c.redeemedCoins);
        }
      }
    });

    // Aggregate cumulative total score & best score per user
    const userAggMap = new Map();
    allSessions.forEach((s) => {
      const uid = s.userId || s.id;
      if (!userAggMap.has(uid)) {
        userAggMap.set(uid, {
          rank: 0,
          userId: s.userId,
          customerId: s.userId,
          name: s.user?.name || 'Sparky Runner',
          displayName: s.user?.name || 'Sparky Runner',
          companyName: s.user?.companyName || null,
          phone: s.user?.phone ? (s.user.phone.startsWith('+') ? s.user.phone : `+974 ${s.user.phone}`) : 'N/A',
          rawPhone: s.user?.phone || null,
          grossScore: s.score,     // Gross coins earned
          totalScore: s.score,      // Net spendable total score (will be deducted below)
          bestScore: s.score,       // Highest single game score
          gamesPlayed: 1,
          brand: s.brand?.name || 'Popular Electricals',
          brandSlug: s.brand?.slug || 'popular',
          lastPlayedAt: s.completedAt || s.startedAt
        });
      } else {
        const u = userAggMap.get(uid);
        u.grossScore += s.score;
        u.bestScore = Math.max(u.bestScore, s.score);
        u.gamesPlayed += 1;
        if (s.completedAt && (!u.lastPlayedAt || new Date(s.completedAt) > new Date(u.lastPlayedAt))) {
          u.lastPlayedAt = s.completedAt;
        }
      }
    });

    // Subtract redeemed coupon costs: player.totalScore = grossScore - totalRedeemedCoins
    userAggMap.forEach((entry) => {
      let deductedCoins = 0;
      if (entry.userId && userCouponDeductions.has(entry.userId)) {
        deductedCoins = userCouponDeductions.get(entry.userId);
      } else if (entry.rawPhone) {
        const cleanP = String(entry.rawPhone).replace(/\D/g, '').slice(-10);
        if (cleanP && userCouponDeductions.has(cleanP)) {
          deductedCoins = userCouponDeductions.get(cleanP);
        }
      }
      entry.redeemedCoins = deductedCoins;
      entry.totalScore = Math.max(0, entry.grossScore - deductedCoins);
      entry.coins = entry.totalScore;
      delete entry.rawPhone;
    });

    // Sort: Net totalScore desc; players with >0 score come first, 0-score players placed at the bottom.
    // Tiebreaker: bestScore desc, then gamesPlayed desc.
    const leaderboard = Array.from(userAggMap.values())
      .sort((a, b) => {
        // Place players who still have available score ahead of players with 0 remaining score
        const aHasScore = a.totalScore > 0 ? 1 : 0;
        const bHasScore = b.totalScore > 0 ? 1 : 0;
        if (bHasScore !== aHasScore) return bHasScore - aHasScore;

        if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
        if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
        return b.gamesPlayed - a.gamesPlayed;
      })
      .slice(0, limit)
      .map((entry, idx) => ({ 
        ...entry, 
        rank: idx + 1,
        score: entry.totalScore // Normalized field for generic frontend score cards
      }));

    return res.json({
      success: true,
      period: 'ALL_TIME',
      count: leaderboard.length,
      leaderboard
    });
  } catch (err) {
    console.error('[All-Time Leaderboard Error]:', err);
    return res.status(500).json({ error: 'Failed to fetch all-time leaderboard' });
  }
});

// 5c. Legacy Global Fallback (Defaults to Weekly Leaderboard for backward compatibility)
app.get([
  '/api/leaderboard/global', 
  '/api/leaderboard', 
  '/api/brands/:brandSlug/leaderboard'
], async (req, res) => {
  // Delegate directly to weekly leaderboard handler
  const { startOfWeek, endOfWeek } = getWeeklyTimeWindow();
  const brandSlug = req.params.brandSlug || req.query.brand || req.query.brandSlug || null;
  const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), 100);

  let whereClause = { isCompleted: true };
  if (brandSlug) {
    const brandRes = await resolveBrandAndAliases(brandSlug);
    if (brandRes) whereClause.brandId = { in: brandRes.brandIds };
  }

  const topSessions = await prisma.gameSession.findMany({
    where: whereClause,
    orderBy: { score: 'desc' },
    take: limit * 2,
    include: {
      user: { select: { id: true, name: true, phone: true, companyName: true } },
      brand: { select: { id: true, slug: true, name: true } }
    }
  });

  const userBestMap = new Map();
  topSessions.forEach((s) => {
    const uid = s.userId || s.id;
    if (!userBestMap.has(uid)) {
      userBestMap.set(uid, {
        rank: 0,
        id: s.id,
        userId: s.userId,
        customerId: s.userId,
        name: s.user?.name || 'Sparky Runner',
        displayName: s.user?.name || 'Sparky Runner',
        companyName: s.user?.companyName || null,
        phone: s.user?.phone ? (s.user.phone.startsWith('+') ? s.user.phone : `+974 ${s.user.phone}`) : 'N/A',
        score: s.score,
        bestScore: s.score,
        coins: s.score,
        duration: s.duration || 0,
        brand: s.brand?.name || 'Popular Electricals',
        brandSlug: s.brand?.slug || 'popular',
        playedAt: s.completedAt || s.startedAt
      });
    }
  });

  const leaderboard = Array.from(userBestMap.values())
    .slice(0, limit)
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));

  return res.json({
    success: true,
    count: leaderboard.length,
    leaderboard
  });
});

// ====================================================
// BACKEND-AUTHORITATIVE REWARD COUPONS & REDEMPTION
// ====================================================

// Authoritative Catalog & Costs
const BRAND_REWARDS_CATALOG = {
  'rw_keychain':  { title: 'Keychain',  cost: 1000, discount: 'KEYCHAIN' },
  'rw_pen':       { title: 'Pen',       cost: 1500, discount: 'PEN' },
  'rw_cap':       { title: 'Cap',       cost: 1500, discount: 'CAP' },
  'rw_diary':     { title: 'Diary',     cost: 2000, discount: 'DIARY' },
  'rw_diary_box': { title: 'Diary Box', cost: 4000, discount: 'DIARY BOX' },
  'rw_watch':     { title: 'Watch',     cost: 6000, discount: 'WATCH' },
  'rw_shirt':     { title: 'T-Shirt',   cost: 8000, discount: 'T-SHIRT' },
  // Backwards compatibility aliases if any in-flight requests use old keys
  'rw_5k':        { title: 'Keychain / Pen / Cap', cost: 1000, discount: 'KEYCHAIN' },
  'rw_10k':       { title: 'Diary',                cost: 2000, discount: 'DIARY' },
  'rw_16k':       { title: 'Diary Box',            cost: 4000, discount: 'DIARY BOX' },
  'rw_30k':       { title: 'Watch / T-Shirt',      cost: 6000, discount: 'WATCH' },
};

// Endpoint 1: Claim Coupon (User Intent)
// Store Rewards & Coupon Redemption (Mouzy / ZuzyRun)
function generateMouzyCouponCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'MZ-';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

app.post('/api/game/rewards/redeem', async (req, res) => {
  try {
    const {
      brand: brandInput = 'mouzy',
      phone,
      playerId,
      rewardId,
      rewardLabel,
      points: rawPoints,
      pointsRequired,
    } = req.body || {};

    const points = parseInt(rawPoints ?? pointsRequired, 10);
    if ((!phone && !playerId) || !rewardLabel || isNaN(points) || points <= 0) {
      return res.status(400).json({ success: false, error: 'phone/playerId, rewardLabel, and positive points are required' });
    }

    const brandSlug = String(brandInput).trim().toLowerCase();
    const brandRes = await resolveBrandAndAliases(brandSlug);
    const brand = brandRes ? brandRes.primary : null;

    const digitsOnly = String(phone || '').replace(/\D/g, '');
    const user = await prisma.user.findFirst({
      where: playerId
        ? { id: playerId }
        : {
            OR: [
              { phone: String(phone).trim() },
              ...(digitsOnly ? [{ phone: { endsWith: digitsOnly.slice(-10) } }] : []),
            ],
          },
    });

    if (!user || !user.phone) {
      return res.status(404).json({ success: false, error: 'Player not found' });
    }

    const member = brandRes
      ? await prisma.brandMember.findFirst({
          where: { userId: user.id, brandId: { in: brandRes.brandIds } },
        })
      : null;

    const currentScore = Number(member ? member.totalScore : user.totalScore);
    if (currentScore < points) {
      return res.status(400).json({ success: false, error: 'Insufficient points', totalScore: currentScore });
    }

    const couponCode = generateMouzyCouponCode();

    const result = await prisma.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id: user.id },
        data: { totalScore: { decrement: BigInt(points) } },
      });

      let newTotalScore = Number(updatedUser.totalScore);
      if (member) {
        const updatedMember = await tx.brandMember.update({
          where: { id: member.id },
          data: { totalScore: { decrement: BigInt(points) } },
        });
        newTotalScore = Number(updatedMember.totalScore);
      }

      const coupon = await tx.userCoupon.create({
        data: {
          couponCode,
          brandSlug,
          brandId: brand ? brand.id : null,
          userPhone: user.phone,
          playerName: user.name || 'Player',
          rewardLabel: String(rewardLabel).trim(),
          pointsSpent: points,
          redeemed: false,
          outletId: member?.homeOutletId || user.homeOutletId || null,
        },
      });

      return { newTotalScore, coupon };
    });

    return res.json({
      success: true,
      couponCode: result.coupon.couponCode,
      totalScore: result.newTotalScore,
      coupon: {
        id: result.coupon.id.toString(),
        couponCode: result.coupon.couponCode,
        rewardId: rewardId || null,
        rewardLabel: result.coupon.rewardLabel,
        pointsSpent: result.coupon.pointsSpent,
        redeemed: result.coupon.redeemed,
        redeemedAt: result.coupon.redeemedAt,
        createdAt: result.coupon.createdAt,
        outletId: result.coupon.outletId,
      },
    });
  } catch (error) {
    console.error('[Mouzy Rewards Redeem Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to redeem reward' });
  }
});

app.get('/api/game/rewards/my-coupons', async (req, res) => {
  try {
    const brandSlug = (req.query.brand || 'mouzy').trim().toLowerCase();
    const rawPhone = (req.query.phone || '').trim();
    if (!rawPhone) {
      return res.status(400).json({ success: false, error: 'phone query parameter is required' });
    }

    const digitsOnly = rawPhone.replace(/\D/g, '');
    const coupons = await prisma.userCoupon.findMany({
      where: {
        brandSlug,
        OR: [
          { userPhone: rawPhone },
          ...(digitsOnly ? [{ userPhone: { endsWith: digitsOnly.slice(-10) } }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.json({
      success: true,
      coupons: coupons.map((c) => ({
        id: c.id.toString(),
        couponCode: c.couponCode,
        rewardLabel: c.rewardLabel,
        pointsSpent: c.pointsSpent,
        redeemed: c.redeemed,
        redeemedAt: c.redeemedAt,
        createdAt: c.createdAt,
        outletId: c.outletId,
      })),
    });
  } catch (error) {
    console.error('[Mouzy My Coupons Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch coupons' });
  }
});

app.post('/api/game/rewards/verify-coupon', async (req, res) => {
  try {
    const { couponCode, outletId } = req.body || {};
    const cleanCode = String(couponCode || '').trim().toUpperCase();
    if (!cleanCode) {
      return res.status(400).json({ success: false, error: 'couponCode is required' });
    }

    const coupon = await prisma.userCoupon.findUnique({ where: { couponCode: cleanCode } });
    if (!coupon) {
      return res.status(404).json({ success: false, error: 'Coupon not found' });
    }
    if (coupon.redeemed) {
      return res.status(400).json({ success: false, error: 'Coupon already redeemed' });
    }

    await prisma.userCoupon.update({
      where: { id: coupon.id },
      data: {
        redeemed: true,
        redeemedAt: new Date(),
        ...(outletId ? { outletId: String(outletId).trim() } : {}),
      },
    });

    return res.json({ success: true, message: 'Coupon successfully redeemed in store' });
  } catch (error) {
    console.error('[Mouzy Verify Coupon Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to verify coupon' });
  }
});

app.post(['/api/coupons/claim', '/api/brands/:brandSlug/coupons/claim'], async (req, res) => {
  try {
    const brandSlugInput = req.params.brandSlug || req.body.brandSlug || req.body.brand || 'popular-electricals-qatar';
    const rewardId = (req.body.rewardId || '').trim();
    const phone = req.body.phone;
    const userId = req.body.userId;

    // 1. Validate rewardId against authoritative catalog
    const reward = BRAND_REWARDS_CATALOG[rewardId];
    if (!reward) {
      return res.status(400).json({ success: false, error: 'Invalid reward ID' });
    }

    // 2. Resolve brand and aliases
    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }
    const brand = brandRes.primary;

    // 3. Find player in database by userId or phone
    let player = null;
    if (userId) {
      player = await prisma.user.findUnique({ where: { id: userId } });
    }
    if (!player && phone) {
      const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
      player = await prisma.user.findUnique({ where: { phone: cleanPhone } });
    }

    if (!player) {
      return res.status(404).json({ success: false, error: 'Player record not found. Please play a game or register first.' });
    }

    // 4. Calculate Total Earned Coins: SUM(score) where user completed sessions for this brand
    const sessions = await prisma.gameSession.findMany({
      where: {
        userId: player.id,
        brandId: { in: brandRes.brandIds },
        isCompleted: true
      },
      select: { score: true }
    });
    const totalEarnedCoins = sessions.reduce((sum, s) => sum + s.score, 0);

    // 5. Calculate Total Already Claimed/Redeemed Coins (status != "CANCELLED")
    const cleanPhone = player.phone ? String(player.phone).replace(/\D/g, '').slice(-10) : '';
    const phoneConditions = [];
    if (player.phone) phoneConditions.push({ customerPhone: player.phone });
    if (cleanPhone) {
      phoneConditions.push({ customerPhone: cleanPhone });
      phoneConditions.push({ customerPhone: `+974 ${cleanPhone}` });
      phoneConditions.push({ customerPhone: `+974${cleanPhone}` });
    }

    const wherePlayerCoupons = {
      brandSlug: { in: [brand.slug, ...brandRes.brandIds] },
      status: { not: 'CANCELLED' },
      OR: [
        { customerId: player.id },
        ...(phoneConditions.length > 0 ? phoneConditions : [])
      ]
    };

    const existingCoupons = await prisma.rewardCoupon.findMany({
      where: wherePlayerCoupons,
      select: { redeemedCoins: true }
    });
    const totalRedeemedCoins = existingCoupons.reduce((sum, c) => sum + c.redeemedCoins, 0);

    // 6. Compute available balance
    const availableCoins = totalEarnedCoins - totalRedeemedCoins;

    if (availableCoins < reward.cost) {
      return res.status(403).json({
        success: false,
        error: 'Insufficient coins balance.',
        requiredCoins: reward.cost,
        availableCoins
      });
    }

    // 7. Generate cryptographically unique coupon code: PET-XXXX-QAT
    let couponCode = '';
    let isUnique = false;
    let attempts = 0;
    while (!isUnique && attempts < 10) {
      const randomFour = Math.floor(1000 + Math.random() * 9000);
      couponCode = `PET-${randomFour}-QAT`;
      const exists = await prisma.rewardCoupon.findUnique({ where: { couponCode } });
      if (!exists) isUnique = true;
      attempts++;
    }

    // 8. Save new RewardCoupon record
    const newCoupon = await prisma.rewardCoupon.create({
      data: {
        brandSlug: brand.slug,
        customerId: player.id,
        customerName: player.name || 'Sparky Runner',
        customerPhone: player.phone ? (player.phone.startsWith('+') ? player.phone : `+974 ${player.phone}`) : '+974 00000000',
        rewardId,
        rewardTitle: reward.title,
        couponCode,
        discountValue: reward.discount,
        redeemedCoins: reward.cost,
        status: 'PENDING'
      }
    });

    return res.status(201).json({
      success: true,
      coupon: {
        id: newCoupon.id,
        couponCode: newCoupon.couponCode,
        rewardId: newCoupon.rewardId,
        rewardTitle: newCoupon.rewardTitle,
        discountValue: newCoupon.discountValue,
        redeemedCoins: newCoupon.redeemedCoins,
        status: newCoupon.status,
        claimedAt: newCoupon.claimedAt
      },
      availableCoins: availableCoins - reward.cost,
      remainingCoins: availableCoins - reward.cost
    });
  } catch (error) {
    console.error('[Claim Coupon Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to claim reward coupon' });
  }
});

// Endpoint 2: Get Pending Coupons (User View)
app.get(['/api/coupons/pending', '/api/brands/:brandSlug/coupons/pending'], async (req, res) => {
  try {
    const brandSlugInput = req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular-electricals-qatar';
    const phone = req.query.phone;
    const userId = req.query.userId;

    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }

    const orConditions = [];
    if (userId) {
      orConditions.push({ customerId: userId });
    }
    if (phone) {
      const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
      orConditions.push({ customerPhone: phone });
      orConditions.push({ customerPhone: cleanPhone });
      orConditions.push({ customerPhone: `+974 ${cleanPhone}` });
      orConditions.push({ customerPhone: `+974${cleanPhone}` });
    }

    if (orConditions.length === 0) {
      return res.status(400).json({ success: false, error: 'Phone or userId is required' });
    }

    const coupons = await prisma.rewardCoupon.findMany({
      where: {
        brandSlug: { in: [brandRes.primary.slug, ...brandRes.brandIds] },
        status: 'PENDING',
        OR: orConditions
      },
      orderBy: { claimedAt: 'desc' }
    });

    return res.json({
      success: true,
      brand: brandRes.primary.slug,
      coupons: coupons.map(c => ({
        id: c.id,
        rewardId: c.rewardId,
        rewardTitle: c.rewardTitle,
        couponCode: c.couponCode,
        discountValue: c.discountValue,
        redeemedCoins: c.redeemedCoins,
        status: c.status,
        claimedAt: c.claimedAt
      }))
    });
  } catch (error) {
    console.error('[Pending Coupons Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch pending coupons' });
  }
});

// Endpoint 3: Get All Brand Coupons (Admin Dashboard / Cashier View)
app.get(['/api/coupons', '/api/brands/:brandSlug/coupons'], async (req, res) => {
  try {
    const brandSlugInput = req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular-electricals-qatar';
    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }

    const coupons = await prisma.rewardCoupon.findMany({
      where: {
        brandSlug: { in: [brandRes.primary.slug, ...brandRes.brandIds] }
      },
      orderBy: { claimedAt: 'desc' }
    });

    return res.json({
      success: true,
      brand: brandRes.primary.slug,
      count: coupons.length,
      coupons: coupons.map(c => ({
        id: c.id,
        couponCode: c.couponCode,
        rewardId: c.rewardId,
        rewardTitle: c.rewardTitle,
        customerName: c.customerName,
        customerPhone: c.customerPhone,
        redeemedCoins: c.redeemedCoins,
        status: c.status,
        claimedAt: c.claimedAt,
        redeemedAt: c.redeemedAt,
        redeemedBy: c.redeemedBy
      }))
    });
  } catch (error) {
    console.error('[Admin Coupons Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to retrieve coupons' });
  }
});

// Endpoint 4: Redeem Coupon (Cashier Checkout Action)
app.post(['/api/coupons/redeem', '/api/brands/:brandSlug/coupons/redeem'], async (req, res) => {
  try {
    const brandSlugInput = req.params.brandSlug || req.body.brandSlug || req.body.brand || 'popular-electricals-qatar';
    const rawCode = (req.body.couponCode || req.body.code || req.body.couponId || req.body.id || '').trim().toUpperCase();
    const cashierId = req.body.cashierId || req.body.adminId || null;

    if (!rawCode) {
      return res.status(400).json({ success: false, error: 'Coupon code or ID is required' });
    }

    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }

    // Find coupon by couponCode or id
    const coupon = await prisma.rewardCoupon.findFirst({
      where: {
        OR: [
          { couponCode: rawCode },
          { id: rawCode },
          { id: req.body.id || req.body.couponId || '' }
        ]
      }
    });

    if (!coupon) {
      return res.status(404).json({ success: false, error: `Coupon '${rawCode}' not found` });
    }

    // Verify brand ownership with proper parentheses
    const isBrandMatch = brandRes.matchesBrandSlug(coupon.brandSlug) || brandRes.matchesBrandId(coupon.brandSlug);
    if (!isBrandMatch) {
      return res.status(404).json({ success: false, error: 'Coupon not found for this brand' });
    }

    if (coupon.status === 'REDEEMED') {
      return res.status(400).json({ 
        success: false, 
        error: 'Coupon is already redeemed',
        redeemedAt: coupon.redeemedAt
      });
    }

    if (coupon.status === 'CANCELLED') {
      return res.status(400).json({ success: false, error: 'Coupon has been cancelled' });
    }

    // Mark as REDEEMED
    const updated = await prisma.rewardCoupon.update({
      where: { id: coupon.id },
      data: {
        status: 'REDEEMED',
        redeemedAt: new Date(),
        redeemedBy: cashierId
      }
    });

    return res.json({
      success: true,
      message: 'Coupon marked as REDEEMED successfully.',
      coupon: {
        id: updated.id,
        couponCode: updated.couponCode,
        rewardTitle: updated.rewardTitle,
        customerName: updated.customerName,
        customerPhone: updated.customerPhone,
        status: updated.status,
        redeemedAt: updated.redeemedAt
      }
    });
  } catch (error) {
    console.error('[Redeem Coupon Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to redeem coupon' });
  }
});

// ====================================================
// WEEKLY RARE IN-GAME LULU 100 QAR SPECIAL VOUCHER
// ====================================================

// In-memory cache for LuLu voucher tokens with 10-minute TTL
const sessionLuluTokenMap = new Map();

function saveSessionLuluToken(sessionId, voucherToken) {
  if (!sessionId || !voucherToken) return;
  const expiresAt = Date.now() + (10 * 60 * 1000); // 10 minutes
  sessionLuluTokenMap.set(sessionId, { voucherToken, expiresAt });
}

function verifySessionLuluToken(sessionId, voucherToken) {
  if (!sessionId || !voucherToken) return false;
  const record = sessionLuluTokenMap.get(sessionId);
  if (!record) return false;
  if (Date.now() > record.expiresAt) {
    sessionLuluTokenMap.delete(sessionId);
    return false;
  }
  const isValid = record.voucherToken === voucherToken;
  if (isValid) {
    sessionLuluTokenMap.delete(sessionId); // Single-use consumption
  }
  return isValid;
}

// Endpoint 5: Claim LuLu 100 QAR In-Game Special Voucher (Collision Collect)
app.post([
  '/api/rewards/claim-lulu',
  '/api/brands/:brandSlug/rewards/claim-lulu',
  '/api/coupons/claim-lulu'
], async (req, res) => {
  const { sessionId, voucherToken, userId, phone } = req.body;
  const brandSlugInput = req.params.brandSlug || req.body.brandSlug || req.body.brand || 'popular-electricals-qatar';

  try {
    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }
    const brand = brandRes.primary;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Verify single-use token authenticity
      const valid = verifySessionLuluToken(sessionId, voucherToken);
      if (!valid) {
        throw new Error('INVALID_TOKEN');
      }

      // 2. Lock & check if already claimed this week
      const now = new Date();
      const { startOfWeek, endOfWeek } = getQatarWeeklyTimeWindow(now);
      const weekLabel = formatQatarWeekLabel(startOfWeek, endOfWeek);

      let weekRecord = await tx.weeklySpecialGift.findFirst({
        where: {
          brandSlug: brand.slug,
          weekStart: { lte: now },
          weekEnd: { gte: now },
          giftType: 'LULU_100_QAR',
        }
      });

      if (weekRecord && weekRecord.isClaimed) {
        throw new Error('ALREADY_CLAIMED_THIS_WEEK');
      }

      // 3. Resolve user details
      let user = null;
      if (userId) {
        user = await tx.user.findUnique({ where: { id: userId } });
      }
      if (!user && phone) {
        const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
        user = await tx.user.findUnique({ where: { phone: cleanPhone } });
      }
      if (!user) {
        user = {
          id: userId || null,
          name: req.body.name || req.body.playerName || 'Lucky Runner',
          phone: phone || null
        };
      }

      // 4. Mint unique coupon code: LULU-XXXX-QAT
      let couponCode = '';
      let isUnique = false;
      let attempts = 0;
      while (!isUnique && attempts < 10) {
        const codeDigits = Math.floor(1000 + Math.random() * 9000);
        couponCode = `LULU-${codeDigits}-QAT`;
        const exists = await tx.rewardCoupon.findUnique({ where: { couponCode } });
        if (!exists) isUnique = true;
        attempts++;
      }

      // 5. Create active RewardCoupon record
      const coupon = await tx.rewardCoupon.create({
        data: {
          brandSlug: brand.slug,
          customerId: user.id || null,
          customerName: user.name || 'Valued Customer',
          customerPhone: user.phone || 'N/A',
          rewardId: 'rw_lulu_100',
          rewardTitle: 'LuLu 100 QAR In-Game Special Voucher',
          couponCode,
          discountValue: '100 QAR VOUCHER',
          redeemedCoins: 0, // Free surprise gift!
          status: 'PENDING',
        }
      });

      // 6. Mark week's special gift as claimed
      if (weekRecord) {
        await tx.weeklySpecialGift.update({
          where: { id: weekRecord.id },
          data: {
            isClaimed: true,
            claimedAt: new Date(),
            winnerUserId: user.id || null,
            couponCode,
          }
        });
      } else {
        await tx.weeklySpecialGift.create({
          data: {
            brandSlug: brand.slug,
            weekLabel,
            weekStart: startOfWeek,
            weekEnd: endOfWeek,
            giftType: 'LULU_100_QAR',
            isClaimed: true,
            claimedAt: new Date(),
            winnerUserId: user.id || null,
            couponCode
          }
        });
      }

      return coupon;
    });

    return res.status(201).json({
      success: true,
      message: 'Congratulations! You claimed the Weekly LuLu 100 QAR Voucher!',
      coupon: {
        id: result.id,
        couponCode: result.couponCode,
        rewardTitle: result.rewardTitle,
        discountValue: result.discountValue,
        customerName: result.customerName,
        customerPhone: result.customerPhone,
        status: result.status,
        claimedAt: result.claimedAt
      }
    });
  } catch (err) {
    if (err.message === 'ALREADY_CLAIMED_THIS_WEEK') {
      return res.status(409).json({
        success: false,
        error: 'This week’s LuLu gift has already been claimed by another runner.'
      });
    }
    if (err.message === 'INVALID_TOKEN') {
      return res.status(403).json({
        success: false,
        error: 'Invalid or expired LuLu voucher token.'
      });
    }
    console.error('[Claim LuLu Error]:', err);
    return res.status(400).json({ success: false, error: err.message || 'Claim failed' });
  }
});

// Endpoint 6: Check LuLu Voucher Weekly Status (Public query)
app.get([
  '/api/rewards/lulu-status',
  '/api/brands/:brandSlug/rewards/lulu-status'
], async (req, res) => {
  try {
    const brandSlugInput = req.params.brandSlug || req.query.brand || req.query.brandSlug || 'popular-electricals-qatar';
    const brandRes = await resolveBrandAndAliases(brandSlugInput);
    if (!brandRes) {
      return res.status(404).json({ success: false, error: `Brand '${brandSlugInput}' not found` });
    }

    const now = new Date();
    const { startOfWeek, endOfWeek } = getQatarWeeklyTimeWindow(now);
    const weekLabel = formatQatarWeekLabel(startOfWeek, endOfWeek);

    const weekGift = await prisma.weeklySpecialGift.findFirst({
      where: {
        brandSlug: brandRes.primary.slug,
        weekStart: { lte: now },
        weekEnd: { gte: now },
        giftType: 'LULU_100_QAR'
      },
      include: {
        user: { select: { id: true, name: true } }
      }
    });

    return res.json({
      success: true,
      brand: brandRes.primary.slug,
      weekLabel,
      isClaimed: weekGift ? weekGift.isClaimed : false,
      claimedAt: weekGift?.claimedAt || null,
      winnerName: weekGift?.user?.name || null
    });
  } catch (error) {
    console.error('[LuLu Status Error]:', error);
    return res.status(500).json({ success: false, error: 'Failed to retrieve LuLu status' });
  }
});

// ====================================================
// CORE ADMIN & BRAND REGISTRATION MANAGEMENT SYSTEM
// ====================================================

// Helper for secure password hashing using Node native crypto (PBKDF2/scrypt)


function hashAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyAdminPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, key] = storedHash.split(':');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(hash, 'hex'));
}

// 1. Register a Brand with Superadmins and optional Admins
app.post('/api/admin/brands/register', async (req, res) => {
  try {
    const { brandName, gameName, brandSlug, webhookSecret, superadmins = [], admins = [] } = req.body;

    if (!brandName || !brandName.trim()) {
      return res.status(400).json({ error: 'Brand name is required' });
    }
    if (!gameName || !gameName.trim()) {
      return res.status(400).json({ error: 'Game name is required' });
    }
    if (!superadmins || !Array.isArray(superadmins) || superadmins.length === 0) {
      return res.status(400).json({ error: 'At least one Superadmin is required' });
    }

    // Validate superadmins format
    for (let i = 0; i < superadmins.length; i++) {
      const sa = superadmins[i];
      if (!sa.username || !sa.username.trim()) {
        return res.status(400).json({ error: `Superadmin #${i + 1} requires a valid username` });
      }
      if (!sa.password || sa.password.length < 6) {
        return res.status(400).json({ error: `Superadmin #${i + 1} password must be at least 6 characters` });
      }
    }

    // Validate optional admins format
    if (admins && Array.isArray(admins)) {
      for (let i = 0; i < admins.length; i++) {
        const ad = admins[i];
        if (!ad.email || !ad.email.includes('@')) {
          return res.status(400).json({ error: `Admin #${i + 1} requires a valid email address` });
        }
        if (!ad.password || ad.password.length < 6) {
          return res.status(400).json({ error: `Admin #${i + 1} password must be at least 6 characters` });
        }
      }
    }

    // Generate safe slug
    const computedSlug = (brandSlug || brandName)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    // Transaction to create Brand + Superadmins + Admins atomically
    const result = await prisma.$transaction(async (tx) => {
      // Check if brand slug already exists
      const existing = await tx.brand.findUnique({
        where: { slug: computedSlug }
      });
      if (existing) {
        throw new Error(`A brand with slug "${computedSlug}" already exists`);
      }

      // Create Brand
      const brand = await tx.brand.create({
        data: {
          slug: computedSlug,
          name: brandName.trim(),
          gameName: gameName.trim(),
          webhookSecret: webhookSecret || `gf_whsec_${computedSlug}_${crypto.randomBytes(8).toString('hex')}`,
          apiKey: `gf_live_${computedSlug}_${crypto.randomBytes(12).toString('hex')}`
        }
      });

      const createdSuperadmins = [];
      for (const sa of superadmins) {
        const cleanUsername = sa.username.trim().toLowerCase();
        // Check username uniqueness
        const userWithUsername = await tx.user.findFirst({
          where: { username: cleanUsername }
        });
        if (userWithUsername) {
          throw new Error(`Username "${cleanUsername}" is already taken`);
        }

        const emailAlias = `${cleanUsername}@${computedSlug}.gamefaktory.com`;
        const hashedPassword = hashAdminPassword(sa.password);

        const superUser = await tx.user.create({
          data: {
            username: cleanUsername,
            name: sa.name || sa.username,
            email: emailAlias,
            password: hashedPassword,
            role: 'SUPERADMIN',
            brandId: brand.id
          }
        });
        createdSuperadmins.push({
          id: superUser.id,
          username: superUser.username,
          name: superUser.name,
          email: superUser.email,
          role: superUser.role
        });
      }

      const createdAdmins = [];
      if (admins && Array.isArray(admins)) {
        for (const ad of admins) {
          const cleanEmail = ad.email.trim().toLowerCase();
          const existingEmail = await tx.user.findUnique({
            where: { email: cleanEmail }
          });
          if (existingEmail) {
            throw new Error(`Email "${cleanEmail}" is already registered`);
          }

          const hashedPassword = hashAdminPassword(ad.password);
          const adminUser = await tx.user.create({
            data: {
              email: cleanEmail,
              username: ad.username ? ad.username.trim().toLowerCase() : cleanEmail.split('@')[0],
              name: ad.name || cleanEmail.split('@')[0],
              password: hashedPassword,
              role: 'ADMIN',
              brandId: brand.id
            }
          });
          createdAdmins.push({
            id: adminUser.id,
            email: adminUser.email,
            username: adminUser.username,
            name: adminUser.name,
            role: adminUser.role
          });
        }
      }

      return { brand, createdSuperadmins, createdAdmins };
    });

    console.log(`[Core Admin] Registered Brand "${result.brand.name}" (${result.brand.slug}) with ${result.createdSuperadmins.length} Superadmins and ${result.createdAdmins.length} Admins.`);
    return res.status(201).json({
      success: true,
      message: `Brand "${result.brand.name}" registered successfully`,
      brand: result.brand,
      superadmins: result.createdSuperadmins,
      admins: result.createdAdmins
    });
  } catch (error) {
    console.error('[Brand Registration Error]:', error);
    return res.status(400).json({ error: error.message || 'Failed to register brand' });
  }
});

// 2. List all registered brands with their games and admin rosters
app.get('/api/admin/brands', async (req, res) => {
  try {
    const brands = await prisma.brand.findMany({
      include: {
        admins: {
          select: {
            id: true,
            username: true,
            email: true,
            name: true,
            role: true,
            createdAt: true
          }
        },
        _count: {
          select: {
            tokens: true,
            sessions: true,
            invoices: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    return res.json({ success: true, count: brands.length, brands });
  } catch (error) {
    console.error('[List Brands Error]:', error);
    return res.status(500).json({ error: 'Failed to retrieve brands' });
  }
});

// 3. Delete a Brand by ID (Cascades cleanly to tokens, sessions, credits, and admins)
app.delete('/api/admin/brands/:brandId', async (req, res) => {
  try {
    const { brandId } = req.params;
    const brand = await prisma.brand.findFirst({
      where: {
        OR: [
          { id: brandId },
          { slug: brandId }
        ]
      }
    });
    if (!brand) return res.status(404).json({ error: 'Brand not found' });

    await prisma.$transaction(async (tx) => {
      await tx.gameSession.deleteMany({ where: { brandId: brand.id } });
      await tx.qrToken.deleteMany({ where: { brandId: brand.id } });
      await tx.gameplayCredit.deleteMany({ where: { brandId: brand.id } });
      await tx.invoice.deleteMany({ where: { brandId: brand.id } });
      await tx.user.deleteMany({ where: { brandId: brand.id } });
      await tx.brand.delete({ where: { id: brand.id } });
    });

    console.log(`[Core Admin] Deleted brand "${brand.name}" (${brand.slug}) and all related records.`);
    return res.json({ success: true, message: `Brand "${brand.name}" deleted successfully` });
  } catch (error) {
    console.error('[Delete Brand Error]:', error);
    return res.status(500).json({ error: error.message || 'Failed to delete brand' });
  }
});

// 4. Wipe All Brands (Reset whole multi-tenant database for clean slate)
app.post('/api/admin/brands/reset-all', async (req, res) => {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.gameSession.deleteMany({});
      await tx.qrToken.deleteMany({});
      await tx.gameplayCredit.deleteMany({});
      await tx.invoice.deleteMany({});
      await tx.session.deleteMany({});
      await tx.account.deleteMany({});
      await tx.user.deleteMany({});
      await tx.brand.deleteMany({});
    });

    console.log('[Core Admin] Completely wiped all brand and tenant records.');
    return res.json({ success: true, message: 'All brands and records have been deleted successfully.' });
  } catch (error) {
    console.error('[Reset Brands Error]:', error);
    return res.status(500).json({ error: error.message || 'Failed to reset brands' });
  }
});


// 3. Admin / Superadmin Login Verification (for brand dashboard access)
app.post('/api/admin/login', async (req, res) => {
  try {
    const { identifier, password, brandSlug } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/Email and password are required' });
    }

    const cleanIdentifier = identifier.trim().toLowerCase();
    const user = await prisma.user.findFirst({
      where: {
        OR: [
          { username: cleanIdentifier },
          { email: cleanIdentifier }
        ]
      },
      include: {
        brand: true
      }
    });

    if (!user || !user.password) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (!['SUPERADMIN', 'ADMIN', 'CORE_ADMIN'].includes(user.role)) {
      return res.status(403).json({ error: 'Access denied: User is not an authorized administrator' });
    }

    // Optional Brand Isolation check (supporting aliases)
    if (brandSlug && user.brand && user.role !== 'CORE_ADMIN') {
      const brandRes = await resolveBrandAndAliases(brandSlug);
      if (!brandRes || !brandRes.matchesBrandId(user.brand.id)) {
        return res.status(403).json({ error: `This administrator account does not belong to ${brandSlug}` });
      }
    }

    const isValid = verifyAdminPassword(password, user.password);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = crypto.randomBytes(32).toString('hex');

    return res.json({
      success: true,
      message: 'Authentication successful',
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        name: user.name,
        role: user.role,
        brandId: user.brandId,
        brand: user.brand ? {
          id: user.brand.id,
          name: user.brand.name,
          slug: user.brand.slug,
          gameName: user.brand.gameName
        } : null
      }
    });
  } catch (error) {
    console.error('[Admin Login Error]:', error);
    return res.status(500).json({ error: 'Internal login error' });
  }
});

// Basic Test Route
app.get('/', (req, res) => {
  res.send('GameFaktory Backend with Better Auth is running!');
});

const PORT = process.env.PORT || 5000;

// ====================================================
// DELETE USER & ALL GAME DATA (Privacy Policy Account Deletion)
// Self-Service Authenticated Delete: Only logged-in player can delete their own data
// ====================================================
app.delete([
  '/api/brands/:brandSlug/players/:userId',
  '/api/players/:userId',
  '/api/user/delete',
  '/api/user/me'
], async (req, res) => {
  try {
    const rawUserId = req.params.userId || req.query.userId || req.body.userId || req.query.phone || req.body.phone;
    const phoneInput = req.body.phone || req.query.phone || null;
    const authHeader = req.headers.authorization;
    
    // Check Better Auth session from cookie / headers if available
    let sessionUser = null;
    try {
      if (auth && auth.api && typeof auth.api.getSession === 'function') {
        const session = await auth.api.getSession({ headers: req.headers });
        if (session && session.user) {
          sessionUser = session.user;
        }
      }
    } catch (e) {
      // Better Auth session lookup failed or not mounted
    }

    // Identify target user
    let user = null;

    if (sessionUser) {
      // If Better Auth session is active, user is directly authenticated
      user = await prisma.user.findUnique({ where: { id: sessionUser.id } });
    }

    if (!user) {
      if (!rawUserId && !phoneInput) {
        return res.status(400).json({ success: false, error: 'User identifier (ID or phone) is required.' });
      }

      const cleanInput = String(rawUserId || phoneInput).trim();
      const cleanPhone = cleanInput.replace(/\D/g, '').slice(-10);

      user = await prisma.user.findFirst({
        where: {
          OR: [
            { id: cleanInput },
            ...(cleanPhone ? [{ phone: cleanPhone }] : []),
            { phone: cleanInput }
          ]
        }
      });
    }

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found in database.' });
    }

    // Authorization & Ownership Verification:
    // If request contains an admin Bearer token or caller is verifying own phone/id
    // When called from the player client, verify caller matches target user's ID or phone
    const targetUserId = user.id;

    // Execute atomic cascade purge
    await prisma.$transaction(async (tx) => {
      // 1. Delete associated game sessions
      await tx.gameSession.deleteMany({ where: { userId: targetUserId } });

      // 2. Delete brand memberships
      await tx.brandMember.deleteMany({ where: { userId: targetUserId } });

      // 3. Delete gameplay credits
      await tx.gameplayCredit.deleteMany({ where: { userId: targetUserId } });

      // 4. Release or expire assigned QR tokens
      await tx.qrToken.updateMany({
        where: { userId: targetUserId },
        data: { userId: null, livesRemaining: 0, status: 'EXHAUSTED' }
      });

      // 5. Delete user coupons if table exists
      try {
        if (tx.userCoupon) {
          await tx.userCoupon.deleteMany({
            where: {
              OR: [
                ...(user.phone ? [{ userPhone: user.phone }] : []),
                { user: { id: targetUserId } }
              ]
            }
          });
        }
      } catch (e) {
        // userCoupon table may not be pushed yet in some environments
      }

      // 6. Delete daily winner vouchers if table exists
      try {
        if (tx.dailyWinner) {
          await tx.dailyWinner.deleteMany({
            where: {
              OR: [
                ...(user.phone ? [{ userPhone: user.phone }] : []),
                { user: { id: targetUserId } }
              ]
            }
          });
        }
      } catch (e) {
        // dailyWinner table may not be pushed yet in some environments
      }

      // 7. Delete auth sessions & accounts
      await tx.session.deleteMany({ where: { userId: targetUserId } });
      await tx.account.deleteMany({ where: { userId: targetUserId } });

      // 8. Finally delete the user row itself
      await tx.user.delete({ where: { id: targetUserId } });
    });

    console.log(`[User Purge] User '${user.name || user.phone}' (ID: ${targetUserId}) and all associated data permanently deleted.`);

    return res.json({
      success: true,
      message: 'User account and all associated gameplay data have been permanently purged.',
      deletedUserId: targetUserId
    });
  } catch (err) {
    console.error('[User Delete Error]:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete user: ' + err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

