import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentState } from "./BaseAgent";

export interface MutationMetrics {
  beforeScore: number;
  afterScore: number;
  improvement: number;
  totalMutants: number;
  killed: number;
  survived: number;
}

export interface AgentStats {
  agentId: string;
  startTime: string;
  endTime: string;
  operations: number;
  failures: number;
}

export interface MorningReport {
  shiftId: string;
  startTime: string;
  endTime: string;
  targetRepo: string;
  mutationMetrics: MutationMetrics;
  agentStats: AgentStats[];
  prsOpened: number;
  skippedBlockers: string[];
  crashResumes: { timestamp: string; resumedFrom: string }[];
  summary: string;
}

/**
 * Generate and save Morning Report in both Markdown and HTML format.
 */
export class MorningReportGenerator {
  private readonly report: MorningReport;

  constructor(report: MorningReport) {
    this.report = report;
  }

  /**
   * Generate Markdown report content.
   */
  toMarkdown(): string {
    const lines: string[] = [];

    lines.push(`# Morning Report: Mutant Night Shift`);
    lines.push("");
    lines.push(`**Shift ID:** ${this.report.shiftId}`);
    lines.push(`**Date:** ${this.report.endTime}`);
    lines.push(`**Target Repo:** ${this.report.targetRepo}`);
    lines.push("");

    lines.push("## Mutation Coverage");
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("|--------|-------|");
    lines.push(`| Before Score | ${this.report.mutationMetrics.beforeScore}% |`);
    lines.push(`| After Score | ${this.report.mutationMetrics.afterScore}% |`);
    lines.push(`| Improvement | ${this.report.mutationMetrics.improvement}% |`);
    lines.push(`| Total Mutants | ${this.report.mutationMetrics.totalMutants} |`);
    lines.push(`| Killed | ${this.report.mutationMetrics.killed} |`);
    lines.push(`| Survived | ${this.report.mutationMetrics.survived} |`);
    lines.push("");

    lines.push("## Agent Performance");
    lines.push("");
    for (const agent of this.report.agentStats) {
      lines.push(`### ${agent.agentId}`);
      lines.push(`- Started: ${agent.startTime}`);
      lines.push(`- Ended: ${agent.endTime}`);
      lines.push(`- Operations: ${agent.operations}`);
      lines.push(`- Failures: ${agent.failures}`);
      lines.push("");
    }

    lines.push("## Pull Requests");
    lines.push(`**Opened:** ${this.report.prsOpened}`);
    lines.push("");

    if (this.report.skippedBlockers.length > 0) {
      lines.push("## Skipped Blockers");
      for (const blocker of this.report.skippedBlockers) {
        lines.push(`- ${blocker}`);
      }
      lines.push("");
    }

    if (this.report.crashResumes.length > 0) {
      lines.push("## Crash Resumes");
      for (const resume of this.report.crashResumes) {
        lines.push(`- Resumed at ${resume.timestamp} from ${resume.resumedFrom}`);
      }
      lines.push("");
    }

    lines.push("## Summary");
    lines.push(this.report.summary);

    return lines.join("\n");
  }

