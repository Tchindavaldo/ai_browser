/**
 * Tâche read_mail : lecture d'un mail par l'IA, sans navigateur (rien à visiter).
 * Mêmes modèles que l'agent (chaîne de src/llm.js, bascule automatique) ; demande, consommation
 * et coût enregistrés dans la base de l'agent comme une demande normale.
 */
import { randomUUID } from 'node:crypto';
import { chat, modelName } from '../llm.js';
import { usageCost } from '../cost.js';
import { endRequest, recordEvent, startRequest } from '../store.js';
import { objectiveOf } from './prompts.js';

const TIMEOUT_MS = 90_000;

/** Extrait le premier objet JSON de la réponse du modèle (texte brut si illisible). */
function jsonOf(text) {
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** Lit le mail de la tâche. Renvoie { success, result, steps, usage } comme une session. */
export async function readMailTask(task) {
  const requestId = randomUUID();
  const sessionId = `mail-${task.taskId}`;
  const objective = objectiveOf(task);
  startRequest({ id: requestId, sessionId, objective, source: 'qezaly', taskRef: String(task.taskId), service: task.service });
  const usage = { input: 0, output: 0, usd: 0, cfa: 0 };
  let res;
  try {
    const msg = await chat({
      messages: [
        { role: 'system', content: 'Tu lis un mail et tu réponds uniquement par le JSON demandé, sans autre texte.' },
        { role: 'user', content: objective.replace(/Appelle directement done avec success=true et,\s*dans result, uniquement ce JSON/, 'Réponds uniquement par ce JSON') }
      ],
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const model = msg.usedModel ? modelName(msg.usedModel) : null;
    const c = msg.usedModel ? await usageCost(msg.usedModel, msg.usage).catch(() => null) : null;
    if (c) {
      Object.assign(usage, { input: c.input, output: c.output });
      if (c.usd === null) usage.unknown = true; else { usage.usd = c.usd; usage.cfa = c.cfa; }
      recordEvent({ type: 'usage', sessionId, step: 1, ...c }, { requestId, model });
    }
    const out = jsonOf(msg.content);
    res = out
      ? { success: true, result: JSON.stringify(out), steps: 1, usage }
      : { success: false, result: `Réponse illisible du modèle : ${String(msg.content ?? '').slice(0, 300)}`, steps: 1, usage };
  } catch (e) {
    res = { success: false, result: `Lecture du mail impossible : ${e.message}`, steps: 0, usage };
  }
  endRequest(requestId, res);
  return res;
}
