/**
 * Tyler-Tower serverless API stub (Cloudflare Worker)
 * Routes: /health, /api/lead, /api/checkout, /api/license/validate
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'};
    if (request.method === 'OPTIONS') return new Response(null, {headers: cors});
    if (url.pathname === '/health') return json({ok: true, service: 'tyler-tower'}, cors);
    if (url.pathname === '/api/lead' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^@ ]+@[^@ ]+\.[^@ ]+$/.test(email)) return json({ok: false, error: 'valid email required'}, cors, 400);
      return json({ok: true, message: 'thanks - you are on the Pro update list'}, cors);
    }
    if (url.pathname === '/api/checkout') {
      const plan = url.searchParams.get('plan') || 'pro_monthly';
      const map = {pro_monthly: env.STRIPE_URL_PRO_MONTHLY, pro_yearly: env.STRIPE_URL_PRO_YEARLY, team: env.STRIPE_URL_TEAM};
      const dest = map[plan];
      return dest ? Response.redirect(dest, 302) : json({ok: false, error: 'checkout not configured'}, cors, 400);
    }
    if (url.pathname === '/api/license/validate' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const key = String(body.key || '').trim();
      const prefix = 'TYLE-';
      const ok = key.startsWith(prefix) && key.length >= prefix.length + 8;
      return json({ok, plan: ok ? 'pro' : null, message: ok ? 'valid (stub)' : 'invalid key'}, cors, ok ? 200 : 402);
    }
    return json({ok: false, error: 'not found'}, cors, 404);
  }
};
function json(data, headers={}, status = 200) {
  return new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json; charset=utf-8', ...headers}});
}
