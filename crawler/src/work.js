function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeTitle(title) {
  return normalize(String(title || "").split(":")[0]);
}

export function workKey(book) {
  return `${normalizeTitle(book.title)}|${normalize(book.author || "")}`;
}

const FORMAT_RANK = { epub: 4, txt: 3, pdf: 2, html: 1 };

function better(a, b) {
  const fa = FORMAT_RANK[a.format] || 0;
  const fb = FORMAT_RANK[b.format] || 0;
  if (fa !== fb) return fa > fb ? a : b;
  if ((b.score || 0) !== (a.score || 0)) return (b.score || 0) > (a.score || 0) ? b : a;
  return (b.year || 0) > (a.year || 0) ? b : a;
}

export function groupByWork(items) {
  const groups = new Map();
  for (const it of items || []) {
    const key = workKey(it);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  const out = [];
  for (const [key, editions] of groups) {
    editions.sort((a, b) => (b.score || 0) - (a.score || 0));
    let best = editions[0];
    for (const e of editions) best = better(best, e);
    out.push({ key, title: best.title, author: best.author, best, editions });
  }
  out.sort((a, b) => (b.best.score || 0) - (a.best.score || 0));
  return out;
}