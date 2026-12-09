// Closed-loop load: C workers on keep-alive sockets, weighted route mix from the
// Platformatic k6 script. Usage: node load.mjs <base> <concurrency> <seconds> [route]
import http from "node:http";
const [base, cArg = "50", sArg = "20", only] = process.argv.slice(2);
const C = +cArg,
  D = +sArg * 1000;
const agent = new http.Agent({ keepAlive: true, maxSockets: C });
const Q = ["pikachu", "charizard", "dragon", "rare", "ex", "magic", "yugioh"];
const G = ["pokemon", "magic", "yugioh", "digimon", "onepiece"];
const S = ["scarlet-violet", "paldea-evolved", "murders-at-karlov-manor", "phantom-nightmare"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const routes = {
  home: () => "/",
  search: () => `/search?q=${pick(Q)}&page=${1 + Math.floor(Math.random() * 5)}`,
  card: () =>
    `/cards/${pick(G)}-set-${String(1 + Math.floor(Math.random() * 10)).padStart(2, "0")}-${String(1 + Math.floor(Math.random() * 200)).padStart(3, "0")}`,
  game: () => `/games/${pick(G)}`,
  games: () => "/games",
  sellers: () => "/sellers",
  set: () => `/sets/${pick(S)}?page=${1 + Math.floor(Math.random() * 3)}`,
};
function next() {
  if (only) return [only, routes[only]()];
  const r = Math.random();
  const k =
    r < 0.2
      ? "home"
      : r < 0.45
        ? "search"
        : r < 0.65
          ? "card"
          : r < 0.8
            ? "game"
            : r < 0.9
              ? "games"
              : r < 0.95
                ? "sellers"
                : "set";
  return [k, routes[k]()];
}
const lat = [],
  status = {};
let bytes = 0;
function req(path) {
  return new Promise((res) => {
    const t = performance.now();
    http
      .get(base + path, { agent, headers: { "accept-encoding": "identity" } }, (r) => {
        r.on("data", (c) => (bytes += c.length));
        r.on("end", () => {
          status[r.statusCode] = (status[r.statusCode] || 0) + 1;
          res(performance.now() - t);
        });
      })
      .on("error", () => {
        status.err = (status.err || 0) + 1;
        res(performance.now() - t);
      });
  });
}
const end = performance.now() + D;
await Promise.all(
  Array.from({ length: C }, async () => {
    while (performance.now() < end) {
      const [, p] = next();
      lat.push(await req(p));
    }
  }),
);
lat.sort((a, b) => a - b);
const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))].toFixed(1);
console.log(
  JSON.stringify({
    rps: +(lat.length / (D / 1000)).toFixed(1),
    p50: q(0.5),
    p90: q(0.9),
    p99: q(0.99),
    max: lat.at(-1).toFixed(1),
    status,
    avgKB: +(bytes / lat.length / 1024).toFixed(1),
  }),
);
agent.destroy();
