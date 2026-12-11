#!/usr/bin/env node
// Замер одного стримингового чат-запроса: TTFT, окно декода и tok/s.
// Декод считается от первого содержательного дельта до последнего (без TTFT) —
// так цифра отражает скорость генерации, а не время до первого токена.
// usage: node scripts/bench.mjs --base http://127.0.0.1:18960/v1 --key sk-... \
//          --model glm-5.4 --prompt "..." [--max-tokens 2048] [--timeout 240]
import crypto from "node:crypto";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const base = arg("base", "http://127.0.0.1:18960/v1").replace(/\/+$/, "");
const key = arg("key", "");
const model = arg("model", "glm-5.4");
const prompt = arg("prompt", "Напиши функцию на Python, которая читает CSV и считает сумму по колонке amount.");
const maxTokens = Number(arg("max-tokens", "2048"));
const timeoutMs = Number(arg("timeout", "240")) * 1000;
const effort = arg("effort", "");

if (!key) {
  console.error("--key is required");
  process.exit(2);
}

const body = {
  model,
  stream: true,
  stream_options: { include_usage: true },
  max_tokens: maxTokens,
  messages: [{ role: "user", content: prompt }],
};
if (effort) body.reasoning_effort = effort;

const started = performance.now();
const res = await fetch(`${base}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(timeoutMs),
});

if (!res.ok) {
  console.error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  process.exit(1);
}

const decoder = new TextDecoder();
let buf = "";
let firstAt = 0;
let lastAt = 0;
let usage = null;
let chars = 0;
let chunks = 0;
let reasoningChars = 0;

for await (const part of res.body) {
  buf += decoder.decode(part, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).replace(/\r$/, "");
    buf = buf.slice(nl + 1);
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    if (ev.usage) usage = ev.usage;
    const delta = ev.choices?.[0]?.delta || {};
    const text = delta.content || "";
    const thinking = delta.reasoning_content || delta.reasoning || "";
    if (thinking) {
      // рассуждения тоже генерация: они входят в completion_tokens и в окно декода
      if (!firstAt) firstAt = performance.now();
      lastAt = performance.now();
      reasoningChars += thinking.length;
    }
    if (text) {
      if (!firstAt) firstAt = performance.now();
      lastAt = performance.now();
      chars += text.length;
      chunks += 1;
    }
  }
}

const finished = performance.now();
const usageTokens = usage?.completion_tokens ?? null;
const decodeSeconds = firstAt && lastAt > firstAt ? (lastAt - firstAt) / 1000 : null;
const tps = usageTokens && decodeSeconds ? usageTokens / decodeSeconds : null;

console.log(
  JSON.stringify(
    {
      model,
      http: res.status,
      ttft_s: firstAt ? +((firstAt - started) / 1000).toFixed(3) : null,
      e2e_s: +((finished - started) / 1000).toFixed(3),
      decode_window_s: decodeSeconds ? +decodeSeconds.toFixed(3) : null,
      completion_tokens: usageTokens,
      prompt_tokens: usage?.prompt_tokens ?? null,
      cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? null,
      decode_tps: tps ? +tps.toFixed(1) : null,
      content_chars: chars,
      reasoning_chars: reasoningChars,
      content_chunks: chunks,
      request_id: crypto.randomUUID().slice(0, 8),
    },
    null,
    2,
  ),
);
