// Local semantic engine:
//  * Sentence embeddings with all-MiniLM-L6-v2 (transformers.js / ONNX, runs on CPU)
//  * A flat inner-product vector index (equivalent to FAISS IndexFlatIP on
//    normalised vectors — exact search, ideal for clipboard-sized collections)
//  * TF-IDF + cosine similarity as a keyword signal and as a fallback when the
//    embedding model is unavailable
//  * K-Means (k-means++ init) for auto-grouping cards
const path = require('path');

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
const STOP = new Set(
  'a an the and or but if then else of to in on at by for with from as is are was were be been being it its this that these those i you he she we they them his her our your their not no yes do does did so such can could should would will just than too very into over under about up down out off again more most some any each few other own same only both all how what which who whom why when where there here https http www com'.split(' ')
);

function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) || []).filter((t) => t.length > 1 && !STOP.has(t));
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// ---------- TF-IDF ----------
class TfIdf {
  constructor(docs) {
    // docs: [{id, text}]
    this.df = new Map();
    this.vecs = new Map();
    const tfs = docs.map((d) => {
      const tf = new Map();
      for (const t of tokenize(d.text)) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
      return { id: d.id, tf };
    });
    this.n = docs.length;
    for (const { id, tf } of tfs) this.vecs.set(id, this.weigh(tf));
  }
  idf(t) {
    return Math.log((1 + this.n) / (1 + (this.df.get(t) || 0))) + 1;
  }
  weigh(tf) {
    const v = new Map();
    let norm = 0;
    for (const [t, c] of tf) {
      const w = (1 + Math.log(c)) * this.idf(t);
      v.set(t, w);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [t, w] of v) v.set(t, w / norm);
    return v;
  }
  queryVec(text) {
    const tf = new Map();
    for (const t of tokenize(text)) tf.set(t, (tf.get(t) || 0) + 1);
    return this.weigh(tf);
  }
  static sim(a, b) {
    if (a.size > b.size) [a, b] = [b, a];
    let s = 0;
    for (const [t, w] of a) {
      const o = b.get(t);
      if (o) s += w * o;
    }
    return s;
  }
}

// ---------- K-Means ----------
function kmeans(vectors, k, iters = 30) {
  const n = vectors.length;
  if (n === 0) return [];
  k = Math.max(1, Math.min(k, n));
  const dim = vectors[0].length;
  const dist = (a, b) => {
    let s = 0;
    for (let i = 0; i < dim; i++) s += (a[i] - b[i]) ** 2;
    return s;
  };
  // k-means++ initialisation (deterministic seed for stable layouts)
  let seed = 42;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const centroids = [Float32Array.from(vectors[Math.floor(rand() * n)])];
  while (centroids.length < k) {
    const d = vectors.map((v) => Math.min(...centroids.map((c) => dist(v, c))));
    const total = d.reduce((a, b) => a + b, 0);
    if (total === 0) break;
    let r = rand() * total, idx = 0;
    while (idx < n - 1 && (r -= d[idx]) > 0) idx++;
    centroids.push(Float32Array.from(vectors[idx]));
  }
  const labels = new Array(n).fill(0);
  for (let it = 0; it < iters; it++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      centroids.forEach((c, j) => {
        const dd = dist(vectors[i], c);
        if (dd < bd) { bd = dd; best = j; }
      });
      if (labels[i] !== best) { labels[i] = best; changed = true; }
    }
    centroids.forEach((c, j) => {
      const members = vectors.filter((_, i) => labels[i] === j);
      if (!members.length) return;
      c.fill(0);
      for (const m of members) for (let d = 0; d < dim; d++) c[d] += m[d] / members.length;
    });
    if (!changed && it > 0) break;
  }
  return labels;
}

// ---------- Semantic engine ----------
class SemanticEngine {
  constructor({ cacheDir, onStatus }) {
    this.cacheDir = cacheDir;
    this.onStatus = onStatus || (() => {});
    this.extractor = null;
    this.status = 'idle'; // idle | loading | ready | fallback
    this.statusDetail = '';
    this.index = new Map(); // cardId -> Float32Array (normalised)
    this._loading = null;
  }

  setStatus(status, detail = '') {
    this.status = status;
    this.statusDetail = detail;
    this.onStatus({ status, detail });
  }

  async load() {
    if (this._loading) return this._loading;
    this._loading = (async () => {
      this.setStatus('loading', 'Loading all-MiniLM-L6-v2 (first run downloads ~23 MB once)…');
      try {
        const { pipeline, env } = await import('@huggingface/transformers');
        env.cacheDir = this.cacheDir;
        env.allowRemoteModels = true; // one-time model download; inference is fully local
        this.extractor = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' });
        this.setStatus('ready', 'MiniLM embeddings active');
      } catch (e) {
        console.error('[semantic] embedding model unavailable, using TF-IDF', e);
        this.extractor = null;
        this.setStatus('fallback', 'Embedding model unavailable — using TF-IDF (' + (e.message || e) + ')');
      }
    })();
    return this._loading;
  }

  get hasEmbeddings() {
    return !!this.extractor;
  }

  async embed(texts) {
    if (!this.extractor) return null;
    const out = await this.extractor(texts, { pooling: 'mean', normalize: true });
    const dim = out.dims[out.dims.length - 1];
    const data = out.data;
    return texts.map((_, i) => Float32Array.from(data.subarray(i * dim, (i + 1) * dim)));
  }

  setVector(id, vec) {
    this.index.set(id, vec);
  }
  removeVector(id) {
    this.index.delete(id);
  }

