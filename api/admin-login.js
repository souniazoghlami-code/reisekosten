import { createHmac } from 'node:crypto';

const adminEmail = 'reisekosten-admin@lade-zeit.de';
const reply = (response, status, body) => response.status(status).json(body);

export default async function adminLogin(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return reply(response, 405, { error: 'method' });
  }

  const pin = request.body?.pin;
  if (typeof pin !== 'string' || !/^\d{8,12}$/.test(pin)) {
    return reply(response, 401, { error: 'pin' });
  }

  const url = process.env.VITE_SUPABASE_URL;
  const publicKey = process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.REISEKOSTEN_SUPABASE_SERVICE_ROLE_KEY;
  const secret = process.env.REISEKOSTEN_ADMIN_PIN_SECRET;
  if (!url || !publicKey || !serviceKey || !secret || secret.length < 32) {
    return reply(response, 503, { error: 'configuration' });
  }

  try {
    const gate = await fetch(new URL('/rest/v1/rpc/reisekosten_allow_admin_attempt', url), {
      method: 'POST',
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(6000),
    });
    if (!gate.ok) return reply(response, 503, { error: 'unavailable' });
    if (await gate.json() !== true) return reply(response, 429, { error: 'limit' });

    const password = createHmac('sha256', secret).update(pin).digest('hex');
    const auth = await fetch(new URL('/auth/v1/token?grant_type=password', url), {
      method: 'POST',
      headers: { apikey: publicKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password }),
      signal: AbortSignal.timeout(6000),
    });
    if (auth.status === 429) return reply(response, 429, { error: 'limit' });
    if (auth.status === 400 || auth.status === 401) return reply(response, 401, { error: 'pin' });
    if (!auth.ok) return reply(response, 503, { error: 'unavailable' });
    const { access_token, refresh_token, user } = await auth.json();
    if (!access_token || !refresh_token || user?.app_metadata?.reisekosten_shared_admin !== true) {
      return reply(response, 503, { error: 'configuration' });
    }
    return reply(response, 200, { access_token, refresh_token });
  } catch {
    return reply(response, 503, { error: 'unavailable' });
  }
}
