/**
 * Partie OpenAPI de l'API générique de tâches, fusionnée dans src/openapi.js.
 */
const ok = (desc, schema) => ({ description: desc, content: { 'application/json': { schema } } });
const err = (desc) => ok(desc, { $ref: '#/components/schemas/Error' });
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const taskId = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'taskId renvoyé à la création' };

export const taskSchemas = {
  TaskRequest: {
    type: 'object', required: ['instruction'],
    properties: {
      instruction: { type: 'string', description: 'Consigne en langage naturel. Les secrets s’y écrivent par leur repère {{nom}}, jamais en clair (une valeur écrite en clair est remplacée par son repère avant l’envoi au modèle).' },
      secrets: { type: 'object', additionalProperties: { type: 'string' }, description: 'Données sensibles { nom: valeur } (mot de passe, carte...). Le modèle ne voit que {{nom}} ; la valeur est mise au moment de la saisie. Jamais enregistrées (journal, historique, statistiques, base) ni renvoyées.' },
      callback: {
        type: 'object', required: ['url'], description: 'Adresse prévenue à la fin de la tâche et quand l’agent demande une donnée.',
        properties: {
          url: { type: 'string', description: 'https obligatoire (http seulement vers localhost).' },
          token: { type: 'string', description: 'Envoyé en Authorization: Bearer <token>.' },
          secret: { type: 'string', minLength: 16, description: 'Signature HMAC-SHA256 de "<X-Agent-Timestamp>.<corps>" dans X-Agent-Signature: sha256=<hex>.' }
        }
      },
      steps: { type: 'boolean', default: false, description: 'true : la réponse contient le détail des étapes.' },
      model: { type: 'object', required: ['provider', 'model'], properties: { provider: { type: 'string' }, model: { type: 'string' } }, description: 'Modèle à mettre en tête ; la chaîne habituelle sert de secours. Absent : chaîne par défaut.' },
      proxy: { type: 'boolean', description: 'true : passer par la liste de proxys (vue Connexion) même si elle est coupée ; false : connexion directe ; absent : réglage général.' },
      maxSteps: { type: 'integer', minimum: 1, maximum: 150, default: 40 },
      inputWait: { type: 'integer', minimum: 10, maximum: 1800, default: 300, description: 'Secondes d’attente d’une réponse de l’appelant quand l’agent demande une donnée.' },
      reference: { type: 'string', description: 'Identifiant libre de l’appelant, renvoyé tel quel.' }
    }
  },
  TaskInputRequest: {
    type: 'object', nullable: true, description: 'Donnée demandée par l’agent, en attente de réponse.',
    properties: {
      requestId: { type: 'string' }, question: { type: 'string' }, field: { type: 'string' },
      secret: { type: 'boolean', description: 'true : la réponse sera traitée comme un secret.' },
      askedAt: { type: 'string' }, expiresAt: { type: 'string' }
    }
  },
  TaskStep: {
    type: 'object',
    properties: {
      step: { type: 'integer' }, title: { type: 'string', nullable: true }, action: { type: 'string' },
      args: { type: 'object', description: 'Secrets sous forme de repères {{nom}}.' }, output: { type: 'string', nullable: true }
    }
  },
  Task: {
    type: 'object',
    properties: {
      taskId: { type: 'string' }, reference: { type: 'string', nullable: true },
      status: { type: 'string', enum: ['queued', 'running', 'waiting_input', 'done', 'failed', 'cancelled'] },
      success: { type: 'boolean', nullable: true }, result: { type: 'string', nullable: true },
      position: { type: 'integer', nullable: true, description: 'Place dans la file (status=queued).' },
      input: ref('TaskInputRequest'),
      model: { type: 'object', nullable: true }, modelUsed: { type: 'string', nullable: true }, proxy: { type: 'boolean', nullable: true },
      stepCount: { type: 'integer' },
      steps: { type: 'array', items: ref('TaskStep'), description: 'Présent seulement si steps=true à la création.' },
      usage: { type: 'object', nullable: true, description: 'Jetons, coût (usd, cfa), octets.' },
      captures: { type: 'array', items: { type: 'string' } }, sessionId: { type: 'string', nullable: true },
      queuedAt: { type: 'string' }, startedAt: { type: 'string', nullable: true }, finishedAt: { type: 'string', nullable: true }
    }
  },
  TaskCallback: {
    type: 'object', description: 'Corps envoyé en POST à callback.url. En-têtes : X-Agent-Event, X-Agent-Timestamp, X-Agent-Signature (si secret), Authorization (si token).',
    properties: { event: { type: 'string', enum: ['task.input_required', 'task.finished'] }, at: { type: 'string' }, task: ref('Task') }
  }
};

export const taskPaths = {
  '/api/tasks': {
    post: {
      tags: ['Tâches'], summary: 'Nouvelle tâche',
      description: 'File d’attente ; un navigateur neuf par tâche. Jeton en en-tête Authorization: Bearer (jeton maître ou jeton de /api/tokens). Pendant la tâche, l’agent peut demander une donnée à l’appelant (événement task.input_required, réponse par /api/tasks/{id}/input).',
      requestBody: { required: true, content: { 'application/json': { schema: ref('TaskRequest') } } },
      responses: {
        202: ok('Acceptée', { type: 'object', properties: { taskId: { type: 'string' }, status: { type: 'string' }, position: { type: 'integer' }, reference: { type: 'string', nullable: true } } }),
        400: err('Demande invalide'), 401: err('Jeton requis'), 503: err('File pleine')
      },
      callbacks: {
        taskEvent: { '{$request.body#/callback/url}': { post: {
          requestBody: { content: { 'application/json': { schema: ref('TaskCallback') } } },
          responses: { 200: { description: 'Reçu' } }
        } } }
      }
    },
    get: {
      tags: ['Tâches'], summary: 'Tâches de l’appelant (toutes pour un admin)',
      responses: { 200: ok('Liste', { type: 'object', properties: { limit: { type: 'integer' }, running: { type: 'integer' }, queued: { type: 'integer' }, tasks: { type: 'array', items: ref('Task') } } }) }
    }
  },
  '/api/tasks/{id}': {
    get: { tags: ['Tâches'], summary: 'État d’une tâche', parameters: [taskId], responses: { 200: ok('Tâche', ref('Task')), 404: err('Inconnue') } }
  },
  '/api/tasks/{id}/input': {
    post: {
      tags: ['Tâches'], summary: 'Répondre à une donnée demandée par l’agent', parameters: [taskId],
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['value'], properties: {
        value: { type: 'string' },
        requestId: { type: 'string', description: 'Facultatif : refusé s’il ne correspond pas à la demande en cours.' },
        secret: { type: 'boolean', description: 'true : traitée comme un secret (le modèle ne voit que le repère).' }
      } } } } },
      responses: { 200: ok('Transmise', { type: 'object', properties: { accepted: { type: 'boolean' } } }), 400: err('value requise'), 404: err('Inconnue'), 409: err('Aucune demande en cours') }
    }
  },
  '/api/tasks/{id}/cancel': {
    post: { tags: ['Tâches'], summary: 'Couper une tâche', parameters: [taskId], responses: { 200: ok('stopped : false s’il n’y avait rien à couper', { type: 'object', properties: { stopped: { type: 'boolean' } } }), 404: err('Inconnue') } }
  }
};