  // Exact inner-product search over normalised vectors (FAISS IndexFlatIP equivalent).
  searchVector(q, candidateIds, k = 10) {
    const res = [];
    for (const id of candidateIds) {
      const v = this.index.get(id);
      if (!v) continue;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i] * q[i];
      res.push({ id, score: dot });
    }
    return res.sort((a, b) => b.score - a.score).slice(0, k);
  }

  /**
   * Hybrid search: semantic similarity (if available) blended with TF-IDF and
   * literal substring matches so exact keywords always surface.
   * docs: [{id, text}]
   */
  async search(query, docs, k = 20) {
    const q = query.trim();
    if (!q || !docs.length) return [];
    const tfidf = new TfIdf(docs);
    const qv = tfidf.queryVec(q);
    const qLower = q.toLowerCase();
    let semScores = new Map();
    if (this.hasEmbeddings) {
      try {
        const [qe] = await this.embed([q]);
        for (const r of this.searchVector(qe, docs.map((d) => d.id), docs.length)) semScores.set(r.id, r.score);
      } catch (e) {
        console.error('[semantic] query embed failed', e);
      }
    }
    const results = docs.map((d) => {
      const kw = TfIdf.sim(qv, tfidf.vecs.get(d.id));
      const literal = d.text.toLowerCase().includes(qLower) ? 1 : 0;
      const sem = semScores.has(d.id) ? semScores.get(d.id) : null;
      const score = sem !== null ? 0.6 * Math.max(0, sem) + 0.25 * kw + 0.15 * literal : 0.75 * kw + 0.25 * literal;
      return { id: d.id, score, sem, kw, literal: !!literal };
    });
    const minScore = this.hasEmbeddings ? 0.2 : 0.05;
    return results.filter((r) => r.literal || r.score >= minScore).sort((a, b) => b.score - a.score).slice(0, k);
  }

  /** Pairwise similarity matrix helper: returns fn(idA, idB) -> similarity. */
  similarityFn(docs) {
    const tfidf = new TfIdf(docs);
    return (a, b) => {
      const va = this.index.get(a), vb = this.index.get(b);
      if (this.hasEmbeddings && va && vb) return { score: cosine(va, vb), mode: 'embedding' };
      const ta = tfidf.vecs.get(a), tb = tfidf.vecs.get(b);
      return { score: ta && tb ? TfIdf.sim(ta, tb) : 0, mode: 'tfidf' };
    };
  }

  /** Suggest connections between cards that are semantically close. */
  suggestEdges(docs, existingEdges, maxPerCard = 2) {
    const sim = this.similarityFn(docs);
    const have = new Set(existingEdges.map((e) => `${Math.min(e.source, e.target)}-${Math.max(e.source, e.target)}`));
    const pairs = [];
    for (let i = 0; i < docs.length; i++) {
      for (let j = i + 1; j < docs.length; j++) {
        const a = docs[i].id, b = docs[j].id;
        const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
        if (have.has(key)) continue;
        const { score, mode } = sim(a, b);
        const threshold = mode === 'embedding' ? 0.5 : 0.22;
        if (score >= threshold) pairs.push({ source: Math.min(a, b), target: Math.max(a, b), score });
      }
    }
    pairs.sort((x, y) => y.score - x.score);
    const count = new Map();
    const out = [];
    for (const p of pairs) {
      if ((count.get(p.source) || 0) >= maxPerCard || (count.get(p.target) || 0) >= maxPerCard) continue;
      count.set(p.source, (count.get(p.source) || 0) + 1);
      count.set(p.target, (count.get(p.target) || 0) + 1);
      out.push(p);
    }
    return out;
  }

  related(cardId, docs, k = 5) {
    const sim = this.similarityFn(docs);
    return docs
      .filter((d) => d.id !== cardId)
      .map((d) => ({ id: d.id, score: sim(cardId, d.id).score }))
      .filter((r) => r.score > 0.05)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  /** Group docs into clusters; returns [{ids:[...], keywords:[...]}]. */
  cluster(docs) {
    if (docs.length < 2) return [{ ids: docs.map((d) => d.id), keywords: [] }];
    const k = Math.max(2, Math.min(8, Math.round(Math.sqrt(docs.length / 2)) + 1));
    let vectors;
    const tfidf = new TfIdf(docs);
    if (this.hasEmbeddings && docs.every((d) => this.index.has(d.id))) {
      vectors = docs.map((d) => this.index.get(d.id));
    } else {
      // Dense TF-IDF over the top vocabulary terms
      const vocab = [...tfidf.df.entries()].sort((a, b) => b[1] - a[1]).slice(0, 300).map(([t]) => t);
      vectors = docs.map((d) => {
        const v = tfidf.vecs.get(d.id);
        return Float32Array.from(vocab.map((t) => v.get(t) || 0));
      });
    }
    const labels = kmeans(vectors, k);
    const groups = new Map();
    labels.forEach((l, i) => {
      if (!groups.has(l)) groups.set(l, []);
      groups.get(l).push(docs[i].id);
    });
    // Label each cluster by its highest-weighted TF-IDF terms
    return [...groups.values()].map((ids) => {
      const agg = new Map();
      for (const id of ids) for (const [t, w] of tfidf.vecs.get(id)) agg.set(t, (agg.get(t) || 0) + w);
      const keywords = [...agg.entries()].filter(([t]) => t.length > 2 && !/^\d+$/.test(t)).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t);
      return { ids, keywords };
    });
  }
}

module.exports = { SemanticEngine, TfIdf, kmeans, cosine, tokenize };
