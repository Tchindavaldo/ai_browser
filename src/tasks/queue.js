/**
 * File de l'API générique de tâches : l'agent reçoit une consigne, l'exécute dans un
 * navigateur neuf, et renvoie le résultat (étapes si demandées, proxy si activé, modèle si choisi).
 *
 * - Au plus RAUVALIA_TASKS_MAX_PARALLEL tâches en même temps (5 par défaut), les autres attendent.
 * - Une session navigateur neuve (profil invite) par tâche, visible dans le tableau de bord.
 * - Secrets : gardés en mémoire dans la session seulement ; l'agent n'écrit que {{nom}}.
 *   Jamais dans la consigne envoyée au modèle, la vue, le callback, l'historique ou la base.
 * - Callback : `task.input_required` quand l'agent demande une donnée, `task.finished` à la fin.
 * - Tout est en mémoire : un redémarrage du serveur efface la file.
 */
import { randomUUID } from 'node:crypto';
import { notify } from './callback.js';
import { askTool } from './ask-tool.js';
import { maskSecrets } from './validate.js';

const LIMIT = Number(process.env.RAUVALIA_TASKS_MAX_PARALLEL || 5);
const MAX_QUEUED = 500;
const FINISHED_KEPT = 500;
const KEEP_DONE_MS = 60 * 1000;
// Session gardée ouverte après un échec, pour qu'un admin puisse regarder ou reprendre la main.
const KEEP_FAILED_MS = Number(process.env.RAUVALIA_TASKS_KEEP_FAILED_MIN || 30) * 60 * 1000;
const ACTIVE = ['running', 'waiting_input'];

/** Consigne envoyée au modèle : repères des secrets listés, jamais leur valeur. */
function objectiveOf(spec, secrets) {
  const names = Object.keys(secrets);
  const text = maskSecrets(spec.instruction, secrets);
  if (!names.length) return text;
  return `${text}

DONNÉES SECRÈTES :
- Disponibles : ${names.map((n) => `{{${n}}}`).join(', ')}.
- Saisis-les telles quelles avec l'outil type : la vraie valeur est mise au moment de la saisie.
  Ne les modifie pas et ne les découpe pas.`;
}

/** Étapes lisibles tirées des événements de la session. */
function stepsOf(events) {
  const out = [];
  let title = null;
  for (const e of events) {
    if (e.type === 'title') title = e.text;
    if (e.type === 'action') out.push({ step: e.step, title, action: e.name, args: e.args ?? {}, output: null });
    if (e.type === 'result') {
      const last = out.findLast((s) => s.step === e.step && s.action === e.name && s.output === null);
      if (last) last.output = e.output;
    }
  }
  return out.slice(-200);
}

export class GenericTaskQueue {
  constructor(manager) {
    this.manager = manager;
    this.tasks = new Map(); // taskId -> rec
    this.order = [];        // taskIds en attente
    this.limit = LIMIT;
    setInterval(() => this.#keepAlive(), 60 * 1000).unref();
  }

  get running() { return [...this.tasks.values()].filter((r) => ACTIVE.includes(r.status)).length; }

  /** Ajoute une tâche. owner : identité du jeton appelant. */
  enqueue({ spec, secrets }, owner) {
    if (this.order.length >= MAX_QUEUED) throw new Error('file pleine, réessayer plus tard');
    const rec = {
      id: randomUUID(), owner, spec, secrets, status: 'queued', success: null, result: null,
      sessionId: null, stepCount: 0, steps: null, usage: null, modelUsed: null, captures: [],
      pending: null, queuedAt: new Date().toISOString(), startedAt: null, finishedAt: null
    };
    this.tasks.set(rec.id, rec);
    this.order.push(rec.id);
    this.#pump();
    return this.view(rec);
  }

  get(id) { return this.tasks.get(id); }

  /** Tâches visibles par cet appelant (toutes pour un admin). */
  list(owner, admin) {
    return [...this.tasks.values()].filter((r) => admin || r.owner === owner).map((r) => this.view(r)).reverse().slice(0, 100);
  }

  /** Réponse de l'appelant à une demande de l'agent. */
  provideInput(rec, { value, requestId, secret }) {
    const p = rec.pending;
    if (!p) return { ok: false, code: 409, error: 'aucune donnée demandée pour cette tâche' };
    if (requestId && requestId !== p.requestId) return { ok: false, code: 409, error: 'requestId ne correspond pas à la demande en cours' };
    if (value === undefined || value === null || String(value) === '') return { ok: false, code: 400, error: 'value requise' };
    p.resolve({ value: String(value), secret: !!secret });
    return { ok: true };
  }

  cancel(rec) {
    if (rec.status === 'queued') {
      this.order = this.order.filter((id) => id !== rec.id);
      this.#finish(rec, { status: 'cancelled', success: false, result: 'Tâche annulée avant son lancement.' });
      return true;
    }
    if (rec.sessionId && this.manager.sessions.has(rec.sessionId)) return this.manager.cancel(rec.sessionId);
    return false;
  }

  /** Vue publique : jamais les secrets, ni la consigne (elle peut contenir des données de l'appelant). */
  view(rec) {
    const { spec } = rec;
    return {
      taskId: rec.id, reference: spec.reference, status: rec.status, success: rec.success, result: rec.result,
      position: rec.status === 'queued' ? this.order.indexOf(rec.id) + 1 : null,
      input: rec.pending ? { requestId: rec.pending.requestId, question: rec.pending.question, field: rec.pending.field,
        secret: rec.pending.secret, askedAt: rec.pending.askedAt, expiresAt: rec.pending.expiresAt } : null,
      model: spec.model, modelUsed: rec.modelUsed, proxy: spec.proxy,
      stepCount: rec.stepCount, steps: spec.returnSteps ? rec.steps : undefined,
      usage: rec.usage, captures: rec.captures, sessionId: rec.sessionId,
      queuedAt: rec.queuedAt, startedAt: rec.startedAt, finishedAt: rec.finishedAt
    };
  }

  #pump() {
    while (this.order.length && this.running < this.limit) {
      const rec = this.tasks.get(this.order.shift());
      if (rec?.status === 'queued') this.#run(rec).catch((e) => this.#finish(rec, { status: 'failed', success: false, result: `ERREUR: ${e.message}` }));
    }
  }

