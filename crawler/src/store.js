import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(here, "..", "data");
const stateFile = path.join(dataDir, "state.json");
const legacyFile = path.join(dataDir, "state.legacy.json");

const DEFAULT_SOURCES = [
  { id: "archive", name: "Internet Archive", base_url: "https://archive.org", allowed: true, kind: "Public Domain" },
  { id: "openlibrary", name: "Open Library", base_url: "https://openlibrary.org", allowed: true, kind: "Open" },
  { id: "gutendex", name: "Project Gutenberg", base_url: "https://gutendex.com", allowed: true, kind: "Public Domain" },
];

function blank() {
  return {
    jobs: [],
    sources: DEFAULT_SOURCES,
    lists: [],
    settings: {
      model: "llama-3.3-70b-versatile",
      headless: true,
      maxParallel: 2,
      idleTimeout: 60000,
      voiceAutoSpeak: true,
      voiceName: null,
    },
  };
}

function load() {
  if (!existsSync(stateFile)) return blank();
  try {
    return { ...blank(), ...JSON.parse(readFileSync(stateFile, "utf8")) };
  } catch {
    return blank();
  }
}

function save(state) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

export class Store {
  constructor() {
    this.migrate();
    this.state = load();
    this.state.lists = Array.isArray(this.state.lists) ? this.state.lists : [];
    this.backfillSourceIds();
  }

  migrate() {
    if (!existsSync(stateFile) || existsSync(legacyFile)) return;
    try {
      const raw = JSON.parse(readFileSync(stateFile, "utf8")) || {};
      const hasData = (raw.jobs || []).length > 0 || (raw.lists || []).length > 0;
      if (!hasData) return;
      renameSync(stateFile, legacyFile);
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(stateFile, JSON.stringify(blank(), null, 2));
      console.log("Datos locales archivados en data/state.legacy.json (modelo por usuario).");
    } catch {
      /* ignore corrupt state */
    }
  }

  backfillSourceIds() {
    let changed = false;
    this.state.sources = (this.state.sources || []).map((s, i) => {
      if (s && s.id) return s;
      changed = true;
      return { ...s, id: `src-${Date.now()}-${i}` };
    });
    if (changed) this.persist();
  }

  persist() {
    save(this.state);
  }

  getSettings() {
    return this.state.settings;
  }

  updateSettings(patch) {
    this.state.settings = { ...this.state.settings, ...patch };
    this.persist();
    return this.state.settings;
  }

  getSources() {
    return this.state.sources;
  }

  addSource(src) {
    const item = {
      ...src,
      id: src.id || `src-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      allowed: src.allowed !== undefined ? src.allowed : true,
    };
    this.state.sources.push(item);
    this.persist();
    return item;
  }

  removeSource(idOrKey) {
    const before = this.state.sources.length;
    this.state.sources = this.state.sources.filter(
      (s) => s.id !== idOrKey && s.base_url !== idOrKey && s.name !== idOrKey
    );
    this.persist();
    return this.state.sources.length < before;
  }

  getJobs(uid) {
    if (!uid) return this.state.jobs;
    return this.state.jobs.filter((j) => j.user_id === uid);
  }

  getJob(id, uid) {
    const job = this.state.jobs.find((j) => j.id === id);
    if (!job) return null;
    if (uid && job.user_id !== uid) return null;
    return job;
  }

  getLibrary(uid) {
    return this.state.jobs
      .filter((j) => j.status === "done")
      .filter((j) => !uid || j.user_id === uid)
      .map((j) => {
        const b = j.book || {};
        return {
          jobId: j.id,
          title: b.title || j.query_raw,
          author: b.author || null,
          year: b.year ?? null,
          language: b.language || null,
          format: b.format || null,
          license: b.license || null,
          source: b.source || null,
          cover: j.cover || null,
          file_path: j.file_path,
          bytes: j.bytes || 0,
          created_at: j.created_at,
        };
      });
  }

  getLists(uid) {
    if (!uid) return this.state.lists;
    return this.state.lists.filter((l) => l.user_id === uid);
  }

  addList(list) {
    const item = {
      id: list.id || `list-${Date.now()}`,
      name: list.name,
      description: list.description || "",
      items: Array.isArray(list.items) ? list.items : [],
      user_id: list.user_id || null,
      created_at: new Date().toISOString(),
    };
    this.state.lists.push(item);
    this.persist();
    return item;
  }

  updateList(id, patch, uid) {
    const list = this.state.lists.find((l) => l.id === id && (!uid || l.user_id === uid));
    if (!list) return null;
    Object.assign(list, patch);
    this.persist();
    return list;
  }

  removeList(id, uid) {
    const before = this.state.lists.length;
    this.state.lists = this.state.lists.filter((l) => !(l.id === id && (!uid || l.user_id === uid)));
    this.persist();
    return this.state.lists.length < before;
  }

  addJob(job) {
    this.state.jobs.unshift(job);
    this.persist();
    return job;
  }

  updateJob(id, patch) {
    const job = this.getJob(id);
    if (!job) return null;
    Object.assign(job, patch, { updated_at: new Date().toISOString() });
    this.persist();
    return job;
  }

  addEvent(jobId, kind, payload) {
    const job = this.getJob(jobId);
    if (!job) return;
    job.events = job.events || [];
    job.events.push({ ts: new Date().toISOString(), kind, payload });
    if (job.events.length > 200) job.events.shift();
    this.persist();
  }
}