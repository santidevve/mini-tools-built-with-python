import { getAI, getGenerativeModel, GoogleAIBackend } from "firebase/ai";
import app from "./firebase";

const MODEL = import.meta.env.VITE_FIREBASE_AI_MODEL || "gemini-2.5-flash";
const MAX_ITER = 8;

let lastJobId = null;

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: "search_books",
        description: "Busca un libro en fuentes abiertas y lo encola para descargar.",
        parameters: {
          type: "OBJECT",
          properties: { query: { type: "STRING", description: "Peticion del usuario." } },
          required: ["query"],
        },
      },
      {
        name: "get_status",
        description: "Consulta el estado de la cola o de un trabajo concreto.",
        parameters: {
          type: "OBJECT",
          properties: { jobId: { type: "STRING" } },
        },
      },
      {
        name: "choose_candidate",
        description: "Elige una edicion candidata por indice (1-based) o id.",
        parameters: {
          type: "OBJECT",
          properties: {
            jobId: { type: "STRING" },
            index: { type: "NUMBER" },
            id: { type: "STRING" },
          },
        },
      },
      {
        name: "cancel_job",
        description: "Cancela un trabajo de la cola.",
        parameters: {
          type: "OBJECT",
          properties: { jobId: { type: "STRING" } },
        },
      },
    ],
  },
];

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

async function runTool(name, args) {
  switch (name) {
    case "search_books": {
      const query = String(args?.query || "").trim();
      if (!query) return { ok: false, error: "Falta la peticion." };
      const job = await api("/jobs", {
        method: "POST",
        body: JSON.stringify({ query, voice: true }),
      });
      lastJobId = job.id;
      return { ok: true, jobId: job.id, status: job.status };
    }
    case "get_status": {
      const jobs = await api("/jobs");
      const list = jobs.slice(0, 5).map((j) => ({
        id: j.id,
        query: j.query,
        status: j.status,
        progress: j.progress,
        candidates: (j.candidates || []).length,
        chosen: j.chosen,
      }));
      const job = args?.jobId ? list.find((j) => j.id === args.jobId) : null;
      return job ? { ok: true, job } : { ok: true, jobs: list };
    }
    case "choose_candidate": {
      const id = args?.jobId || lastJobId;
      if (!id) return { ok: false, error: "No hay trabajo que elegir." };
      const jobs = await api("/jobs");
      const job = jobs.find((j) => j.id === id);
      if (!job) return { ok: false, error: "No existe ese trabajo." };
      const list = job.candidates || [];
      const index = Number.isInteger(args?.index) ? args.index : null;
      const candidate = (index && list[index - 1]) || list.find((c) => c.id === args?.id);
      if (!candidate) {
        return {
          ok: false,
          error: "No encontre esa edicion.",
          candidates: list.map((c, i) => ({ index: i + 1, id: c.id, title: c.title })),
        };
      }
      await api(`/jobs/${id}/choose`, {
        method: "POST",
        body: JSON.stringify({ candidateId: candidate.id }),
      });
      lastJobId = id;
      return { ok: true, jobId: id, chosen: candidate.id, title: candidate.title };
    }
    case "cancel_job": {
      const id = args?.jobId || lastJobId;
      if (!id) return { ok: false, error: "No hay trabajo que cancelar." };
      const job = await api(`/jobs/${id}/cancel`, { method: "POST" });
      return { ok: true, jobId: id, status: job.status };
    }
    default:
      return { ok: false, error: `Herramienta desconocida: ${name}` };
  }
}

export async function runAssistantTurn({ messages }) {
  const ai = getAI(app);
  const model = getGenerativeModel(ai, {
    model: MODEL,
    backend: GoogleAIBackend(),
    tools: TOOLS,
    generationConfig: { temperature: 0.2 },
  });

  const history = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(0, -1)
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.text }],
    }));

  const chat = model.startChat({ history });
  const last = messages[messages.length - 1];
  let result = await chat.sendMessage(last.text);
  const used = [];

  for (let i = 0; i < MAX_ITER; i++) {
    const calls = result.response.functionCalls || [];
    if (!calls.length) break;
    const parts = [];
    for (const call of calls) {
      used.push(call.name);
      let out;
      try {
        out = await runTool(call.name, call.args || {});
      } catch (e) {
        out = { ok: false, error: String(e?.message || e) };
      }
      parts.push({ functionResponse: { name: call.name, response: out } });
    }
    result = await chat.sendMessage(parts);
  }

  let text = "";
  try {
    text = result.response.text();
  } catch {
    text = "";
  }
  return { text: text || "No he podido procesar la peticion.", tools: used };
}