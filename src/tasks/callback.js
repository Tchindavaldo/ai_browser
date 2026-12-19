/**
 * Prévient l'appelant d'une tâche (API générique) : POST JSON sur son adresse de callback.
 *
 * - callback.token  : envoyé en `Authorization: Bearer <token>`.
 * - callback.secret : signature HMAC-SHA256 de `<horodatage>.<corps>` dans
 *   `X-Agent-Signature: sha256=<hex>`, horodatage (secondes) dans `X-Agent-Timestamp`.
 * Trois nouveaux essais (2 s, 8 s, 30 s). Ne lève jamais d'erreur : une panne de l'appelant
 * ne bloque pas la tâche ; il peut toujours lire l'état par GET /api/tasks/{id}.
 */
import crypto from 'node:crypto';

const RETRIES = [2000, 8000, 30000];

export function sign(secret, timestamp, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Envoie l'événement. Renvoie true si l'appelant a répondu 2xx. */
export async function notify(callback, payload) {
  if (!callback?.url) return false;
  const body = JSON.stringify(payload);
  for (let i = 0; i <= RETRIES.length; i++) {
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = { 'content-type': 'application/json', 'x-agent-timestamp': ts, 'x-agent-event': payload.event };
    if (callback.token) headers.authorization = `Bearer ${callback.token}`;
    if (callback.secret) headers['x-agent-signature'] = sign(callback.secret, ts, body);
    try {
      const res = await fetch(callback.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (res.ok) return true;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        console.log(`  Tâches : callback refusé (HTTP ${res.status}) pour ${payload.task?.taskId}`);
        return false;
      }
    } catch { /* réseau : nouvel essai */ }
    if (i < RETRIES.length) await new Promise((r) => setTimeout(r, RETRIES[i]));
  }
  console.log(`  Tâches : callback non remis après ${RETRIES.length + 1} essais pour ${payload.task?.taskId}`);
  return false;
}
