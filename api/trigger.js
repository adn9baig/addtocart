// api/trigger.js
// Vercel serverless function. The browser calls POST /api/trigger,
// this function adds the secret x-api-key and calls Zenter's
// POST /api/external-triggers/triggerFlow. The key never reaches the page.
//
// Environment variables (set in Vercel > Settings > Environment Variables):
//   ZENTER_API_KEY    org API key (sent as x-api-key)
//   ZENTER_FLOW_KEY   flow's external_flow_key (or campaign id)
//   ZENTER_BASE_URL   public backend URL, e.g. https://api.yourdomain.com (no trailing slash)

// ---- basic in-memory rate limit: 5 requests / minute / IP ----
// Best effort only: serverless instances do not share memory.
const WINDOW_MS = 60 * 1000;
const MAX_REQUESTS = 5;
const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 500) {
    for (const [key, times] of hits) {
      if (!times.some((t) => now - t < WINDOW_MS)) hits.delete(key);
    }
  }
  return recent.length > MAX_REQUESTS;
}

// Only these variables are forwarded to the flow.
const ALLOWED_VARIABLES = ['cart_items', 'cart_total', 'cart_link'];

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.ZENTER_API_KEY;
  const flowKey = process.env.ZENTER_FLOW_KEY;
  const baseUrl = (process.env.ZENTER_BASE_URL || '').replace(/\/+$/, '');

  if (!apiKey || !flowKey || !baseUrl) {
    console.error('Missing env vars: ZENTER_API_KEY / ZENTER_FLOW_KEY / ZENTER_BASE_URL');
    return res.status(500).json({ error: 'Server is not configured' });
  }

  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  if (rateLimited(ip)) {
    return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
  }

  // Vercel parses JSON bodies automatically, but handle a raw string just in case.
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON' });
    }
  }
  body = body || {};

  const name = String(body.name || '').trim().slice(0, 80);
  const phone = String(body.phone || '').replace(/\D/g, '');

  if (!name) {
    return res.status(400).json({ error: 'Name is required' });
  }
  if (phone.length < 10 || phone.length > 15) {
    return res.status(400).json({ error: 'Enter a valid phone number with country code' });
  }

  const variables = {};
  const incoming = body.variables && typeof body.variables === 'object' ? body.variables : {};
  for (const key of ALLOWED_VARIABLES) {
    if (incoming[key] !== undefined && incoming[key] !== null) {
      variables[key] = String(incoming[key]).slice(0, 500);
    }
  }

  try {
    const upstream = await fetch(`${baseUrl}/api/external-triggers/triggerFlow`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        flow_key: flowKey,
        phone,
        name,
        variables,
      }),
    });

    const text = await upstream.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }

    if (!upstream.ok) {
      // Log full detail server-side (Vercel > Logs), return a short message to the page.
      console.error('Zenter error', upstream.status, text);
      return res.status(upstream.status >= 500 ? 502 : upstream.status).json({
        error: (data && (data.error || data.message)) || 'Could not start the flow',
      });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Zenter request failed', err);
    return res.status(502).json({ error: 'Could not reach the server' });
  }
};
