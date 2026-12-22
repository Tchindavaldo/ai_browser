/**
 * Routes de l'API générique de tâches (/api/tasks). Jeton en en-tête `Authorization: Bearer`
 * (jeton maître RAUVALIA_TOKEN ou jeton créé par /api/tokens), jamais dans l'URL.
 * Un jeton ordinaire ne voit que ses tâches ; un jeton admin les voit toutes.
 *
 *   POST /api/tasks                 nouvelle tâche -> 202 { taskId, status, position }
 *   GET  /api/tasks                 tâches de l'appelant
 *   GET  /api/tasks/{id}            état, résultat, demande en attente, étapes si demandées
 *   POST /api/tasks/{id}/input      réponse à une demande de l'agent { value, requestId?, secret? }
 *   POST /api/tasks/{id}/cancel     coupe la tâche
 */
import { parseTask } from './validate.js';

export const isTasksPath = (p) => p === '/api/tasks' || p.startsWith('/api/tasks/');

/**
 * Traite la requête si elle vise /api/tasks. Renvoie true si elle a été traitée.
 * @param {{ queue, json, readBody, owner, admin }} deps  owner : identité du jeton ; admin : rôle admin
 */
export async function handleTasks(req, res, url, { queue, json, readBody, owner, admin }) {
  if (!isTasksPath(url.pathname)) return false;
  const [id, action] = url.pathname.slice('/api/tasks'.length).split('/').filter(Boolean).map(decodeURIComponent);

  if (!id && req.method === 'POST') {
    let parsed;
    try { parsed = parseTask(await readBody(req)); } catch (e) { json(res, 400, { error: e.message }); return true; }
    try {
      const v = queue.enqueue(parsed, owner);
      json(res, 202, { taskId: v.taskId, status: v.status, position: v.position, reference: v.reference });
    } catch (e) { json(res, 503, { error: e.message }); }
    return true;
  }
  if (!id && req.method === 'GET') {
    json(res, 200, { limit: queue.limit, running: queue.running, queued: queue.order.length, tasks: queue.list(owner, admin) });
    return true;
  }
  if (!id) { json(res, 405, { error: 'méthode non permise' }); return true; }

  const rec = queue.get(id);
  // Tâche d'un autre jeton : même réponse qu'une tâche inconnue.
  if (!rec || (!admin && rec.owner !== owner)) { json(res, 404, { error: 'tâche inconnue' }); return true; }

  if (!action && req.method === 'GET') { json(res, 200, queue.view(rec)); return true; }

  if (action === 'input' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch { json(res, 400, { error: 'corps JSON attendu' }); return true; }
    const r = queue.provideInput(rec, body ?? {});
    if (!r.ok) { json(res, r.code, { error: r.error }); return true; }
    json(res, 200, { accepted: true });
    return true;
  }

  if (action === 'cancel' && req.method === 'POST') { json(res, 200, { stopped: queue.cancel(rec) }); return true; }

  json(res, 404, { error: 'not found' });
  return true;
}
