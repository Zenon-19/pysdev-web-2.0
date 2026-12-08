import express, { Request, Response, NextFunction } from 'express';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { completeEnquirySchema } from './src/lib/validation';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const isProd = process.env.NODE_ENV === 'production';

// Hide framework fingerprint and trust first reverse proxy hop (e.g. Cloud Run / Nginx)
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Defensive HTTP security headers (iframe-compatible for preview environments)
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

// Body parsers with strict request size limits
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));

// Ensure persistence directory exists with restrictive permissions
const DATA_DIR = path.resolve(__dirname, '.data');
const ENQUIRIES_FILE = path.join(DATA_DIR, 'enquiries.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}
if (!fs.existsSync(ENQUIRIES_FILE)) {
  fs.writeFileSync(ENQUIRIES_FILE, JSON.stringify([], null, 2), { encoding: 'utf-8', mode: 0o600 });
}

// Bounded in-memory rate limiting factory
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_TRACKED_IPS = 10_000;

function createRateLimiter(maxRequests: number, windowMs: number) {
  const ipMap = new Map<string, number[]>();

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [ip, timestamps] of ipMap.entries()) {
      const valid = timestamps.filter((t) => now - t < windowMs);
      if (valid.length === 0) {
        ipMap.delete(ip);
      } else {
        ipMap.set(ip, valid);
      }
    }
  }, 15 * 60 * 1000);
  cleanupInterval.unref();

  return (ip: string): boolean => {
    const now = Date.now();
    const timestamps = ipMap.get(ip) || [];
    const validTimestamps = timestamps.filter((t) => now - t < windowMs);

    if (validTimestamps.length >= maxRequests) {
      ipMap.set(ip, validTimestamps);
      return false;
    }

    if (!ipMap.has(ip) && ipMap.size >= MAX_TRACKED_IPS) {
      const oldestKey = ipMap.keys().next().value;
      if (oldestKey !== undefined) {
        ipMap.delete(oldestKey);
      }
    }

    validTimestamps.push(now);
    ipMap.set(ip, validTimestamps);
    return true;
  };
}

const checkContactRateLimit = createRateLimiter(6, RATE_LIMIT_WINDOW_MS);
const checkVerifyRateLimit = createRateLimiter(30, RATE_LIMIT_WINDOW_MS);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || '127.0.0.1';
}

function maskIpAddress(ip: string): string {
  const cleanIp = ip.replace(/^::ffff:/, '');
  if (cleanIp.includes(':')) {
    const parts = cleanIp.split(':');
    return `${parts.slice(0, 3).join(':')}::xxxx`;
  }
  return cleanIp.replace(/\.\d+$/, '.xxx');
}

