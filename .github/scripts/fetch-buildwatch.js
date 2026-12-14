// Fetches BuildWatch (buildwatch.online) and writes buildwatch-status.json
const fs = require("fs");
const vm = require("vm");

const BASE = "https://buildwatch.online/";
const headers = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  "Accept": "text/html,application/javascript,*/*"
};

async function get(url) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

(async () => {
  const html = await get(BASE);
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
    nvidia: vendorLead("nvidia"),
    amd: vendorLead("amd")
  };

  console.log(JSON.stringify(payload, null, 2));
  fs.writeFileSync("buildwatch-status.json", JSON.stringify(payload, null, 2) + "\n");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
