import { useCallback, useEffect, useRef, useState } from "react";
import Icon from "./icons";

const OPEN_KEY = "voice-assistant-open";

export default function VoiceAssistant({ ws, settings, premium }) {
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) === "1");
  const [turns, setTurns] = useState([]);
  const [draft, setDraft] = useState("");
  const [listening, setListening] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [notice, setNotice] = useState("");
  const [autoSpeak, setAutoSpeak] = useState(true);
  const recRef = useRef(null);
  const utterRef = useRef(null);
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  const recognitionSupported =
    typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  useEffect(() => {
    setAutoSpeak(settings?.voiceAutoSpeak !== false);
  }, [settings?.voiceAutoSpeak]);

  useEffect(() => {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  }, [open]);

  useEffect(() => {
    if (!ws) return undefined;
    const onMessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "chat.reply") {
        const text = msg.payload?.text || "";
        setThinking(false);
        setTurns((prev) => [...prev, { role: "assistant", text }]);
        if (autoSpeak) speak(text);
      } else if (msg.type === "chat.tool") {
        setTurns((prev) => [...prev, { role: "tool", text: msg.payload?.name || "" }]);
      } else if (msg.type === "chat.error") {
        setThinking(false);
        setNotice(msg.payload?.message || "Error del asistente.");
      }
    };
    ws.addEventListener("message", onMessage);
    return () => ws.removeEventListener("message", onMessage);
  }, [ws, autoSpeak]);

  useEffect(() => {
    return () => {
      recRef.current?.stop?.();
      if (supported) window.speechSynthesis.cancel();
    };
  }, [supported]);

  const speak = useCallback(
    (text) => {
      if (!supported || !text) return;
      const synth = window.speechSynthesis;
      const u = new SpeechSynthesisUtterance(text);
      const lang = "es-ES";
      u.lang = lang;
      const voices = synth.getVoices();
      const wanted = settings?.voiceName;
      const match =
        (wanted && voices.find((v) => v.name === wanted)) ||
        voices.find((v) => v.lang === lang) ||
        voices.find((v) => (v.lang || "").toLowerCase().startsWith("es"));
      if (match) u.voice = match;
      utterRef.current = u;
      setSpeaking(true);
      u.onend = () => setSpeaking(false);
      u.onerror = () => setSpeaking(false);
      synth.cancel();
      synth.speak(u);
    },
    [settings?.voiceName, supported]
  );

  const send = (text) => {
    const clean = String(text || "").trim();
    if (!clean) return;
    if (!premium) {
      setNotice("El asistente IA es exclusivo del plan Premium.");
      return;
    }
    if (!ws) {
      setNotice("El asistente no está conectado.");
      return;
    }
    const apiKey = localStorage.getItem("groq-api-key") || "";
    setTurns((prev) => [...prev, { role: "user", text: clean }]);
    setDraft("");
    setNotice("");
    setThinking(true);
    ws.send(JSON.stringify({ type: "chat.send", payload: { text: clean, apiKey } }));
  };

  const stopRecognition = () => {
    recRef.current?.stop?.();
    setListening(false);
  };

  const startRecognition = () => {
    if (!recognitionSupported) {
      setNotice("Tu navegador no soporta dictado por voz. Usa Chrome o Edge, o escribe aqui.");
      return;
    }
    if (speaking && supported) window.speechSynthesis.cancel();
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new SR();
    rec.lang = "es-ES";
    rec.interimResults = true;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.onresult = (e) => {
      let text = "";
      for (let i = e.resultIndex; i < e.results.length; i++) text += e.results[i][0].transcript;
      setDraft(text);
      if (e.results[e.results.length - 1].isFinal) {
        send(text);
        rec.stop();
      }
    };
    recRef.current = rec;
    try {
      rec.start();
    } catch {
      setListening(false);
    }
  };

  return (
    <>
      <button
        className="fab"
        title="Asistente de voz"
        aria-label="Asistente de voz"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="mic" size={22} />
      </button>
      {open && (
        <div className="voice-panel">
          <div className="voice-head">
            <strong>Asistente</strong>
            <span className={"dot " + (thinking ? "busy" : listening ? "live" : "")} />
            <button className="icon" onClick={() => setAutoSpeak((v) => !v)} title="Leer respuestas" aria-label="Leer respuestas">
              <Icon name={autoSpeak ? "play" : "stop"} size={16} />
            </button>
            <button className="icon" onClick={() => setOpen(false)} title="Cerrar" aria-label="Cerrar">
              <Icon name="close" size={16} />
            </button>
          </div>
          <div className="voice-log">
            {turns.length === 0 && (
              <p className="muted">
                Pulsa el micro y habla, o escribe. Ej: “buscame Moby Dick de Melville”.
              </p>
            )}
            {turns.map((t, i) => (
              <p key={i} className={"bubble " + t.role}>
                {t.text}
              </p>
            ))}
            {thinking && <p className="bubble assistant muted">…</p>}
            {notice && <p className="bubble error">{notice}</p>}
          </div>
          <div className="voice-input">
            <input
              className="text"
              placeholder={listening ? "Escuchando…" : "Escribe o pulsa el micro"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && send(draft)}
            />
            <button
              className={"mic" + (listening ? " active" : "")}
              onPointerDown={startRecognition}
              onPointerUp={stopRecognition}
              onPointerLeave={stopRecognition}
              title="Pulsa para hablar"
              aria-label="Pulsa para hablar"
            >
              <Icon name="mic" size={18} />
            </button>
            <button className="primary" onClick={() => send(draft)}>
              Enviar
            </button>
          </div>
        </div>
      )}
    </>
  );
}