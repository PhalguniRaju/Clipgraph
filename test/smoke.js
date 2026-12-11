// Smoke tests for the non-UI modules: run with `npm test`.
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { classifyText } = require('../src/clipboard');
const { SemanticEngine, TfIdf, kmeans } = require('../src/semantic');
const { Store } = require('../src/db');

(async () => {
  // Classification
  assert.strictEqual(classifyText('https://github.com/foo/bar'), 'url');
  assert.strictEqual(classifyText('const x = (a) => {\n  return a * 2;\n};'), 'code');
  assert.strictEqual(classifyText('def add(a, b):\n    return a + b'), 'code');
  assert.strictEqual(classifyText('Remember to buy milk, eggs and bread on the way home.'), 'text');
  console.log('✓ classification');

  // Storage + duplicate detection + persistence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipgraph-'));
  let store = new Store(dir);
  await store.init();
  const ws = store.listWorkspaces()[0].id;
  const c1 = store.insertCard({ workspace_id: ws, type: 'text', content: 'hello', hash: 'h1', x: 0, y: 0, w: 100, h: 100 });
  const c2 = store.insertCard({ workspace_id: ws, type: 'text', content: 'world', hash: 'h2', x: 0, y: 0, w: 100, h: 100 });
  assert.ok(store.findByHash(ws, 'h1'));
  store.addEdge(ws, c2.id, c1.id);
  store.addEdge(ws, c1.id, c2.id); // duplicate edge ignored
  assert.strictEqual(store.listEdges(ws).length, 1);
  store.setEmbedding(c1.id, new Float32Array([0.1, 0.2, 0.3]));
  store.saveNow();
  store = new Store(dir);
  await store.init();
  assert.strictEqual(store.listCards(ws).length, 2);
  assert.ok(Math.abs(store.allEmbeddings()[0].vec[1] - 0.2) < 1e-6);
  store.deleteCard(c1.id);
  assert.strictEqual(store.listEdges(ws).length, 0);
  console.log('✓ storage, dedupe, persistence');

  // TF-IDF + k-means
  const docs = [
    { id: 1, text: 'python pandas dataframe groupby' },
    { id: 2, text: 'pandas dataframe merge join python' },
    { id: 3, text: 'chocolate cake recipe with butter and sugar' },
    { id: 4, text: 'banana bread recipe sugar flour butter' },
  ];
  const tf = new TfIdf(docs);
  assert.ok(TfIdf.sim(tf.vecs.get(1), tf.vecs.get(2)) > TfIdf.sim(tf.vecs.get(1), tf.vecs.get(3)));
  const labels = kmeans([[0, 0], [0.1, 0], [5, 5], [5.1, 5]].map((v) => Float32Array.from(v)), 2);
  assert.strictEqual(labels[0], labels[1]);
  assert.notStrictEqual(labels[0], labels[2]);
  console.log('✓ tf-idf, k-means');

  // Embeddings (downloads model on first run)
  const eng = new SemanticEngine({ cacheDir: path.join(dir, 'models'), onStatus: (s) => console.log('  semantic:', s.status) });
  await eng.load();
  if (eng.hasEmbeddings) {
    const vecs = await eng.embed(docs.map((d) => d.text));
    docs.forEach((d, i) => eng.setVector(d.id, vecs[i]));
    assert.strictEqual(vecs[0].length, 384);
    const res = await eng.search('how to bake a dessert', docs, 4);
    console.log('  search "how to bake a dessert" ->', res.map((r) => `${r.id}:${r.score.toFixed(2)}`).join(' '));
    assert.ok([3, 4].includes(res[0].id));
    const sugg = eng.suggestEdges(docs, []);
    console.log('  suggestions ->', sugg.map((s) => `${s.source}-${s.target}:${s.score.toFixed(2)}`).join(' '));
    const clusters = eng.cluster(docs);
    console.log('  clusters ->', JSON.stringify(clusters));
    console.log('✓ MiniLM embeddings + semantic search');
  } else {
    console.log('! embeddings unavailable, fallback mode:', eng.statusDetail);
  }
  console.log('All smoke tests passed');
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