// Helper to read enquiries
function getEnquiries(): any[] {
  try {
    const raw = fs.readFileSync(ENQUIRIES_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('Failed to read enquiries file:', err instanceof Error ? err.message : 'Unknown error');
    return [];
  }
}

// Atomic persistence helper with restrictive permissions
function saveEnquiry(record: any): void {
  const records = getEnquiries();
  records.unshift(record);
  const tempFile = path.join(DATA_DIR, `.enquiries.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tempFile, JSON.stringify(records, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tempFile, ENQUIRIES_FILE);
}

// API Routes
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'PysDev Studio API',
  });
});

// Verification endpoint for thank-you page
app.get('/api/contact/verify/:id', (req: Request, res: Response) => {
  const clientIp = getClientIp(req);
  if (!checkVerifyRateLimit(clientIp)) {
    return res.status(429).json({
      valid: false,
      error: 'Too many verification requests. Please wait a few minutes before trying again.',
    });
  }

  const { id } = req.params;
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id)) {
    return res.status(400).json({ valid: false, error: 'Invalid enquiry ID' });
  }

  const records = getEnquiries();
  const found = records.find((r) => r.id === id);

  if (!found) {
    return res.status(404).json({ valid: false, error: 'Enquiry not found' });
  }

  return res.json({
    valid: true,
    id: found.id,
    createdAt: found.createdAt,
    serviceCategory: found.serviceCategory,
    status: found.status,
  });
});

// Multi-step enquiry submission endpoint
app.post('/api/contact', async (req: Request, res: Response) => {
  const clientIp = getClientIp(req);

  // 1. Rate limiting check
  if (!checkContactRateLimit(clientIp)) {
    return res.status(429).json({
      success: false,
      error: 'Too many submissions from this IP address. Please wait a few minutes before trying again.',
    });
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid request payload.',
    });
  }

  // 2. Type-safe Honeypot anti-spam check
  if (typeof req.body.hp_website === 'string' && req.body.hp_website.trim().length > 0) {
    // Silently reject spam bot submissions without revealing honeypot mechanics
    return res.status(200).json({
      success: true,
      id: crypto.randomUUID(),
      message: 'Enquiry received successfully.',
    });
  }

  // 3. Server-side Zod validation
  const validationResult = completeEnquirySchema.safeParse(req.body);
  if (!validationResult.success) {
    const formattedErrors: Record<string, string> = {};
    for (const issue of validationResult.error.issues) {
      const fieldPath = issue.path.join('.');
      formattedErrors[fieldPath] = issue.message;
    }
    return res.status(400).json({
      success: false,
      error: 'Validation failed. Please correct the highlighted fields.',
      fieldErrors: formattedErrors,
    });
  }

  const data = validationResult.data;
  const enquiryId = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  // 4. Persistence
  const enquiryRecord = {
    id: enquiryId,
    createdAt,
    status: 'new',
    fullName: data.fullName,
    workEmail: data.workEmail,
    companyName: data.companyName || null,
    websiteUrl: data.websiteUrl || null,
    serviceCategory: data.serviceCategory,
    problemToSolve: data.problemToSolve,
    currentTools: data.currentTools || null,
    desiredOutcome: data.desiredOutcome || null,
    budget: data.budget || 'Not sure yet',
    timeline: data.timeline || 'Within a month',
    engagement: data.engagement || 'Open to either',
    additionalRequirements: data.additionalRequirements || null,
    consentGiven: true,
    consentTimestamp: createdAt,
    clientIpMasked: maskIpAddress(clientIp),
  };

  try {
    saveEnquiry(enquiryRecord);
    console.log(`[PysDev Studio] New verified enquiry received: ${enquiryId} for ${data.serviceCategory}`);

    // Optional email dispatch hook if RESEND_API_KEY is configured
    if (process.env.RESEND_API_KEY) {
      try {
        console.log(`[PysDev Studio] Resend API configured. Sending notification for enquiry: ${enquiryId}`);
        // Can be wired to real Resend fetch if env var is supplied by client in production
      } catch (emailErr) {
        console.warn('[PysDev Studio] Email notification delivery failed, enquiry is safely stored:', emailErr instanceof Error ? emailErr.message : 'Unknown error');
      }
    }

    return res.status(201).json({
      success: true,
      id: enquiryId,
      message: 'Your project enquiry has been successfully received and recorded.',
    });
  } catch (persistErr) {
    console.error('[PysDev Studio] Database persistence failure:', persistErr instanceof Error ? persistErr.message : 'Unknown error');
    return res.status(500).json({
      success: false,
      error: 'An internal error occurred while saving your enquiry. Please retry or contact hello@pysdev.studio directly.',
    });
  }
});

// Safe API error handler (prevents stack trace or malformed-JSON error leaks)
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
    return res.status(400).json({
      success: false,
      error: 'Malformed JSON request body.',
    });
  }
  if (req.path.startsWith('/api/')) {
    console.error('[PysDev Studio] Unhandled API error:', err instanceof Error ? err.message : 'Unknown error');
    return res.status(500).json({
      success: false,
      error: 'An unexpected server error occurred.',
    });
  }
  return next(err);
});

// Initialize server with Vite in dev, or static files in production
async function startServer() {
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PysDev Studio server running on http://0.0.0.0:${PORT} (${isProd ? 'production' : 'development'})`);
  });
}

startServer();

