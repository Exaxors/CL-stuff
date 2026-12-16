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

// Parse a builds file: plain JSON or a JS file that sets window.BUILDWATCH_DATA
function parseData(text) {
  try {
    const json = JSON.parse(text);
    const d = Array.isArray(json) ? { projects: json } : json;
    if (d && Array.isArray(d.projects) && d.projects.length) return d;
  } catch (_) { /* not JSON, try as JS */ }
  try {
    const sandbox = { window: {} };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(text, sandbox, { timeout: 2000 });
    const d = sandbox.window.BUILDWATCH_DATA || sandbox.BUILDWATCH_DATA;
    if (d && Array.isArray(d.projects) && d.projects.length) return d;
  } catch (_) { /* not usable */ }
  return null;
}

// Try one host route (pinned DoH IP or system DNS): read the HTML, then every
// candidate data file (script srcs that look like data first, then known paths)
async function loadFrom(ip, label, diag) {
  let html;
  try {
    html = await httpsGet(BASE, ip);
  } catch (err) {
    diag.push(`[${label}] HTML failed: ${err.message}`);
    return { data: null, reachable: false };
  }
  const srcs = [...html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/gi)].map((m) => m[1]);
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [])[1] || "(no title)";
  diag.push(`[${label}] HTML ${html.length} bytes, title "${title.trim()}", scripts: ${srcs.join(", ") || "(none)"}`);

  // Inline data in the HTML itself
  const inline = parseData((html.match(/window\.BUILDWATCH_DATA\s*=[\s\S]*?<\/script>/i) || [""])[0].replace(/<\/script>$/i, ""));
  if (inline) return { data: inline, reachable: true, from: `${label} inline` };

  const local = srcs.filter((u) => !/^https?:/i.test(u) || u.includes("buildwatch.online"));
  const candidates = [
    ...local.filter((u) => /build|data/i.test(u)),
    "builds.js", "builds.json", "data/builds.json", "api/builds",
    ...local.filter((u) => !/build|data/i.test(u))
  ];
  for (const c of [...new Set(candidates)]) {
    const url = new URL(c, BASE).toString();
    try {
      const data = parseData(await httpsGet(url, ip));
      if (data) return { data, reachable: true, from: `${label} ${url}` };
    } catch (_) { /* next candidate */ }
  }
  diag.push(`[${label}] no BUILDWATCH_DATA in: ${[...new Set(candidates)].join(", ")}`);
  diag.push(`[${label}] HTML start: ${html.slice(0, 300).replace(/\s+/g, " ")}`);
  return { data: null, reachable: true };
}

(async () => {
  const diag = [];
  const ip = await dohLookup(new URL(BASE).hostname);
  console.log(`DoH ${new URL(BASE).hostname} -> ${ip || "(none)"}`);

  // Pinned IP first (dodges stale runner DNS), then system DNS (in case the site moved)
  const routes = ip ? [[ip, "doh " + ip], [null, "system dns"]] : [[null, "system dns"]];
  let result = { data: null, reachable: false };
  let anyReachable = false;
  for (const [routeIp, label] of routes) {
    result = await loadFrom(routeIp, label, diag);
    anyReachable = anyReachable || result.reachable;
    if (result.data) break;
  }

  if (!result.data) {
    diag.forEach((l) => console.log(l));
    if (!anyReachable) {
      // Site unreachable: keep the last snapshot and exit cleanly, next run retries
      console.log("::warning::BuildWatch unreachable - keeping last snapshot");
      return;
    }
    // Reachable but no data: BuildWatch changed its structure -> fail on purpose (see log above)
    throw new Error("BuildWatch reachable but no build data found (structure changed?)");
  }
  console.log(`Data from: ${result.from}`);
  const data = result.data;
  const projects = data.projects;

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
    finished: num(top.score) >= 100 || /finish|complete/i.test(String(top.status || "")),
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