  async #run(rec) {
    const { spec } = rec;
    rec.status = 'running';
    rec.startedAt = new Date().toISOString();
    // Objet partagé avec la session : les données secrètes reçues en cours de route s'y ajoutent.
    const secrets = { ...rec.secrets };
    let session;
    try {
      session = await this.manager.createSession({
        mode: 'browser', headless: true, proxy: spec.proxy,
        title: `Tâche ${rec.id.slice(0, 8)}`,
        sessionOptions: {
          maxSteps: spec.maxSteps, secrets,
          extraTools: [askTool({
            rec, secrets, waitMs: spec.inputWait * 1000,
            onAsk: () => {
              rec.status = 'waiting_input';
              notify(spec.callback, { event: 'task.input_required', at: new Date().toISOString(), task: this.view(rec) });
            },
            onAnswered: () => { if (rec.status === 'waiting_input') rec.status = 'running'; }
          })]
        }
      });
    } catch (e) {
      return this.#finish(rec, { status: 'failed', success: false, result: `Navigateur impossible à lancer : ${e.message}` });
    }
    rec.sessionId = session.id;
    if (spec.model) session.session.model = spec.model;

    const res = await this.manager.runTask(session.id, objectiveOf(spec, secrets), { source: 'api', taskRef: rec.id });
    rec.modelUsed = session.session.usingModel ?? null;
    rec.captures = session.events.filter((e) => e.type === 'artifact' && e.url).map((e) => e.url);
    if (spec.returnSteps) rec.steps = stepsOf(session.events);
    const status = res.cancelled ? 'cancelled' : res.success ? 'done' : 'failed';
    this.#finish(rec, { status, success: !!res.success, result: maskSecrets(res.result, secrets), stepCount: res.steps ?? 0, usage: res.usage ?? null });

    setTimeout(() => {
      const s = this.manager.sessions.get(session.id);
      if (s && !s.session.busy) this.manager.closeSession(session.id).catch(() => {});
    }, status === 'done' ? KEEP_DONE_MS : KEEP_FAILED_MS).unref();
  }

  #finish(rec, { status, success, result, stepCount, usage }) {
    Object.assign(rec, { status, success, result: String(result ?? ''), finishedAt: new Date().toISOString(), pending: null });
    if (stepCount !== undefined) rec.stepCount = stepCount;
    if (usage !== undefined) rec.usage = usage;
    rec.secrets = null; // plus utiles côté file ; la session garde les siens jusqu'à sa fermeture
    notify(rec.spec.callback, { event: 'task.finished', at: rec.finishedAt, task: this.view(rec) });
    this.#forgetOld();
    this.#pump();
  }

  #forgetOld() {
    const done = [...this.tasks.values()].filter((r) => r.finishedAt);
    for (const r of done.slice(0, Math.max(0, done.length - FINISHED_KEPT))) this.tasks.delete(r.id);
  }

  /** Fly arrête la machine sans trafic entrant : une requête par minute vers soi tant qu'il reste du travail. */
  #keepAlive() {
    if (!this.running && !this.order.length) return;
    const self = process.env.RAUVALIA_SELF_URL || process.env.QEZALY_SELF_URL || (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : '');
    if (self) fetch(`${self.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(10000) }).catch(() => {});
  }
}
