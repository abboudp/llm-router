// Multi-turn chat scenario: each iteration is one conversation of TURNS turns
// through /v1/chat, so per-session latency patterns (e.g. "turn 3 is slow") show up.
import http from "k6/http";
import { check } from "k6";
import { Trend } from "k6/metrics";

const BASE = __ENV.BASE_URL || "http://localhost:8000";
const TURNS = 6;
const JSON_HEADERS = { headers: { "Content-Type": "application/json" } };

const turnTrends = Array.from({ length: TURNS }, (_, i) => new Trend(`chat_turn_${i + 1}`, true));
const chatTurn = new Trend("chat_turn", true);

export const options = {
  scenarios: {
    sessions: {
      executor: "constant-arrival-rate",
      rate: 5,
      timeUnit: "1s",
      duration: "60s",
      preAllocatedVUs: 150,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
  },
  summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
};

export default function () {
  const conv = http.post(`${BASE}/v1/conversations`, "{}", JSON_HEADERS);
  const id = conv.json("id");
  for (let turn = 0; turn < TURNS; turn++) {
    const res = http.post(
      `${BASE}/v1/chat`,
      JSON.stringify({ conversation_id: id, message: `turn ${turn + 1}: tell me more` }),
      JSON_HEADERS
    );
    check(res, { "chat 200": (r) => r.status === 200 });
    chatTurn.add(res.timings.duration);
    turnTrends[turn].add(res.timings.duration);
  }
}

export function handleSummary(data) {
  const m = data.metrics;
  const ms = (v) => `${v.toFixed(0)} ms`.padStart(8);
  const err = m.http_req_failed.values.rate;
  let out = `\n=== chat bench summary (60s @ 5 sessions/s x ${TURNS} turns) ===\n`;
  const t = m.chat_turn.values;
  out += `  all turns    p50 ${ms(t["p(50)"])}  p95 ${ms(t["p(95)"])}  p99 ${ms(t["p(99)"])}\n`;
  for (let i = 1; i <= TURNS; i++) {
    const v = m[`chat_turn_${i}`].values;
    out += `  turn ${i}       p50 ${ms(v["p(50)"])}  p95 ${ms(v["p(95)"])}  p99 ${ms(v["p(99)"])}\n`;
  }
  out += `  error rate   ${(err * 100).toFixed(2)} %\n`;
  return { stdout: out };
}
