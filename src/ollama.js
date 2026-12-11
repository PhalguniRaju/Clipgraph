// Minimal client for a local Ollama server (http://localhost:11434).
const BASE = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

async function listModels() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${BASE}/api/tags`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`Ollama responded ${res.status}`);
    const json = await res.json();
    return (json.models || []).map((m) => m.name);
  } finally {
    clearTimeout(t);
  }
}

/**
 * Stream a chat completion. onToken(text) is called for each chunk.
 * Returns the full response text. Abort via the given AbortSignal.
 */
async function chat({ model, messages, onToken, signal }) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true, options: { temperature: 0.3, num_ctx: 8192 } }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Ollama error ${res.status}: ${body.slice(0, 200)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '', full = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(msg.error);
      const piece = msg.message?.content || '';
      if (piece) {
        full += piece;
        onToken?.(piece);
      }
    }
  }
  return full;
}

module.exports = { listModels, chat, BASE };
