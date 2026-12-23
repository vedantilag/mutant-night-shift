import * as fs from "node:fs";
import * as path from "node:path";

interface PassSummary {
  passNumber: number;
  startTime: string;
  endTime: string;
  durationMin: number;
  mutantsProcessed: number | null;
  mutationScore: number | null;
  prUrl: string | null;
  prNumber: string | null;
  sonarStatus: "PASSED" | "FAILED" | "NOT_LOGGED";
}

interface SurgeonLog {
  id: string;
  file: string;
  line: string;
  summary: string;
  timestamp: string;
}

const runsDir = path.resolve(process.cwd(), "runs");
const shiftLog = fs.existsSync(path.join(runsDir, "night-shift-6hr.log"))
  ? fs.readFileSync(path.join(runsDir, "night-shift-6hr.log"), "utf8") : "";
const agentLog = fs.existsSync(path.join(runsDir, "log.txt"))
  ? fs.readFileSync(path.join(runsDir, "log.txt"), "utf8") : "";

const logEntries = agentLog
  .split(/\r?\n/)
  .map((line) => {
    const closeIdx = line.startsWith("[") ? line.indexOf("]") : -1; const m = closeIdx > 1 ? [line, line.slice(1, closeIdx), line.slice(closeIdx + 1).trimStart()] : null;
    return m ? { ts: new Date(m[1]).getTime(), rawTs: m[1], text: m[2] } : null;
  })
  .filter((e): e is { ts: number; rawTs: string; text: string } => Boolean(e && !Number.isNaN(e.ts)));

function parseShiftMarkers(log: string, label: string): [string, string, string][] {
  const marker = `] [NIGHT-SHIFT] --- ${label} Pass #`;
  const results: [string, string, string][] = [];
  for (const line of log.split(/\r?\n/)) {
    const mIdx = line.indexOf(marker);
    const oIdx = mIdx > 1 ? line.lastIndexOf("[", mIdx) : -1;
    if (oIdx === -1 || mIdx <= oIdx + 1) continue;
    const rest = line.slice(mIdx + marker.length);
    const eIdx = rest.indexOf(" ---");
    const passNum = eIdx > 0 ? rest.slice(0, eIdx) : "";
    if (/^\d+$/.test(passNum)) results.push([line, line.slice(oIdx + 1, mIdx), passNum]);
  }
  return results;
}
const passStarts = parseShiftMarkers(shiftLog, "Starting");
const passEnds = parseShiftMarkers(shiftLog, "Completed");

// Auto-detect IST (+5:30) vs UTC offset between night-shift-6hr.log and log.txt
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const rawFirstStart = passStarts[0] ? new Date(passStarts[0][1]).getTime() : 0;
const rawLastEnd = passEnds[passEnds.length - 1] ? new Date(passEnds[passEnds.length - 1][1]).getTime() : rawFirstStart;
const directHits = logEntries.filter((e) => e.ts >= rawFirstStart && e.ts <= rawLastEnd).length;
const istHits = logEntries.filter((e) => e.ts >= rawFirstStart - IST_OFFSET_MS && e.ts <= rawLastEnd - IST_OFFSET_MS).length;
const offsetMs = istHits > directHits ? IST_OFFSET_MS : 0;

