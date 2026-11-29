import { useCallback, useEffect, useRef, useState } from "react";
import { driver } from "driver.js";
import "driver.js/dist/driver.css";
import VoiceAssistant from "./VoiceAssistant";
import Icon from "./icons";
import { auth, googleProvider, onAuthStateChanged, signInWithPopup, signOut } from "./firebase";

const STATUS_LABEL = {
  queued: "En cola",
  searching: "Buscando",
  needs_input: "Elige una versión",
  downloading: "Descargando",
  paused: "Pausado",
  error: "Error",
  done: "Hecho",
  cancelled: "Cancelado",
};

function fmtBytes(b) {
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtEta(s) {
  if (s == null) return "—";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

let tokenCache = { token: null, exp: 0 };

async function idToken(force = false) {
  const current = auth.currentUser;
  if (!current) throw new Error("auth_required");
  if (!force && tokenCache.token && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const token = await current.getIdToken(force);
  tokenCache = { token, exp: Date.now() + 50 * 60 * 1000 };
  return token;
}

async function request(path, opts, token) {
  return fetch(path, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(opts?.headers || {}),
    },
  });
}

async function api(path, opts) {
  const token = await idToken();
  let res = await request(path, opts, token);
  if (res.status === 401) {
    const retryToken = await idToken(true);
    res = await request(path, opts, retryToken);
  }
  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      detail = body?.detail || body?.error || "";
    } catch {
      /* ignore */
    }
    throw new Error(`${res.status}${detail ? ` ${detail}` : ""}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

export default function App() {
  const [tab, setTab] = useState("books");
  const [jobs, setJobs] = useState([]);
  const [settings, setSettings] = useState({});
  const [sources, setSources] = useState([]);
  const [query, setQuery] = useState("");
  const [listening, setListening] = useState(false);
  const [selected, setSelected] = useState(null);
  const [health, setHealth] = useState(null);
  const [reading, setReading] = useState(null);
  const wsRef = useRef(null);
  const [ws, setWs] = useState(null);
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [sub, setSub] = useState(null);
  const [me, setMe] = useState(null);
  const [wsError, setWsError] = useState("");

  useEffect(() => {
    return onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [j, s, src, h, meData] = await Promise.all([
        api("/jobs"),
        api("/settings"),
        api("/sources"),
        api("/api/health").catch(() => null),
        api("/me").catch(() => null),
      ]);
      setJobs(j || []);
      setSettings(s || {});
      setSources(src || []);
      setHealth(h);
      if (meData) {
        setMe(meData.user || null);
        setSub(meData.subscription || null);
      }
    } catch {
      /* backend not ready */
    }
  }, []);

  useEffect(() => {
    refresh();
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    wsRef.current = ws;
    setWs(ws);
    ws.onopen = async () => {
      try {
        const token = await idToken();
        ws.send(JSON.stringify({ type: "auth", payload: { token } }));
      } catch {
        setWsError("No se pudo autenticar el canal en vivo.");
      }
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "snapshot") {
        setJobs(msg.payload.jobs || []);
        setSettings(msg.payload.settings || {});
      } else if (msg.type === "job.update" || msg.type === "job.done") {
        const p = msg.payload;
        setJobs((prev) => {
          const idx = prev.findIndex((j) => j.id === p.id);
          if (idx === -1) return [p, ...prev];
          const next = prev.slice();
          next[idx] = { ...next[idx], ...p };
          return next;
        });
      } else if (msg.type === "settings.update") {
        setSettings(msg.payload);
      } else if (msg.type === "auth.error") {
        setWsError(msg.payload?.message || "Autenticacion fallida.");
      } else if (msg.type === "chat.session" && msg.payload?.user) {
        setMe(msg.payload.user);
      }
    };
    return () => ws.close();
  }, [refresh]);

  useEffect(() => {
    if (localStorage.getItem("books-tour-done")) return;
    const t = setTimeout(() => {
      const d = driver({
        showProgress: true,
        steps: [
          { element: "#request-panel", popover: { title: "Pide un libro", description: "Escribe o dicta lo que quieres. El agente IA lo busca en fuentes abiertas y lo descarga." } },
          { element: "#queue-panel", popover: { title: "Cola de descargas", description: "Sigue el progreso, pausa, reanuda o cancela cada trabajo." } },
          { element: "#detail-panel", popover: { title: "Detalle y candidatos", description: "Revisa el trace del agente y elige el libro correcto si hay dudas." } },
        ],
      });
      d.drive();
      localStorage.setItem("books-tour-done", "1");
    }, 600);
    return () => clearTimeout(t);
  }, []);

  const submit = async () => {
    if (!query.trim()) return;
    await api("/jobs", { method: "POST", body: JSON.stringify({ query, voice: false }) });
    setQuery("");
    refresh();
  };

  const startVoice = () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      alert("Tu navegador no soporta dictado por voz. Usa Chrome o Edge.");
      return;
    }
    const rec = new SR();
    rec.lang = "es-ES";
    rec.interimResults = false;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onresult = (e) => setQuery((q) => (q ? q + " " : "") + e.results[0][0].transcript);
    rec.start();
  };

const activeJob = jobs.find((j) => j.id === selected) || jobs[0] || null;

  if (!authReady) return <div className="login"><p className="muted">Cargando…</p></div>;
  if (!user) return <Login />;

  return (
    <div className="app">
      <header className="topbar">
<h1>OpenBooks</h1>
        <div className="user-chip">
          {user.photoURL ? (
            <img src={user.photoURL} alt="" />
          ) : (
            <span className="avatar">{(user.displayName || user.email || "?").slice(0, 1)}</span>
          )}
          <span className="name">{user.displayName || user.email}</span>
          <button onClick={() => signOut(auth)} title="Cerrar sesion">
            Salir
          </button>
        </div>
        <div className="health">
          {health ? (
            <span className={health.ai ? "pill ok" : "pill warn"}>
              {health.ai ? "IA Groq activa" : "Modo heurístico"}
            </span>
          ) : (
            <span className="pill">Conectando…</span>
          )}
        </div>
        <nav className="tabs">
          {[
            ["books", "Libros", "book"],
            ["library", "Biblioteca", "library"],
            ["lists", "Listas", "list"],
            ["history", "Historial", "history"],
            ["sources", "Fuentes", "globe"],
            ["plan", "Plan", "check"],
            ...(me?.role === "owner" ? [["customers", "Clientes", "list"]] : []),
            ["settings", "Ajustes", "settings"],
          ].map(([id, label, icon]) => (
            <button key={id} className={tab === id ? "tab active" : "tab"} onClick={() => setTab(id)}>
              <Icon name={icon} size={16} />
              {label}
            </button>
          ))}
        </nav>
      </header>

      {sub && sub.status !== "active" && (
        <div className="banner warn">
          <Icon name="alert" size={16} />
          {sub.status === "revoked"
            ? "Tu acceso Premium fue revocado."
            : sub.status === "expired" || sub.status === "none"
              ? "Tu suscripcion no esta activa. Puedes seguir leyendo tu biblioteca."
              : "Suscripcion inactiva."}{" "}
          <button className="link" onClick={() => setTab("plan")}>
            Ver plan
          </button>
        </div>
      )}
      {wsError && <div className="banner err">{wsError}</div>}

      {tab === "books" && (
        <main className="grid">
          <section className="col">
            <div id="request-panel" className="card request">
              <div className="row">
                <input
                  className="text"
                  placeholder="Ej: Busca Moby Dick de Herman Melville"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submit()}
                />
<button className="mic" onClick={startVoice} title="Dictar por voz">
                  <Icon name={listening ? "stop" : "mic"} size={18} />
                </button>
<button className="primary" onClick={submit}>
                  Buscar y descargar
                </button>
              </div>
              <div className="filters">
                {[
                  ["Año", "2020"],
                  ["Español", "en español"],
                  ["EPUB", "epub"],
                  ["Dominio público", "dominio público"],
                ].map(([label, token]) => (
                  <span key={label} className="chip" onClick={() => setQuery((q) => (q ? q + " " : "") + token)}>
                    {label}
                  </span>
                ))}
              </div>
            </div>

            <div id="queue-panel" className="card">
              <h2>Cola</h2>
              {jobs.length === 0 && <p className="muted">Aún no hay trabajos. Pide un libro arriba.</p>}
              <ul className="job-list">
                {jobs.map((j) => (
                  <li key={j.id} className={"job " + j.status + (activeJob?.id === j.id ? " sel" : "")} onClick={() => setSelected(j.id)}>
                    <div className="job-head">
                      <span className="badge">{STATUS_LABEL[j.status] || j.status}</span>
                      <span className="q">{j.query}</span>
                    </div>
                    <div className="bar">
                      <div className="fill" style={{ width: `${j.progress || 0}%` }} />
                    </div>
                    <div className="job-meta">
                      <span>{j.progress || 0}%</span>
                      {j.status === "downloading" && (
                        <span>
                          {fmtBytes(j.speed)}/s · ETA {fmtEta(j.eta)}
                        </span>
                      )}
                      {j.error && <span className="err">{j.error}</span>}
                    </div>
                    <div className="actions" onClick={(e) => e.stopPropagation()}>
                      {j.status === "downloading" || j.status === "searching" ? (
                        <button onClick={() => act(j.id, "pause")}>Pausar</button>
                      ) : j.status === "paused" ? (
                        <button onClick={() => act(j.id, "resume")}>Reanudar</button>
                      ) : null}
                      {!["done", "cancelled"].includes(j.status) && (
                        <button className="danger" onClick={() => act(j.id, "cancel")}>
                          Cancelar
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section id="detail-panel" className="col">
            {activeJob ? <Detail job={activeJob} onChoose={(cid) => choose(activeJob.id, cid)} /> : <div className="card empty"><span className="icon"><Icon name="book" size={28} /></span>Selecciona un trabajo para ver el detalle.</div>}
          </section>
        </main>
      )}

      {tab === "history" && <History jobs={jobs} />}
      {tab === "library" && <Library onRead={(item) => setReading(item)} />}
      {tab === "lists" && <Lists premium={sub?.status === "active"} />}
      {tab === "sources" && <Sources sources={sources} onChanged={refresh} />}
      {tab === "settings" && <Settings settings={settings} onSave={async (patch) => { await api("/settings", { method: "PUT", body: JSON.stringify(patch) }); refresh(); }} />}
      {tab === "plan" && <Plan sub={sub} onChanged={refresh} />}
      {tab === "customers" && me?.role === "owner" && <Customers />}
      {reading && <Reader item={reading} onClose={() => setReading(null)} />}
      <VoiceAssistant ws={ws} settings={settings} premium={sub?.status === "active"} />
    </div>
  );

  async function act(id, action) {
    await api(`/jobs/${id}/${action}`, { method: "POST" });
    refresh();
  }
  async function choose(id, candidateId) {
    await api(`/jobs/${id}/choose`, { method: "POST", body: JSON.stringify({ candidateId }) });
    refresh();
  }
}

function Detail({ job, onChoose }) {
  const [events, setEvents] = useState([]);
  useEffect(() => {
    api(`/jobs/${job.id}/events`)
      .then(setEvents)
      .catch(() => setEvents([]));
  }, [job.id, job.status]);

  const groups = Object.values(
    (job.candidates || []).reduce((acc, c) => {
      const k = c.work_key || c.id;
      (acc[k] = acc[k] || []).push(c);
      return acc;
    }, {})
  );

  return (
    <div className="card detail">
      <h2>Detalle</h2>
      <p className="q">{job.query}</p>
      {job.criteria && (
        <div className="chips">
          {job.criteria.title && <span className="chip">Título: {job.criteria.title}</span>}
          {job.criteria.author && <span className="chip">Autor: {job.criteria.author}</span>}
          {job.criteria.year && <span className="chip">Año: {job.criteria.year}</span>}
          {job.criteria.language && <span className="chip">Idioma: {job.criteria.language}</span>}
          {job.criteria.format && <span className="chip">Formato: {job.criteria.format}</span>}
        </div>
      )}

      {job.cover && <img className="cover" src={job.cover} alt="Portada del libro" />}

      {job.status === "needs_input" && job.candidates.length > 0 && (
        <div className="candidates">
          <h3>¿Cuál es la correcta?</h3>
          {groups.map((list, gi) => {
            const best = list[0];
            return (
              <div key={gi} className="cand">
                <div>
                  <strong>{best.title}</strong> {best.year ? `(${best.year})` : ""}{" "}
                  {best.author ? `· ${best.author}` : ""}
                </div>
                <div className="muted">
                  {[best.language, best.format, best.license].filter(Boolean).join(" · ")}
                  {list.length > 1 ? ` · ${list.length} ediciones` : ""}
                </div>
                {list.map((c) => (
                  <button key={c.id} className="primary" onClick={() => onChoose(c.id)}>
                    Elegir {c.format || c.source || c.id} · score {c.score}
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {job.status === "done" && job.file_path && (
        <p className="ok-text">
          <Icon name="check" size={16} /> Descargado: {job.file_path}
        </p>
      )}

      <h3>Trace del agente</h3>
      <ul className="trace">
        {events.map((e, i) => (
          <li key={i}>
            <span className="ts">{new Date(e.ts).toLocaleTimeString()}</span>
            <span className="kind">{e.kind}</span>
            <code>{JSON.stringify(e.payload)}</code>
          </li>
        ))}
        {events.length === 0 && <li className="muted">Sin eventos todavía.</li>}
      </ul>
    </div>
  );
}

function History({ jobs }) {
  const done = jobs.filter((j) => ["done", "error", "cancelled"].includes(j.status));
  return (
    <div className="card">
      <h2>Historial</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Petición</th>
            <th>Estado</th>
            <th>Archivo</th>
            <th>Fecha</th>
          </tr>
        </thead>
        <tbody>
          {done.map((j) => (
            <tr key={j.id}>
              <td>{j.query}</td>
              <td>{STATUS_LABEL[j.status]}</td>
              <td className="muted">{j.file_path || "—"}</td>
              <td className="muted">{new Date(j.created_at).toLocaleString()}</td>
            </tr>
          ))}
          {done.length === 0 && (
            <tr>
              <td colSpan="4" className="muted">
                Sin historial.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function Sources({ sources, onChanged }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const add = async () => {
    if (!name || !url) return;
    await api("/sources", { method: "POST", body: JSON.stringify({ name, base_url: url }) });
    setName("");
    setUrl("");
    onChanged();
  };
  const del = async (id) => {
    await api(`/sources/${id}`, { method: "DELETE" });
    onChanged();
  };
  return (
    <div className="card">
      <h2>Fuentes permitidas</h2>
      <ul className="sources">
        {sources.map((s) => (
          <li key={s.id || s.base_url}>
            <span className="badge">{s.allowed ? "on" : "off"}</span>
            <strong>{s.name}</strong>
            <span className="muted">{s.base_url}</span>
            <button className="danger" onClick={() => del(s.id || s.base_url)}>
              Quitar
            </button>
          </li>
        ))}
      </ul>
      <div className="row">
        <input className="text" placeholder="Nombre" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="text" placeholder="https://fuente.org" value={url} onChange={(e) => setUrl(e.target.value)} />
        <button className="primary" onClick={add}>
          Añadir
        </button>
      </div>
    </div>
  );
}

function Settings({ settings, onSave }) {
  const [form, setForm] = useState(settings);
  const [groqKey, setGroqKey] = useState(() => localStorage.getItem("groq-api-key") || "");
  useEffect(() => setForm(settings), [settings]);
  return (
    <div className="card">
      <h2>Ajustes</h2>
      <label>
        Modelo Groq
        <input className="text" value={form.model || ""} onChange={(e) => setForm({ ...form, model: e.target.value })} />
      </label>
      <label>
        Paralelismo (descargas simultáneas)
        <input
          className="text"
          type="number"
          min="1"
          max="8"
          value={form.maxParallel ?? 2}
          onChange={(e) => setForm({ ...form, maxParallel: Number(e.target.value) })}
        />
      </label>
      <label>
        Timeout de inactividad (ms)
        <input
          className="text"
          type="number"
          value={form.idleTimeout ?? 60000}
          onChange={(e) => setForm({ ...form, idleTimeout: Number(e.target.value) })}
        />
      </label>
<label className="check">
        <input type="checkbox" checked={form.headless ?? true} onChange={(e) => setForm({ ...form, headless: e.target.checked })} />
        Navegador headless
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={form.voiceAutoSpeak ?? true}
          onChange={(e) => setForm({ ...form, voiceAutoSpeak: e.target.checked })}
        />
        Leer las respuestas del asistente en voz alta
      </label>
      <label>
        Nombre de la voz (opcional)
        <input
          className="text"
          placeholder="Ej: Microsoft Helena"
          value={form.voiceName ?? ""}
          onChange={(e) => setForm({ ...form, voiceName: e.target.value || null })}
        />
      </label>
      <label>
        Tu API key de Groq (opcional)
        <input
          className="text"
          type="password"
          placeholder="gsk_..."
          value={groqKey}
          onChange={(e) => {
            setGroqKey(e.target.value);
            localStorage.setItem("groq-api-key", e.target.value.trim());
          }}
        />
        <small>Se guarda solo en este navegador y se envía al servidor local en cada petición.</small>
      </label>
      <button className="primary" onClick={() => onSave(form)}>
        Guardar
      </button>
    </div>
  );
}
function Login() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const go = async () => {
    setBusy(true);
    setError("");
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      setError(String(e?.message || e));
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="login-card">
        <h1>OpenBooks</h1>
        <p className="muted">Busca y descarga libros abiertos. Inicia sesion para continuar.</p>
        <button className="primary" onClick={go} disabled={busy}>
          <Icon name="globe" size={16} />
          {busy ? "Conectando…" : "Continuar con Google"}
        </button>
        {error && <p className="err">{error}</p>}
      </div>
    </div>
  );
}

function Library({ onRead }) {
  const [groups, setGroups] = useState([]);
  useEffect(() => {
    api("/library?group=1").then(setGroups).catch(() => setGroups([]));
  }, []);
  if (!groups.length) {
    return (
      <div className="card empty">
        <span className="icon">
          <Icon name="library" size={28} />
        </span>
        Tu biblioteca esta vacia. Descarga un libro desde la pestana Libros.
      </div>
    );
  }
  return (
    <div className="card">
      <h2>Biblioteca</h2>
      <div className="library-grid">
        {groups.map((g) => (
          <div key={g.key} className="book-card">
            {g.best.cover ? (
              <img src={g.best.cover} alt="" className="book-cover" />
            ) : (
              <div className="book-cover placeholder">
                <Icon name="book" size={32} />
              </div>
            )}
            <div className="book-info">
              <strong>{g.title}</strong>
              {g.author && <span className="muted">{g.author}</span>}
              <span className="muted">{[g.best.format, g.best.language].filter(Boolean).join(" · ")}</span>
              {g.editions.length > 1 && <span className="badge">{g.editions.length} ediciones</span>}
              <button className="primary" onClick={() => onRead(g.best)}>
                Leer
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Reader({ item, onClose }) {
  const viewRef = useRef(null);
  const renditionRef = useRef(null);
const currentText = useRef("");
  const speakingRef = useRef(false);
  const utteranceRef = useRef(null);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState("");
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;

const speak = (text) => {
    if (!supported || !text) return;
    const synth = window.speechSynthesis;
    const u = new SpeechSynthesisUtterance(text);
    const lang = item.language === "es" ? "es-ES" : "en-US";
    u.lang = lang;
    u.rate = 1;
    const voices = synth.getVoices();
    const match =
      voices.find((v) => v.lang === lang) ||
      voices.find((v) => (v.lang || "").toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
    if (match) u.voice = match;
    utteranceRef.current = u;
    synth.cancel();
    synth.speak(u);
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mod = await import("epubjs");
        const ePub = mod.default?.default || mod.default;
        if (cancelled || !viewRef.current) return;
        const book = ePub(`/library/${item.jobId}/file.epub`);
        const rendition = book.renderTo(viewRef.current, { width: "100%", height: "100%", spread: "none" });
        renditionRef.current = rendition;
        rendition.on("rendered", (section) => {
          let t = "";
          try {
            t = section?.document?.body?.textContent || "";
          } catch {
            t = "";
          }
          if (!t && typeof section?.text === "function") {
            try {
              const maybe = section.text();
              t = typeof maybe === "string" ? maybe : "";
            } catch {
              t = "";
            }
          }
          currentText.current = (t || "").replace(/\s+/g, " ").trim();
          if (speakingRef.current) speak(currentText.current);
        });
        await rendition.display();
      } catch (e) {
        if (!cancelled) setError(String(e?.message || e));
      }
    })();
    return () => {
      cancelled = true;
      utteranceRef.current = null;
      if (supported) window.speechSynthesis.cancel();
    };
  }, [item.jobId]);

  const toggleSpeak = () => {
    if (!supported) {
      alert("Tu navegador no soporta lectura en voz alta.");
      return;
    }
    if (speakingRef.current) {
      window.speechSynthesis.cancel();
      speakingRef.current = false;
      setSpeaking(false);
    } else {
      speakingRef.current = true;
      setSpeaking(true);
      speak(currentText.current);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="reader" onClick={(e) => e.stopPropagation()}>
        <div className="reader-bar">
          <strong>{item.title}</strong>
<div className="reader-actions">
            <button onClick={() => renditionRef.current?.prev()} title="Anterior" aria-label="Anterior">
              <Icon name="left" size={18} />
            </button>
            <button onClick={() => renditionRef.current?.next()} title="Siguiente" aria-label="Siguiente">
              <Icon name="right" size={18} />
            </button>
            <button onClick={toggleSpeak}>
              <Icon name={speaking ? "stop" : "play"} size={16} />
              {speaking ? "Parar" : "Escuchar"}
            </button>
            <button onClick={onClose} title="Cerrar" aria-label="Cerrar">
              <Icon name="close" size={18} />
            </button>
          </div>
        </div>
        <div className="reader-view" ref={viewRef} />
        {error && (
          <div className="reader-error">
            No se pudo abrir el libro ({error}). Asegurate de que sea un EPUB.
          </div>
        )}
      </div>
    </div>
  );
}

function Plan({ sub, onChanged }) {
  const [plan, setPlan] = useState(null);
  const [order, setOrder] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api("/billing/plan").then(setPlan).catch(() => setPlan(null));
    api("/billing/reconcile", { method: "POST" }).then(onChanged).catch(() => {});
  }, [onChanged]);

  useEffect(() => {
    if (!order?.payment?.id) return undefined;
    const id = order.payment.id;
    const timer = setInterval(async () => {
      try {
        const r = await api(`/billing/orders/${id}`);
        if (r.activated || (r.payment && r.payment.status !== "PENDING")) {
          setOrder(null);
          onChanged();
        }
      } catch {
        /* keep polling */
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [order?.payment?.id, onChanged]);

  const buy = async () => {
    setBusy(true);
    setError("");
    try {
      setOrder(await api("/billing/orders", { method: "POST" }));
    } catch (e) {
      setError(String(e?.message || e));
    }
    setBusy(false);
  };

  const active = sub?.status === "active";

  return (
    <div className="card">
      <h2>Suscripción</h2>
      <p className="muted">
        {active
          ? `Premium activo · ${sub.days_left} día(s) restantes · vence ${new Date(sub.expires_at).toLocaleDateString()}`
          : sub?.status === "revoked"
            ? "Acceso Premium revocado."
            : "Sin suscripción activa."}
      </p>
      {plan && (
        <p>
          <strong>{plan.plan.name}</strong> · {plan.plan.amount} {plan.plan.currency} / {plan.plan.days} días
        </p>
      )}
      {!plan?.pay && <p className="err">Pasarela de pago no configurada en el servidor.</p>}
      {error && <p className="err">{error}</p>}
      <button className="primary" onClick={buy} disabled={busy || !plan?.pay}>
        {busy ? "Creando orden…" : active ? "Renovar 30 días" : "Suscribirme"}
      </button>

      {order?.order?.qrcodeLink && (
        <div className="pay">
          <p className="muted">Escanea el QR o abre el enlace y paga {plan?.plan?.amount} {plan?.plan?.currency}.</p>
          <img src={order.order.qrcodeLink} alt="QR de pago" className="qr" />
          {order.order.deeplink && (
            <p>
              <a href={order.order.deeplink} target="_blank" rel="noreferrer">
                Abrir Binance Pay
              </a>
            </p>
          )}
          <p className="muted">Confirmando pago… (la pestaña debe seguir abierta)</p>
        </div>
      )}
    </div>
  );
}

function Customers() {
  const [rows, setRows] = useState([]);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState("");

  const load = () => {
    api("/admin/customers")
      .then(setRows)
      .catch((e) => setError(String(e?.message || e)));
  };
  useEffect(load, []);

  const open = async (uid) => {
    try {
      setDetail(await api(`/admin/customers/${uid}`));
    } catch (e) {
      setError(String(e?.message || e));
    }
  };

  const act = async (uid, action) => {
    await api(`/admin/customers/${uid}/${action}`, {
      method: "POST",
      body: JSON.stringify({ days: 30 }),
    });
    load();
    if (detail?.uid === uid) open(uid);
  };

  return (
    <div className="card">
      <h2>Clientes</h2>
      {error && <p className="err">{error}</p>}
      <table className="table">
        <thead>
          <tr>
            <th>Email</th>
            <th>Rol</th>
            <th>Estado</th>
            <th>Días</th>
            <th>Vence</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.uid}>
              <td>{r.email || "—"}</td>
              <td>{r.role}</td>
              <td>{r.status}</td>
              <td>{r.days_left}</td>
              <td className="muted">{r.expires_at ? new Date(r.expires_at).toLocaleDateString() : "—"}</td>
              <td className="actions">
                <button onClick={() => open(r.uid)}>Ver</button>
                <button onClick={() => act(r.uid, "extend")}>+30 días</button>
                <button className="danger" onClick={() => act(r.uid, "revoke")}>
                  Revocar
                </button>
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan="6" className="muted">
                Sin clientes todavía.
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {detail && (
        <div className="list-card">
          <div className="list-head">
            <strong>{detail.uid}</strong>
            <button className="danger" onClick={() => setDetail(null)}>
              Cerrar
            </button>
          </div>
          <p className="muted">
            Estado: {detail.subscription?.status} · vence{" "}
            {detail.subscription?.expires_at ? new Date(detail.subscription.expires_at).toLocaleString() : "—"}
          </p>
          <ul className="trace">
            {(detail.payments || []).map((p) => (
              <li key={p.id}>
                <span className="ts">{new Date(p.created_at).toLocaleString()}</span>
                <span className="kind">{p.status}</span>
                <code>
                  {p.amount} {p.currency} · {p.order_id}
                </code>
              </li>
            ))}
            {(detail.payments || []).length === 0 && <li className="muted">Sin pagos.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

function Lists({ premium }) {
  const [lists, setLists] = useState([]);
  const [library, setLibrary] = useState([]);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [pick, setPick] = useState({});
  const [error, setError] = useState("");

  const load = () => {
    api("/lists").then(setLists).catch(() => setLists([]));
    api("/library").then(setLibrary).catch(() => setLibrary([]));
  };
  useEffect(load, []);

  const create = async () => {
    if (!name.trim()) return;
    setError("");
    try {
      await api("/lists", { method: "POST", body: JSON.stringify({ name, description: desc }) });
      setName("");
      setDesc("");
      load();
    } catch (e) {
      setError(String(e?.message || e));
    }
  };
  const del = async (id) => {
    await api(`/lists/${id}`, { method: "DELETE" });
    load();
  };
  const addBook = async (list, item) => {
    const items = [...(list.items || []), { jobId: item.jobId, note: "" }];
    await api(`/lists/${list.id}`, { method: "PUT", body: JSON.stringify({ items }) });
    load();
  };
  const removeBook = async (list, idx) => {
    const items = list.items.filter((_, i) => i !== idx);
    await api(`/lists/${list.id}`, { method: "PUT", body: JSON.stringify({ items }) });
    load();
  };
  const setNote = async (list, idx, val) => {
    const items = list.items.map((it, i) => (i === idx ? { ...it, note: val } : it));
    await api(`/lists/${list.id}`, { method: "PUT", body: JSON.stringify({ items }) });
    load();
  };

  const titleOf = (jobId) => library.find((b) => b.jobId === jobId)?.title || jobId;
  const available = library.filter((b) => !(pick._list && lists.find((l) => l.id === pick._list)?.items || []).some((it) => it.jobId === b.jobId));

  return (
    <div className="card">
      <h2>Listas de lectura</h2>
      {!premium && <p className="muted">Plan gratuito: hasta 3 listas. Con Premium, ilimitadas.</p>}
      {error && <p className="err">{error}</p>}
      <div className="row">
        <input className="text" placeholder="Nombre de la lista" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="text" placeholder="Descripcion (opcional)" value={desc} onChange={(e) => setDesc(e.target.value)} />
        <button className="primary" onClick={create}>
          Crear
        </button>
      </div>
      {lists.length === 0 && <p className="muted">Aun no hay listas.</p>}
      {lists.map((l) => (
        <div key={l.id} className="list-card">
          <div className="list-head">
            <div>
              <strong>{l.name}</strong>
              {l.description && <span className="muted"> · {l.description}</span>}
            </div>
            <button className="danger" onClick={() => del(l.id)}>
              Borrar
            </button>
          </div>
          <ul className="list-items">
            {(l.items || []).map((it, idx) => (
              <li key={idx}>
                <div>
                  <strong>{titleOf(it.jobId)}</strong>
                  <input
                    className="text note"
                    placeholder="Nota (opcional)"
                    value={it.note || ""}
                    onChange={(e) => setNote(l, idx, e.target.value)}
                  />
                </div>
                <button className="danger" onClick={() => removeBook(l, idx)}>
                  Quitar
                </button>
              </li>
            ))}
          </ul>
          <div className="row">
            <select
              className="text"
              value={pick[l.id] || ""}
              onChange={(e) => setPick({ ...pick, [l.id]: e.target.value })}
            >
              <option value="">Anade un libro de la biblioteca…</option>
              {available.map((b) => (
                <option key={b.jobId} value={b.jobId}>
                  {b.title}
                </option>
              ))}
            </select>
            <button
              className="primary"
              onClick={() => {
                const item = library.find((b) => b.jobId === pick[l.id]);
                if (item) addBook(l, item);
              }}
            >
              Anadir
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
