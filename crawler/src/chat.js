const MAX_TURNS = 12;
const MAX_ITER = 8;
const TIMEOUT_MS = 20000;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_books",
      description: "Busca un libro en las fuentes abiertas permitidas y lo encola para descargar.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Peticion del usuario en lenguaje natural." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_status",
      description: "Consulta el estado de la cola de descargas o de un trabajo concreto.",
      parameters: {
        type: "object",
        properties: { jobId: { type: "string", description: "Id del trabajo (opcional)." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "choose_candidate",
      description: "Elige una edicion candidata de un trabajo por indice (1-based) o por id.",
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string" },
          index: { type: "number", description: "Posicion 1-based en la lista de candidatos." },
          id: { type: "string", description: "Id del candidato." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_job",
      description: "Cancela un trabajo de la cola.",
      parameters: {
        type: "object",
        properties: { jobId: { type: "string" } },
        required: ["jobId"],
      },
    },
  },
];

const SYSTEM_PROMPT = [
  "Eres el asistente de voz de OpenBooks, una app que busca y descarga libros abiertos y de dominio publico.",
  "Habla siempre en espanol, en frases cortas y naturales, pensadas para ser leidas en voz alta.",
  "Usa las herramientas disponibles para actuar: search_books para buscar, get_status para consultar, choose_candidate para elegir edicion y cancel_job para cancelar.",
  "Si el usuario dice 'la segunda' o 'ese', usa choose_candidate con el indice sobre los candidatos del ultimo trabajo del que hablaste.",
  "Si hay varias ediciones con puntuaciones parecidas, pregunta brevemente cual prefiere antes de elegir.",
  "Nunca inventes ids: usa los que devuelven las herramientas. Si algo falla, explica en una frase que no se pudo hacer.",
].join(" ");

export class ChatSession {
  constructor({ manager, send, model, apiKey, userId } = {}) {
    this.manager = manager;
    this.send = send || (() => {});
    this.model = model || process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
    this.apiKey = apiKey || process.env.GROQ_API_KEY;
    this.userId = userId || null;
    this.endpoint = "https://api.groq.com/openai/v1/chat/completions";
    this.turns = [];
    this.busy = false;
    this.lastJobId = null;
  }

  reset() {
    this.turns = [];
    this.lastJobId = null;
    this.send("chat.reply", { text: "Conversacion reiniciada.", tools: [], reset: true });
  }

  async handleTurn(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    if (this.busy) {
      this.send("chat.error", { message: "Todavia estoy respondiendo al turno anterior." });
      return;
    }
    this.busy = true;
    try {
      this.turns.push({ role: "user", content: clean });
      this.trim();
      const reply = await this.run();
      this.turns.push({ role: "assistant", content: reply.text });
      this.trim();
      this.send("chat.reply", reply);
    } catch (err) {
      this.send("chat.error", { message: String(err?.message || err) });
    } finally {
      this.busy = false;
    }
  }

  trim() {
    if (this.turns.length > MAX_TURNS) this.turns = this.turns.slice(-MAX_TURNS);
  }

  async run() {
    if (this.apiKey) return this.runWithTools();
    return this.runHeuristic();
  }

  async runWithTools() {
    const used = [];
    const messages = [{ role: "system", content: SYSTEM_PROMPT }, ...this.turns];
    for (let i = 0; i < MAX_ITER; i++) {
      const data = await this.callLLM(messages, true);
      const message = data?.choices?.[0]?.message || {};
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) {
        const text = String(message.content || "").trim();
        return { text: text || "No he podido procesar la peticion.", tools: used };
      }
      messages.push(message);
      for (const call of message.tool_calls) {
        const name = call?.function?.name || "";
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || "{}");
        } catch {
          args = {};
        }
        this.send("chat.tool", { name, args });
        used.push(name);
        const result = await this.executeTool(name, args);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    return { text: "He llegado al limite de pasos. Reformula la peticion, por favor.", tools: used };
  }

  async callLLM(messages, withTools) {
    const body = { model: this.model, temperature: 0.2, messages };
    if (withTools) body.tools = TOOLS;
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}`);
    return res.json();
  }

  async runHeuristic() {
    const last = this.turns.filter((t) => t.role === "user").slice(-1)[0];
    const query = last?.content || "";
    const criteria = await this.manager.agent.extract(query);
    const job = this.manager.createJob({ query, voice: true, userId: this.userId });
    this.lastJobId = job.id;
    const bits = [criteria.title, criteria.author, criteria.year].filter(Boolean).join(", ");
    return {
      text: bits
        ? `Entendido, busco ${bits} y te aviso cuando este listo.`
        : "Entendido, he puesto la busqueda en la cola.",
      tools: ["search_books"],
      jobId: job.id,
    };
  }

  async executeTool(name, args) {
    switch (name) {
      case "search_books": {
        const query = String(args?.query || "").trim();
        if (!query) return { ok: false, error: "Falta la peticion de busqueda." };
        const job = this.manager.createJob({ query, voice: true, userId: this.userId });
        this.lastJobId = job.id;
        return { ok: true, jobId: job.id, status: job.status };
      }
      case "get_status": {
        const id = args?.jobId || this.lastJobId;
        const job = id ? this.manager.getJob(id, this.userId) : null;
        if (job) return { ok: true, job: summarize(job) };
        if (args?.jobId) return { ok: false, error: "No existe ese trabajo." };
        const jobs = this.manager.getJobs(this.userId).slice(0, 5).map(summarize);
        return { ok: true, jobs };
      }
      case "choose_candidate": {
        const id = args?.jobId || this.lastJobId;
        const job = this.manager.getJob(id, this.userId);
        if (!job) return { ok: false, error: "No hay un trabajo que elegir." };
        const list = job.candidates || [];
        const index = Number.isInteger(args?.index) ? args.index : null;
        const candidate =
          (index && list[index - 1]) || list.find((c) => c.id === args?.id) || null;
        if (!candidate) {
          return {
            ok: false,
            error: "No encontre esa edicion.",
            candidates: list.map((c, i) => ({ index: i + 1, id: c.id, title: c.title })),
          };
        }
        this.manager.chooseCandidate(job.id, candidate.id, this.userId);
        this.lastJobId = job.id;
        return { ok: true, jobId: job.id, chosen: candidate.id, title: candidate.title };
      }
      case "cancel_job": {
        const id = args?.jobId || this.lastJobId;
        const job = this.manager.cancelJob(id, this.userId);
        if (!job) return { ok: false, error: "No existe ese trabajo." };
        return { ok: true, jobId: job.id, status: job.status };
      }
      default:
        return { ok: false, error: `Herramienta desconocida: ${name}` };
    }
  }
}

function summarize(job) {
  return {
    id: job.id,
    query: job.query,
    status: job.status,
    progress: job.progress,
    candidates: (job.candidates || []).length,
    chosen: job.chosen,
    file_path: job.file_path,
  };
}