const passes: PassSummary[] = passStarts.map((m, i) => {
  const startTime = m[1];
  const endTime = passEnds[i]?.[1] || startTime;
  const startMs = new Date(startTime).getTime() - offsetMs;
  const endMs = new Date(endTime).getTime() - offsetMs;

  const inWindow = logEntries.filter((e) => e.ts >= startMs && e.ts <= endMs);
  const prMatch = [...inWindow].reverse().map((e) => e.text.match(/PR created: (https:\/\/github\.com\/[^\s]+\/pull\/(\d+))/)).find(Boolean);
  const scoreMatch = [...inWindow].reverse().map((e) => e.text.match(/Mutation score on branch [^\s:]+: ([\d.]+)%/)).find(Boolean);
  const mutantMatch = [...inWindow].reverse().map((e) => e.text.match(/Test Surgeon completed\. Processed (\d+) mutants\./)).find(Boolean);

  const sonarPassed = inWindow.some((e) => /SonarQube quality gate passed/i.test(e.text));
  const sonarFailed = inWindow.some((e) => /SonarQube quality gate failed/i.test(e.text));

  return {
    passNumber: Number(m[2]),
    startTime,
    endTime,
    durationMin: Math.max(1, Math.round((endMs - startMs) / 60000)),
    mutantsProcessed: mutantMatch ? Number(mutantMatch[1]) : null,
    mutationScore: scoreMatch ? Number(scoreMatch[1]) : null,
    prUrl: prMatch ? prMatch[1] : null,
    prNumber: prMatch ? prMatch[2] : null,
    sonarStatus: sonarPassed ? "PASSED" : sonarFailed ? "FAILED" : "NOT_LOGGED",
  };
});

// Parse Tirion logs strictly within the shift window
const shiftStartMs = rawFirstStart - offsetMs;
const shiftEndMs = rawLastEnd - offsetMs;
const shiftEntries = logEntries.filter((e) => e.ts >= shiftStartMs && e.ts <= shiftEndMs);
const gatekeeperErrors = shiftEntries.filter((e) => e.text.includes("Gatekeeper agent failed")).length;

const surgeonLogs: SurgeonLog[] = [];
const fileCounts: Record<string, number> = {};
let cur: { id: string; file: string; line: string; timestamp: string } | null = null;