  /**
   * Generate HTML report content.
   */
  toHTML(): string {
    const styles = `
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 20px; background: #f5f5f5; }
      .container { max-width: 900px; margin: 0 auto; background: white; padding: 30px; border-radius: 8px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
      h1 { color: #333; border-bottom: 2px solid #4f46e5; padding-bottom: 10px; }
      h2 { color: #4f46e5; margin-top: 25px; }
      table { width: 100%; border-collapse: collapse; margin: 15px 0; background: white; }
      th, td { padding: 12px; text-align: left; border-bottom: 1px solid #eee; }
      th { background: #f8f9fa; font-weight: 600; }
      tr:hover { background: #f5f5f5; }
      .metric { font-weight: bold; color: #4f46e5; }
      .good { color: #10b981; }
      .bad { color: #ef4444; }
      .section { margin: 20px 0; }
      .section h3 { color: #333; border-left: 4px solid #4f46e5; padding-left: 10px; }
      ul { padding-left: 20px; }
      .status { display: inline-block; padding: 4px 10px; border-radius: 12px; font-size: 12px; font-weight: 600; }
      .status.opened { background: #d1fae5; color: #059669; }
      .status.blocked { background: #fee2e2; color: #dc2626; }
    `;

    const html = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Mutant Night Shift - Morning Report</title>
        <style>${styles}</style>
      </head>
      <body>
        <div class="container">
          <h1>Morning Report: Mutant Night Shift</h1>

          <div class="section">
            <p><strong>Shift ID:</strong> ${this.report.shiftId}</p>
            <p><strong>Date:</strong> ${this.report.endTime}</p>
            <p><strong>Target Repo:</strong> ${this.report.targetRepo}</p>
          </div>

          <h2>Mutation Coverage</h2>
          <table>
            <tr>
              <th>Metric</th>
              <th>Value</th>
              <th>Status</th>
            </tr>
            <tr>
              <td>Before Score</td>
              <td class="metric">${this.report.mutationMetrics.beforeScore}%</td>
              <td><span class="status ${this.report.mutationMetrics.beforeScore < 50 ? "blocked" : "good"}">${this.report.mutationMetrics.beforeScore < 50 ? "Needs Attention" : "Good"}</span></td>
            </tr>
            <tr>
              <td>After Score</td>
              <td class="metric">${this.report.mutationMetrics.afterScore}%</td>
              <td><span class="status ${this.report.mutationMetrics.afterScore >= 90 ? "good" : this.report.mutationMetrics.afterScore >= 70 ? "good" : "blocked"}">${this.report.mutationMetrics.afterScore >= 90 ? "Excellent" : this.report.mutationMetrics.afterScore >= 70 ? "Good" : "Needs Attention"}</span></td>
            </tr>
            <tr>
              <td>Improvement</td>
              <td class="metric">${this.report.mutationMetrics.improvement}%</td>
              <td><span class="status good">${this.report.mutationMetrics.improvement > 0 ? "Positive" : "None"}</span></td>
            </tr>
            <tr>
              <td>Total Mutants</td>
              <td class="metric">${this.report.mutationMetrics.totalMutants}</td>
              <td><span class="status">${this.report.mutationMetrics.totalMutants} tests</span></td>
            </tr>
            <tr>
              <td>Killed</td>
              <td class="metric good">${this.report.mutationMetrics.killed}</td>
              <td><span class="status good">${this.report.mutationMetrics.killed} passed</span></td>
            </tr>
            <tr>
              <td>Survived</td>
              <td class="metric ${this.report.mutationMetrics.survived > 0 ? "bad" : "good"}">${this.report.mutationMetrics.survived}</td>
              <td><span class="status ${this.report.mutationMetrics.survived === 0 ? "good" : "blocked"}">${this.report.mutationMetrics.survived === 0 ? "None" : "Review Needed"}</span></td>
            </tr>
          </table>

          <h2>Agent Performance</h2>
          ${this.report.agentStats.map((agent) => `
            <div class="section">
              <h3>${agent.agentId}</h3>
              <table>
                <tr><td><strong>Started</strong></td><td>${agent.startTime}</td></tr>
                <tr><td><strong>Ended</strong></td><td>${agent.endTime}</td></tr>
                <tr><td><strong>Operations</strong></td><td>${agent.operations}</td></tr>
                <tr><td><strong>Failures</strong></td><td>${agent.failures}</td></tr>
              </table>
            </div>
          `).join("")}

          <h2>Pull Requests</h2>
          <p><span class="status ${this.report.prsOpened > 0 ? "good" : "blocked"} opened">${this.report.prsOpened} opened${this.report.prsOpened === 0 ? " (none this shift)" : ""}</span></p>

          ${this.report.skippedBlockers.length > 0 ? `
            <h2>Skipped Blockers</h2>
            <ul>
              ${this.report.skippedBlockers.map((b) => `<li>${b}</li>`).join("")}
            </ul>
          ` : ""}

          ${this.report.crashResumes.length > 0 ? `
            <h2>Crash Resumes</h2>
            <ul>
              ${this.report.crashResumes.map((r) => `<li>Resumed at ${r.timestamp} from ${r.resumedFrom}</li>`).join("")}
            </ul>
          ` : ""}

          <h2>Summary</h2>
          <p>${this.report.summary}</p>
        </div>
      </body>
      </html>
    `;

    return html.trim();
  }

  /**
   * Save reports to the runs directory.
   */
  saveReports(): void {
    const { shiftId } = this.report;
    const workdir = this.report.targetRepo.includes("/") ? path.dirname(this.report.targetRepo) : process.cwd();

    const mdPath = path.join(workdir, "runs", `morning-report-${shiftId}.md`);
    const htmlPath = path.join(workdir, "runs", `morning-report-${shiftId}.html`);

    fs.writeFileSync(mdPath, this.toMarkdown(), "utf8");
    fs.writeFileSync(htmlPath, this.toHTML(), "utf8");

    console.log(`Reports saved to:`);
    console.log(`  - ${mdPath}`);
    console.log(`  - ${htmlPath}`);
  }
}
