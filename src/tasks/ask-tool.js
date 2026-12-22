/**
 * Outil `demander_info` donné à l'agent pour une tâche de l'API générique : pendant la tâche,
 * l'agent demande à l'appelant une donnée qu'il n'a pas (code reçu par mail ou SMS, choix...).
 * L'appelant est prévenu (callback `task.input_required`) et répond par POST /api/tasks/{id}/input.
 *
 * Donnée secrète (demandée comme telle par l'agent, ou marquée par l'appelant) : elle rejoint
 * les secrets de la session et l'agent ne reçoit que son repère {{champ}}, jamais la valeur.
 */
import { randomUUID } from 'node:crypto';

const FIELD_RE = /^[\w.]{1,40}$/;

export const ASK_SCHEMA = {
  type: 'function',
  function: {
    name: 'demander_info',
    description:
      "Demande à l'appelant de la tâche une donnée que tu n'as pas et ne peux pas trouver sur la page " +
      "(code reçu par e-mail ou SMS, information manquante, choix à faire). Attend sa réponse. " +
      "Ne l'utilise pas pour ce que la page ou la consigne donne déjà.",
    parameters: {
      type: 'object',
      properties: {
        raison: { type: 'string', description: 'En une phrase : pourquoi cette action maintenant.' },
        etape: { type: 'string', description: "Titre court (2 à 6 mots) de l'étape du parcours où tu te trouves." },
        question: { type: 'string', description: "Question claire pour l'appelant." },
        champ: { type: 'string', description: 'Nom court de la donnée (lettres, chiffres, _), ex. code_verification.' },
        secret: { type: 'boolean', description: "true si la donnée est sensible : tu recevras seulement le repère {{champ}} à saisir tel quel." }
      },
      required: ['raison', 'etape', 'question', 'champ']
    }
  }
};

/**
 * Crée l'outil pour une tâche.
 * @param {object} t  { rec, secrets, waitMs, onAsk(pending), onAnswered() }
 */
export function askTool({ rec, secrets, waitMs, onAsk, onAnswered }) {
  return {
    schema: ASK_SCHEMA,
    run: async (params, { signal }) => {
      const question = String(params.question ?? '').trim().slice(0, 1000);
      if (!question) return 'ERREUR: question vide.';
      const field = FIELD_RE.test(String(params.champ ?? '')) ? String(params.champ) : `info_${Object.keys(secrets).length + 1}`;
      const answer = await new Promise((resolve) => {
        const done = (v) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); rec.pending = null; resolve(v); };
        const onAbort = () => done(null);
        const timer = setTimeout(() => done(null), waitMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        rec.pending = {
          requestId: randomUUID(), question, field, secret: !!params.secret,
          askedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + waitMs).toISOString(),
          resolve: done
        };
        onAsk(rec.pending);
      });
      onAnswered();
      if (!answer) return "Aucune réponse de l'appelant pendant l'attente.";
      const value = String(answer.value);
      if (params.secret || answer.secret) {
        secrets[field] = value;
        return `Réponse reçue pour « ${field} ». Saisis-la avec le repère {{${field}}} tel quel : la vraie valeur est mise au moment de la saisie.`;
      }
      return `Réponse de l'appelant pour « ${field} » : ${value}`;
    }
  };
}
