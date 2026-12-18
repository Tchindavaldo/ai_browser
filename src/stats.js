/**
 * Statistiques lues dans la base de l'agent (vues agent_*_stats) :
 *   GET /api/stats              totaux, par jour et service, par modèle
 *   GET /api/requests           demandes (filtres : service, source, status, task_ref, limit)
 *   GET /api/requests/:id       une demande : étapes (coût, jetons, actions), journal, captures (liens 1 h)
 */
import { storeEnabled, rest, signedUrl } from './store.js';

const enc = encodeURIComponent;

export async function handleStats(req, res, url, { json }) {
  const p = url.pathname;
  if (p !== '/api/stats' && p !== '/api/requests' && !p.startsWith('/api/requests/')) return false;
  if (req.method !== 'GET') { json(res, 405, { error: 'méthode non permise' }); return true; }
  if (!storeEnabled()) { json(res, 503, { error: 'base de l’agent non configurée (AGENT_SUPABASE_URL, AGENT_SUPABASE_KEY)' }); return true; }

  if (p === '/api/stats') {
    const [daily, models] = await Promise.all([
      rest('agent_daily_stats?select=*&order=day.desc&limit=90'),
      rest('agent_model_stats?select=*&order=cost_usd.desc.nullslast')
    ]);
    const sum = (k) => daily.reduce((a, d) => a + Number(d[k] ?? 0), 0);
    const totals = { requests: sum('requests'), succeeded: sum('succeeded'), steps: sum('steps'),
      tokens_in: sum('tokens_in'), tokens_out: sum('tokens_out'), cost_usd: sum('cost_usd'), cost_cfa: sum('cost_cfa') };
    json(res, 200, { totals, daily, models });
    return true;
  }

  if (p === '/api/requests') {
    const q = ['select=*', 'order=started_at.desc', `limit=${Math.min(Number(url.searchParams.get('limit')) || 50, 500)}`];
    for (const k of ['service', 'source', 'status', 'task_ref']) {
      const v = url.searchParams.get(k);
      if (v) q.push(`${k}=eq.${enc(v)}`);
    }
    json(res, 200, await rest(`agent_request_stats?${q.join('&')}`));
    return true;
  }

  const id = decodeURIComponent(p.slice('/api/requests/'.length));
  if (!/^[0-9a-f-]{36}$/i.test(id)) { json(res, 400, { error: 'identifiant invalide' }); return true; }
  const [[request], steps, events, captures] = await Promise.all([
    rest(`agent_request_stats?id=eq.${id}&select=*`),
    rest(`agent_step_stats?request_id=eq.${id}&select=*&order=step`),
    rest(`agent_events?request_id=eq.${id}&select=step,type,data,created_at&order=id`),
    rest(`agent_captures?request_id=eq.${id}&select=step,kind,path,page_url,bytes,created_at&order=step,id`)
  ]);
  if (!request) { json(res, 404, { error: 'demande inconnue' }); return true; }
  for (const c of captures) c.url = await signedUrl(c.path).catch(() => null);
  json(res, 200, { request, steps, events, captures });
  return true;
}