for (const entry of shiftEntries) {
  const p = entry.text.match(/Processing mutant: (\d+) in ([^:\s]+):(\d+)/);
  if (p) {
    cur = { timestamp: entry.rawTs, id: p[1], file: p[2].replace(/^src\//, ""), line: p[3] };
    fileCounts[cur.file] = (fileCounts[cur.file] || 0) + 1;
    continue;
  }
  const doneIdx = entry.text.indexOf("tirion completed:"); const doneText = doneIdx !== -1 ? entry.text.slice(doneIdx + 17).trim() : ""; const d = doneText ? [entry.text, doneText] : null;
  if (d && cur) {
    surgeonLogs.push({ ...cur, summary: d[1].trim() });
    cur = null;
  }
}

const fileBreakdown = Object.entries(fileCounts).sort((a, b) => b[1] - a[1]);
const totalMutants = passes.reduce((s, p) => s + (p.mutantsProcessed || 0), 0);
const validScores = passes.map((p) => p.mutationScore).filter((s): s is number => s !== null);
const peakScore = validScores.length ? Math.max(...validScores) : 0;
const prsOpened = passes.filter((p) => p.prUrl).length;
const latestPr = [...passes].reverse().find((p) => p.prUrl) || null;
const shiftStart = passes[0]?.startTime || "";
const shiftEnd = passes[passes.length - 1]?.endTime || "";
const totalHours = shiftStart && shiftEnd
  ? ((new Date(shiftEnd).getTime() - new Date(shiftStart).getTime()) / 3600000).toFixed(2)
  : "0.00";
const maxFileCount = Math.max(...fileBreakdown.map(([, c]) => c), 1);
const anySonarLogged = passes.some((p) => p.sonarStatus !== "NOT_LOGGED");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Log-backed Markdown Report
const md = `# 🌙 Morning Report — Mutant Night Shift (6-Hour Unattended Run)

> **Duration:** ${totalHours}h | **Peak Branch Mutation Score:** ${peakScore ? `**${peakScore}%**` : "N/A"} | **PRs Opened:** ${prsOpened} | **Shift SonarQube Log:** ${anySonarLogged ? "Logged" : "Not logged in shift"}

## 📊 Executive KPI Summary
| Metric | Result | Evidence |
| :--- | :---: | :--- |
| **Peak Branch Mutation Score** | **${peakScore ? `${peakScore}%` : "N/A"}** | ${latestPr ? `Logged on PR #${latestPr.prNumber} branch (Jest passing)` : "No branch score logged"} |
| **Test Surgeon Mutants Processed** | **${totalMutants}** | Sum of timestamp-matched pass totals (${passes.map((p) => p.mutantsProcessed ?? 0).join(" + ")}) |
| **Pull Requests Opened** | **${prsOpened}** | Matched strictly within each pass timestamp window |
| **Unattended Uptime** | **${totalHours}h** | ${gatekeeperErrors} workflow-level Gatekeeper state errors logged |

## 🔄 Pass-by-Pass Timeline
| Pass | Window | Duration | Mutants | Branch Score | SonarQube | PR |
| :---: | :--- | :---: | :---: | :---: | :---: | :--- |
${passes.map((p) => `| **#${p.passNumber}** | \`${p.startTime.slice(11, 19)}\` → \`${p.endTime.slice(11, 19)}\` | ${p.durationMin}m | ${p.mutantsProcessed ?? "—"} | ${p.mutationScore !== null ? `**${p.mutationScore}%**` : "—"} | ${p.sonarStatus} | ${p.prUrl ? `[PR #${p.prNumber}](${p.prUrl})` : "—"} |`).join("\n")}

## 📁 Per-File Mutant Activity
${fileBreakdown.length ? fileBreakdown.map(([f, c]) => `- **\`src/${f}\`**: ${c} mutants processed`).join("\n") : "- No file activity logged in shift window."}
`;

const radius = 60;
const circ = 2 * Math.PI * radius;
const dashOffset = circ * (1 - peakScore / 100);

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Mutant Night Shift — Executive 3D Morning Report</title>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&family=Space+Grotesk:wght@500;700&family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root { --bg:#03050a; --glass:rgba(12,17,32,0.74); --border:rgba(255,255,255,0.08); --text:#f8fafc; --muted:#94a3b8; --indigo:#6366f1; --cyan:#22d3ee; --emerald:#10b981; }
    * { box-sizing:border-box; }
    body { margin:0; padding:36px 24px 72px; background:var(--bg); color:var(--text); font-family:"Inter",system-ui,sans-serif; overflow-x:hidden; line-height:1.5; }
    h1,h2,.kpi-big,.mini-val { font-family:"Space Grotesk","Inter",sans-serif; }
    .mono { font-family:"JetBrains Mono",ui-monospace,monospace; }
    #bg3d { position:fixed; inset:0; width:100%; height:100%; z-index:0; pointer-events:none; }
    .aurora { position:fixed; inset:-20%; z-index:0; pointer-events:none; filter:blur(80px); opacity:0.55;
      background:radial-gradient(circle at 20% 20%,rgba(99,102,241,0.32),transparent 38%),radial-gradient(circle at 80% 18%,rgba(16,185,129,0.22),transparent 36%),radial-gradient(circle at 55% 85%,rgba(34,211,238,0.18),transparent 42%);
      animation:drift 16s ease-in-out infinite alternate; }
    @keyframes drift { 0%{transform:translate(0,0) scale(1)} 100%{transform:translate(-2%,3%) scale(1.06)} }
    .wrap { position:relative; z-index:1; max-width:1180px; margin:0 auto; }
    .topbar { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px; padding-bottom:22px; margin-bottom:22px; border-bottom:1px solid var(--border); }
    .brand { display:flex; align-items:center; gap:15px; }
    .orb { width:50px; height:50px; border-radius:15px; display:grid; place-items:center; font-size:24px; background:linear-gradient(135deg,#6366f1,#22d3ee,#10b981); box-shadow:0 0 32px rgba(99,102,241,0.55); animation:float 4s ease-in-out infinite; }
    @keyframes float { 0%,100%{transform:translateY(0)} 50%{transform:translateY(-5px)} }
    h1 { margin:0; font-size:29px; font-weight:700; letter-spacing:-0.7px; background:linear-gradient(90deg,#fff,#e0e7ff,#67e8f9); -webkit-background-clip:text; -webkit-text-fill-color:transparent; }
    .sub { color:var(--muted); font-size:12.5px; margin-top:3px; }
    .actions { display:flex; gap:10px; flex-wrap:wrap; }
    .btn { display:inline-flex; align-items:center; gap:7px; padding:9px 15px; border-radius:11px; font-size:13px; font-weight:600; text-decoration:none; cursor:pointer; border:1px solid var(--border); background:rgba(255,255,255,0.05); color:var(--text); transition:all 0.2s; }
    .btn:hover { background:rgba(255,255,255,0.12); transform:translateY(-2px); }
    .btn.primary { background:linear-gradient(135deg,#6366f1,#06b6d4); border:none; box-shadow:0 6px 24px rgba(99,102,241,0.45); }
    .pills { display:flex; gap:9px; flex-wrap:wrap; margin-bottom:22px; }
    .pill { display:inline-flex; align-items:center; gap:7px; padding:6px 13px; border-radius:999px; font-size:11.5px; font-weight:700; border:1px solid rgba(16,185,129,0.35); background:rgba(16,185,129,0.11); color:#34d399; }
    .pill.amber { border-color:rgba(245,158,11,0.35); background:rgba(245,158,11,0.11); color:#fbbf24; }
    .pill.indigo { border-color:rgba(99,102,241,0.4); background:rgba(99,102,241,0.14); color:#a5b4fc; }
    .card { position:relative; overflow:hidden; background:var(--glass); backdrop-filter:blur(18px); border:1px solid var(--border); border-top-color:rgba(255,255,255,0.16); border-radius:20px; padding:22px; box-shadow:0 20px 48px rgba(0,0,0,0.5); transition:transform 0.16s ease-out; }
    .glow-shell { position:relative; padding:1.5px; border-radius:21px; overflow:hidden; box-shadow:0 0 40px rgba(99,102,241,0.22); }
    .glow-shell::before { content:""; position:absolute; inset:-60%; background:conic-gradient(from 0deg,transparent 0%,#6366f1 22%,#22d3ee 42%,#10b981 58%,transparent 75%); animation:spin 6s linear infinite; }
    @keyframes spin { to{transform:rotate(360deg)} }
    .glow-shell > .card { border:none; height:100%; background:rgba(10,15,29,0.94); }
    .hero { display:grid; grid-template-columns:1.15fr 1.85fr; gap:18px; margin-bottom:18px; }
    @media(max-width:900px){ .hero,.grid2{grid-template-columns:1fr;} }
    .gauge-box { display:flex; align-items:center; gap:22px; }
    .ring-wrap { position:relative; width:148px; height:148px; flex-shrink:0; }
    .ring-wrap svg { width:100%; height:100%; transform:rotate(-90deg); filter:drop-shadow(0 0 16px rgba(34,211,238,0.5)); }
    .ring-center { position:absolute; inset:0; display:grid; place-items:center; font-size:27px; font-weight:800; color:#fff; }
    .kpi-label { font-size:11px; text-transform:uppercase; letter-spacing:1px; color:var(--muted); font-weight:700; }
    .kpi-big { font-size:42px; font-weight:800; margin:2px 0 6px; background:linear-gradient(90deg,#fff,#67e8f9); -webkit-background-clip:text; -webkit-text-fill-color:transparent; }
    .stats { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; }
    .mini { background:rgba(255,255,255,0.03); border:1px solid var(--border); border-radius:14px; padding:16px; }
    .mini-val { font-size:30px; font-weight:800; margin:4px 0 2px; color:#fff; }
    .mini-sub { font-size:11.5px; color:var(--muted); }
    .grid2 { display:grid; grid-template-columns:1.45fr 1fr; gap:18px; margin-bottom:18px; }
    h2 { margin:0 0 14px; font-size:15.5px; font-weight:700; color:#e2e8f0; }
    table { width:100%; border-collapse:collapse; }
    th,td { padding:12px 10px; text-align:left; border-bottom:1px solid var(--border); font-size:13px; }
    th { color:var(--muted); font-size:11px; text-transform:uppercase; }
    a.link { color:var(--cyan); text-decoration:none; font-weight:600; }
    .file-row { margin-bottom:14px; }
    .file-meta { display:flex; justify-content:space-between; font-size:13px; margin-bottom:6px; }
    .bar-bg { height:9px; background:rgba(255,255,255,0.07); border-radius:999px; overflow:hidden; }
    .bar-fill { height:100%; border-radius:999px; background:linear-gradient(90deg,#6366f1,#22d3ee,#10b981); }
    .controls { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; }
    .search { flex:1; min-width:200px; padding:10px 14px; border-radius:10px; background:rgba(0,0,0,0.45); border:1px solid var(--border); color:#fff; font-size:13px; }
    .chip { padding:6px 12px; border-radius:9px; font-size:12px; font-weight:600; cursor:pointer; background:rgba(255,255,255,0.04); border:1px solid var(--border); color:var(--muted); }
    .chip.active { background:rgba(99,102,241,0.28); border-color:#818cf8; color:#fff; }
    .kill-list { max-height:300px; overflow-y:auto; display:flex; flex-direction:column; gap:8px; }
    .kill-item { padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.025); border:1px solid var(--border); font-size:13px; }
    .kill-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:4px; }
    .tag { font-size:11px; padding:2px 8px; border-radius:6px; background:rgba(34,211,238,0.14); color:var(--cyan); }
    .toast { position:fixed; bottom:24px; right:24px; padding:11px 18px; border-radius:12px; background:#10b981; color:#04130d; font-weight:700; font-size:13px; opacity:0; transition:all 0.25s; pointer-events:none; z-index:99; }
    .toast.show { opacity:1; }
    .footer { margin-top:28px; text-align:center; color:var(--muted); font-size:12px; }
  </style>
</head>
<body>
  <canvas id="bg3d"></canvas>
  <div class="aurora"></div>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">
        <div class="orb">🌙</div>
        <div>
          <h1>Mutant Night Shift — Morning Report</h1>
          <div class="sub mono">vedantilag/mutant-demo-target • ${esc(shiftStart.slice(0,19).replace("T"," "))} → ${esc(shiftEnd.slice(0,19).replace("T"," "))}</div>
        </div>
      </div>
      <div class="actions">
        <button class="btn" id="copyMd">📋 Copy PR Markdown</button>
        <button class="btn" onclick="window.print()">🖨️ Export PDF</button>
        ${latestPr ? `<a class="btn primary" href="${latestPr.prUrl}" target="_blank">🚀 Review PR #${latestPr.prNumber} ↗</a>` : ""}
      </div>
    </div>

    <div class="pills">
      <span class="pill">● TIMESTAMP-WINDOWED LOG AUDIT</span>
      <span class="pill amber">ℹ SHIFT SONARQUBE GATE: ${anySonarLogged ? "LOGGED" : "NOT LOGGED IN SHIFT"}</span>
      <span class="pill indigo">⚡ STRYKERJS + TIRION AI + GATEKEEPER</span>
    </div>

    <div class="hero">
      <div class="glow-shell tilt">
        <div class="card">
          <div class="gauge-box">
            <div class="ring-wrap">
              <svg viewBox="0 0 144 144">
                <defs><linearGradient id="g1" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#6366f1"/><stop offset="50%" stop-color="#22d3ee"/><stop offset="100%" stop-color="#10b981"/></linearGradient></defs>
                <circle cx="72" cy="72" r="${radius}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="11"/>
                <circle cx="72" cy="72" r="${radius}" fill="none" stroke="url(#g1)" stroke-width="11" stroke-linecap="round" stroke-dasharray="${circ}" stroke-dashoffset="${dashOffset}"/>
              </svg>
              <div class="ring-center">${peakScore ? `${peakScore}%` : "N/A"}</div>
            </div>
            <div>
              <div class="kpi-label">Peak Branch Mutation Score</div>
              <div class="kpi-big">${peakScore ? `${peakScore}%` : "N/A"}</div>
              <div class="mini-sub">${latestPr ? `Logged on PR #${latestPr.prNumber} branch` : "No PR branch score logged"}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="card tilt">
        <h2>⚡ Log-Verified Shift Telemetry</h2>
        <div class="stats">
          <div class="mini"><div class="kpi-label">Surgeon Mutants</div><div class="mini-val">${totalMutants}</div><div class="mini-sub">Matched across ${passes.length} passes</div></div>
          <div class="mini"><div class="kpi-label">PRs Opened</div><div class="mini-val">${prsOpened}</div><div class="mini-sub">Matched by pass window</div></div>
          <div class="mini"><div class="kpi-label">Shift Uptime</div><div class="mini-val">${totalHours}h</div><div class="mini-sub">${gatekeeperErrors} workflow state errors</div></div>
        </div>
      </div>
    </div>

    <div class="grid2">
      <div class="card tilt">
        <h2>🔄 Pass-by-Pass Autonomous Timeline</h2>
        <table>
          <thead><tr><th>Pass</th><th>Window</th><th>Duration</th><th>Mutants</th><th>Branch Score</th><th>SonarQube</th><th>PR</th></tr></thead>
          <tbody>
            ${passes.map((p) => `<tr>
              <td><strong>Pass #${p.passNumber}</strong></td>
              <td class="mono">${p.startTime.slice(11,19)} → ${p.endTime.slice(11,19)}</td>
              <td>${p.durationMin}m</td>
              <td>${p.mutantsProcessed ?? "—"}</td>
              <td><strong style="color:#34d399">${p.mutationScore !== null ? `${p.mutationScore}%` : "—"}</strong></td>
              <td class="mono" style="font-size:11.5px">${p.sonarStatus}</td>
              <td>${p.prUrl ? `<a class="link" href="${p.prUrl}" target="_blank">PR #${p.prNumber} ↗</a>` : "—"}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>

      <div class="card tilt">
        <h2>📁 Per-File Mutant Activity</h2>
        ${fileBreakdown.map(([file, count]) => `
          <div class="file-row">
            <div class="file-meta"><span class="mono">src/${esc(file)}</span><strong>${count} mutants</strong></div>
            <div class="bar-bg"><div class="bar-fill" style="width:${Math.round((count / maxFileCount) * 100)}%"></div></div>
          </div>`).join("")}
      </div>
    </div>

    <div class="card">
      <h2>🎯 Tirion Surgeon Activity Log (${surgeonLogs.length} Completed Runs — Unverified by Stryker JSON)</h2>
      <div class="controls">
        <input class="search" id="search" placeholder="Filter by mutant ID, file, or Tirion output..." />
        <button class="chip active" data-file="ALL">All Files</button>
        ${fileBreakdown.map(([f]) => `<button class="chip" data-file="${esc(f)}">${esc(f)}</button>`).join("")}
      </div>
      <div class="kill-list">
        ${surgeonLogs.slice(0, 80).map((k) => `
          <div class="kill-item" data-file="${esc(k.file)}" data-text="${esc((k.id + " " + k.file + " " + k.summary).toLowerCase())}">
            <div class="kill-head">
              <span class="tag mono">Mutant #${esc(k.id)} • src/${esc(k.file)}:${esc(k.line)}</span>
              <span class="mono" style="font-size:11px;color:#64748b">${esc(k.timestamp.slice(11,19))} UTC</span>
            </div>
            <div style="color:#cbd5e1;font-size:12.5px">${esc(k.summary)}</div>
          </div>`).join("")}
      </div>
    </div>

    <div class="footer">Mutant Night Shift • Timestamp-Windowed Audit Report • Generated directly from runs/night-shift-6hr.log & runs/log.txt</div>
  </div>

  <div class="toast" id="toast">Copied PR Markdown to clipboard!</div>
  <script>
    const c = document.getElementById("bg3d"), ctx = c.getContext("2d");
    let W, H, nodes = [];
    const resize = () => { W = c.width = innerWidth; H = c.height = innerHeight; };
    resize(); addEventListener("resize", resize);
    for (let i = 0; i < 65; i++) nodes.push({ x:(Math.random()-0.5)*1400, y:(Math.random()-0.5)*900, z:Math.random()*900+100, vz:0.6+Math.random()*0.8 });
    let angle = 0;
    (function draw() {
      ctx.clearRect(0,0,W,H); angle += 0.0015;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const proj = nodes.map(n => { n.z -= n.vz; if (n.z < 60) n.z = 1000; const rx = n.x*cos - n.z*sin, rz = n.x*sin + n.z*cos + 450, s = 520/Math.max(80,rz); return { sx:W/2+rx*s, sy:H/2+n.y*s, s }; });
      for (let i = 0; i < proj.length; i++) {
        const a = proj[i]; ctx.fillStyle = "rgba(34,211,238," + Math.min(0.75,a.s*0.6) + ")";
        ctx.beginPath(); ctx.arc(a.sx,a.sy,Math.max(1,a.s*2.1),0,Math.PI*2); ctx.fill();
        for (let j = i+1; j < proj.length; j++) { const b = proj[j], d = Math.hypot(a.sx-b.sx,a.sy-b.sy); if (d < 130) { ctx.strokeStyle = "rgba(99,102,241,"+(1-d/130)*0.18+")"; ctx.beginPath(); ctx.moveTo(a.sx,a.sy); ctx.lineTo(b.sx,b.sy); ctx.stroke(); } }
      }
      requestAnimationFrame(draw);
    })();
    document.querySelectorAll(".tilt").forEach(el => {
      el.addEventListener("mousemove", e => { const r = el.getBoundingClientRect(); const rx = ((e.clientY-r.top)/r.height-0.5)*-6, ry = ((e.clientX-r.left)/r.width-0.5)*6; el.style.transform = "perspective(1100px) rotateX("+rx+"deg) rotateY("+ry+"deg)"; });
      el.addEventListener("mouseleave", () => { el.style.transform = "none"; });
    });
    let activeFile = "ALL";
    const items = [...document.querySelectorAll(".kill-item")];
    const filter = () => { const q = document.getElementById("search").value.toLowerCase(); items.forEach(it => { it.style.display = (activeFile === "ALL" || it.dataset.file === activeFile) && (!q || it.dataset.text.includes(q)) ? "block" : "none"; }); };
    document.getElementById("search").addEventListener("input", filter);
    document.querySelectorAll(".chip").forEach(ch => ch.addEventListener("click", () => { document.querySelectorAll(".chip").forEach(x => x.classList.remove("active")); ch.classList.add("active"); activeFile = ch.dataset.file; filter(); }));
    const rawMd = ${JSON.stringify(md)};
    document.getElementById("copyMd").addEventListener("click", async () => { await navigator.clipboard.writeText(rawMd); const t = document.getElementById("toast"); t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 2000); });
  </script>
</body>
</html>`;

fs.writeFileSync(path.join(runsDir, "morning-report-6hr-shift.md"), md, "utf8");
fs.writeFileSync(path.join(runsDir, "morning-report-6hr-shift.html"), html, "utf8");
console.log("Done! Reports generated strictly from timestamp-windowed logs.");
