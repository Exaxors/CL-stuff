// Fetches BuildWatch (buildwatch.online) and writes buildwatch-status.json
const fs = require("fs");
const vm = require("vm");
const https = require("https");

const BASE = "https://buildwatch.online/";
const headers = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  "Accept": "text/html,application/javascript,*/*"
};

// Resolve via DNS-over-HTTPS (Google, then Cloudflare). The runner's own DNS
// sometimes hands out a stale/parked IP for buildwatch.online (ECONNREFUSED).
async function dohLookup(host) {
  const resolvers = [
    `https://dns.google/resolve?name=${host}&type=A`,
    `https://cloudflare-dns.com/dns-query?name=${host}&type=A`
  ];
  for (const url of resolvers) {
    try {
      const res = await fetch(url, { headers: { Accept: "application/dns-json" } });
      if (!res.ok) continue;
      const json = await res.json();
      const ip = (json.Answer || []).filter((a) => a.type === 1).map((a) => a.data)[0];
      if (ip) return ip;
    } catch (_) { /* try next resolver */ }
  }
  return null;
}

function httpsGet(url, ip) {
  return new Promise((resolve, reject) => {
    const opts = { headers };
    if (ip) opts.lookup = (_h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4));
    https.get(url, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpsGet(new URL(res.headers.location, url).toString(), ip));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(body));
    }).on("error", reject).setTimeout(20000, function () { this.destroy(new Error(`Timeout for ${url}`)); });
  });
}

let pinnedIp;
async function get(url) {
  if (pinnedIp === undefined) {
    pinnedIp = await dohLookup(new URL(url).hostname);
    console.log(`DoH ${new URL(url).hostname} -> ${pinnedIp || "(none, using system DNS)"}`);
  }
  try {
    return await httpsGet(url, pinnedIp);
  } catch (err) {
    if (!pinnedIp) throw err;
    console.warn(`Pinned IP failed (${err.message}), retrying with system DNS`);
    return httpsGet(url, null);
  }
}

(async () => {
  let html;
  try {
    html = await get(BASE);
  } catch (err) {
    // Site unreachable (DNS/connection/HTTP error): keep the last snapshot and exit cleanly.
    // Next run retries automatically, so it picks up again once BuildWatch is back online.
    console.log(`::warning::BuildWatch unreachable (${err.message}) - keeping last snapshot`);
    return;
  }
  const m = html.match(/src=["']([^"']*builds\.js[^"']*)["']/i);
  if (!m) throw new Error("builds.js not found in BuildWatch HTML");

  const js = await get(new URL(m[1], BASE).toString());
  const sandbox = { window: {} };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { timeout: 2000 });

  const data = sandbox.window.BUILDWATCH_DATA || sandbox.BUILDWATCH_DATA;
  const projects = data && Array.isArray(data.projects) ? data.projects : [];
  if (!projects.length) throw new Error("BUILDWATCH_DATA.projects empty / missing");

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const statusOf = (p) => (p.comingSoon ? "Coming Soon" : String(p.status || "").trim() || null);

  // Overall #1: highest score, including coming-soon / estimated builds
  const ranked = projects
    .filter((p) => num(p.score) !== null)
    .sort((a, b) => num(b.score) - num(a.score));
  const top = ranked[0];

  // Vendor leads: verified, released builds only (stable sort keeps BuildWatch order on ties)
  const vendorLead = (vendor) => {
    const list = projects
      .filter((p) => p.verified === true && !p.comingSoon)
      .filter((p) => [].concat(p.vendor || []).join(",").toLowerCase().split(/[\s,/]+/).includes(vendor))
      .map((p) => ({ p, score: num(p.vendorScores && p.vendorScores[vendor]) ?? num(p.score) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => b.score - a.score);
    const best = list[0];
    return best ? { name: best.p.name, score: best.score, status: statusOf(best.p) } : null;
  };

  const payload = {
    updatedAt: new Date().toISOString(),
    sourceUpdated: data.updated || null,
    leader: top.name,
    score: num(top.score),
    status: statusOf(top),
    verified: top.verified === true,
    finished: num(top.score) >= 100,
    comingSoon: projects.filter((p) => p.comingSoon).map((p) => p.name),
    nvidia: vendorLead("nvidia"),
    amd: vendorLead("amd")
  };

  console.log(JSON.stringify(payload, null, 2));
  fs.writeFileSync("buildwatch-status.json", JSON.stringify(payload, null, 2) + "\n");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
