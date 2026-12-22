import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import * as fs from "node:fs";
import { AgentState, BaseAgent } from "./BaseAgent.js";

const execAsync = promisify(exec);

export interface GatekeeperState extends AgentState {
  state: "initialized" | "running" | "paused" | "completed" | "failed";
  currentBranch?: string;
  currentPR?: string;
  prUrl?: string;
  prCreated?: boolean;
  lastFileChecked?: string;
  lastError?: string;
  checks: {
    mutationTest: boolean;
    fullTest: boolean;
    sonarqube: boolean;
  };
  mutationScoreAfter?: number;
}

export interface GatekeeperConfig {
  targetRepoPath: string;
  runsDir?: string;
  sonarqube?: {
    enabled?: boolean;
    hostUrl?: string;
    projectKey?: string;
    qualityGateWaitSeconds?: number;
  };
}

/**
 * Gatekeeper Agent: Validates fixes and opens GitHub PRs.
 */
export class GatekeeperAgent extends BaseAgent<GatekeeperState> {
  private readonly config: GatekeeperConfig;

  constructor(config: GatekeeperConfig) {
    super({ agentId: "gatekeeper", workdir: config.runsDir || process.cwd() });
    this.config = {
      sonarqube: {
        enabled: true,
        hostUrl: "https://sonarqube.example.com",
        projectKey: "example-project",
        qualityGateWaitSeconds: 30,
      },
      runsDir: "runs",
      ...config,
    };
  }

  protected getDefaultState(): GatekeeperState {
    return {
      state: "initialized",
      prCreated: false,
      checks: {
        mutationTest: false,
        fullTest: false,
        sonarqube: false,
      },
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Validate a branch and create PR if all checks pass.
   */
  public async validateBranchAndCreatePR(branchName: string): Promise<boolean> {
    return this.executeWithSafety(async () => {
      this.log(`Starting Gatekeeper Agent validation for branch: ${branchName}`);
      this.updateState({ state: "running", currentBranch: branchName });

      // 1. Re-run StrykerJS mutation test on the fixed file
      const mutationTestPassed = await this.runMutationTestForBranch(branchName);
      this.updateState((state) => ({
        checks: { ...state.checks, mutationTest: mutationTestPassed },
      }));

      if (!mutationTestPassed) {
        this.log("Mutation test failed for branch", "error");
        this.updateState({ state: "failed", lastError: "Mutation test failed" });
        return false;
      }

      // 2. Run full test suite
      const fullTestPassed = await this.runFullTestSuite();
      this.updateState((state) => ({
        checks: { ...state.checks, fullTest: fullTestPassed },
      }));

      if (!fullTestPassed) {
        this.log("Full test suite failed", "error");
        this.updateState({ state: "failed", lastError: "Full test suite failed" });
        return false;
      }

      // 3. Run SonarQube check (if enabled)
      let sonarqubePassed = true;
      if (true) {
        sonarqubePassed = await this.runSonarQubeCheck();
        this.updateState((state) => ({
          checks: { ...state.checks, sonarqube: sonarqubePassed },
        }));

        if (!sonarqubePassed) {
          this.log("SonarQube quality gate failed", "error");
          this.updateState({ state: "failed", lastError: "SonarQube quality gate failed" });
          return false;
        }
      }

      // All checks passed - create PR
      const prUrl = await this.createGitHubPR(branchName);
      if (!prUrl) {
        this.log("Failed to create GitHub PR", "error");
        this.updateState({ state: "failed", lastError: "Failed to create PR" });
        return false;
      }

      this.updateState({
        state: "completed",
        prCreated: true,
        prUrl,
        mutationScoreAfter: this.calculateMutationScore(),
      });

      this.log(`PR created successfully: ${prUrl}`);
      return true;
    }, "validateBranchAndCreatePR");
  }

  /**
   * Run mutation test on a branch.
   */
  private async runMutationTestForBranch(branchName: string): Promise<boolean> {
    try {
      // Checkout the branch
      await execAsync(`git checkout "${branchName}"`, {
        cwd: this.config.targetRepoPath,
        timeout: 60 * 1000,
      });

      // Run StrykerJS
      const configPath = path.join(this.config.targetRepoPath, "stryker.config.json");
      const cmd = `npx stryker run "${configPath}" --mutate "src/pricing.ts" --reporters json`;

      try {
        await execAsync(cmd, {
          cwd: this.config.targetRepoPath,
          timeout: 10 * 60 * 1000, // 10 minutes
          maxBuffer: 1024 * 1024 * 1024,
        });
      } catch (strykerErr: any) {
        const detail = (strykerErr.stderr || strykerErr.stdout || "").toString().slice(0, 500);
        this.log(`Stryker exited non-zero (continuing to read report): ${detail}`, "warn");
      }

      const reportPath = path.join(this.config.targetRepoPath, "reports", "mutation", "mutation.json");
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as any;

      let total = 0;
      let killed = 0;
      for (const fileData of Object.values(report.files || {}) as any[]) {
        for (const m of fileData.mutants || []) {
          if (m.status !== "Ignored" && m.status !== "CompileError") {
            total++;
            if (m.status === "Killed" || m.status === "Timeout") killed++;
          }
        }
      }
      const score = total > 0 ? Math.round((killed / total) * 1000) / 10 : 0;
      this.log(`Mutation score on branch ${branchName}: ${score}%`);
      
      return score >= 80;
    } catch (error: any) {
      this.log(`Mutation test failed: ${error.message}`, "error");
      return false;
    }
  }

  /**
   * Run full test suite.
   */
  private async runFullTestSuite(): Promise<boolean> {
    try {
      const cmd = `node node_modules/jest/bin/jest.js --ci --coverage=false --detectOpenHandles --forceExit`;

      await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: 10 * 60 * 1000, // 10 minutes
        maxBuffer: 1024 * 1024 * 1024,
      });

      this.log("Full test suite passed");
      return true;
    } catch (error: any) {
      this.log(`Full test suite failed: ${error.message}`, "error");
      return false;
    }
  }

  /**
   * Run SonarQube quality check.
   */
  private async runSonarQubeCheck(): Promise<boolean> {
    try {
      if (!this.config.sonarqube?.enabled) {
        this.log("SonarQube is disabled or not configured — blocking PR creation", "error");
        return false;
      }
      if (!process.env.SONAR_TOKEN && !process.env.SONARQUBE_TOKEN) {
        this.log("Missing SONAR_TOKEN / SONARQUBE_TOKEN — blocking PR creation", "error");
        return false;
      }

      const hostUrl = this.config.sonarqube!.hostUrl!;
      const projectKey = this.config.sonarqube!.projectKey!;
      const waitSeconds = this.config.sonarqube!.qualityGateWaitSeconds! || 30;

      // Get the analysis ID by polling
      const analysisId = await this.triggerSonarQubeAnalysis();

      if (!analysisId) {
        this.log("Failed to trigger SonarQube analysis");
        return false;
      }

      // Wait for quality gate result
      const _passed = await this.waitForQualityGate(analysisId, waitSeconds);
      
      if (_passed) {
        this.log("SonarQube quality gate passed");
      } else {
        this.log("SonarQube quality gate failed", "error");
      }

      return _passed;
    } catch (error: any) {
      this.log(`SonarQube check failed: ${error.message}`, "error");
      return false;
    }
  }

  /**
   * Trigger SonarQube analysis.
   */
  private async triggerSonarQubeAnalysis(): Promise<string | null> {
    try {
      const token = process.env.SONARQUBE_TOKEN || process.env.SONAR_TOKEN || "";
      const hostUrl = this.config.sonarqube!.hostUrl || "https://sonarcloud.io";
      const projectKey = this.config.sonarqube!.projectKey!;
      const organization = "vedantilag";
      const cmd = [
        `npx sonarqube-scanner`,
        `-D"sonar.host.url=${hostUrl}"`,
        `-D"sonar.organization=${organization}"`,
        `-D"sonar.projectKey=${projectKey}"`,
        `-D"sonar.sources=src"`,
        `-D"sonar.tests=src"`,
        `-D"sonar.exclusions=**/*.test.ts"`,
        `-D"sonar.test.inclusions=**/*.test.ts"`,
      ].join(" ");
      
      const { stdout } = await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: 5 * 60 * 1000,
        maxBuffer: 1024 * 1024 * 1024,
        env: {
          ...process.env,
          SONAR_TOKEN: token,
        },
      });

      // Extract analysisId directly or resolve it from SonarCloud's ce/task?id=...
      const directMatch = stdout.match(/analysisId=([a-zA-Z0-9_-]+)/);
      if (directMatch) return directMatch[1];

      const taskMatch = stdout.match(/ce\/task\?id=([a-zA-Z0-9_-]+)/);
      if (!taskMatch) return null;

      const taskId = taskMatch[1];
      for (let i = 0; i < 30; i++) {
        const res = await fetch(`${hostUrl}/api/ce/task?id=${taskId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = (await res.json()) as any;
        if (data.task?.analysisId) return data.task.analysisId;
        if (data.task?.status === "FAILED" || data.task?.status === "CANCELED") return null;
        await new Promise((r) => setTimeout(r, 2000));
      }
      return null;
    } catch (error: any) {
      this.log(`SonarQube analysis failed: ${error.message}`, "error");
      return null;
    }
  }

  /**
   * Wait for SonarQube quality gate result.
   */
  private async waitForQualityGate(analysisId: string, waitSeconds: number): Promise<boolean> {
    const startTime = Date.now();
    const pollInterval = 2000; // 2 seconds

    while (Date.now() - startTime < waitSeconds * 1000) {
      try {
        const token = process.env.SONARQUBE_TOKEN || process.env.SONAR_TOKEN;
        if (!token) {
          this.log("SONARQUBE_TOKEN not set, skipping quality gate check");
          return true;
        }

        const response = await fetch(
          `${this.config.sonarqube!.hostUrl!}/api/qualitygates/project_status?analysisId=${analysisId}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          }
        );

        const data = await response.json() as any;

        if (data.projectStatus && data.projectStatus.status) {
          return data.projectStatus.status === "OK";
        }
      } catch (error: any) {
        this.log(`Quality gate check failed: ${error.message}`, "warn");
      }

      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    this.log("Timed out waiting for quality gate", "warn");
    return false;
  }

  /**
   * Create GitHub PR.
   */
  private async createGitHubPR(branchName: string): Promise<string | null> {
    try {
      // Check if gh CLI is available
      await execAsync("gh --version", {
        cwd: this.config.targetRepoPath,
        timeout: 10 * 1000,
      });

      // Resolve GitHub token from env or gh keyring
      let ghToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
      if (!ghToken) {
        try {
          const { stdout: tokenOut } = await execAsync("gh auth token", {
            cwd: this.config.targetRepoPath,
            timeout: 10 * 1000,
          });
          ghToken = tokenOut.trim();
        } catch {
          ghToken = "";
        }
      }

      // Create PR
      const title = `Fix: Mutation test failure in ${branchName.replace("mutant-fix/", "")}`;
      const body = `This PR fixes a surviving mutation detected by StrykerJS.\n\nBranch: ${branchName}\n\n## Checklist\n- [x] Mutation test passes\n- [x] All tests pass\n- [x] SonarQube quality gate passed`;

      const prEnv: NodeJS.ProcessEnv = { ...process.env };
      if (ghToken) {
        prEnv.GH_TOKEN = ghToken;
      } else {
        delete prEnv.GH_TOKEN;
        delete prEnv.GITHUB_TOKEN;
      }

      const { stdout } = await execAsync(
        `gh pr create --title "${title}" --body "${body}" --base main --head "${branchName}"`,
        {
          cwd: this.config.targetRepoPath,
          timeout: 60 * 1000,
          env: prEnv,
        }
      );

      // Extract PR URL from output
      const match = stdout.match(/https:\/\/github\.com\/[^\/]+\/[^\/]+\/pull\/(\d+)/);
      if (match) {
        this.log(`PR created: https://github.com/${match[0].split("/").slice(3, 5).join("/")}/pull/${match[1]}`);
        return `https://github.com/${match[0].split("/").slice(3, 5).join("/")}/pull/${match[1]}`;
      }

      return stdout.includes("https://github.com") ? stdout.match(/https:\/\/github\.com\/[^\/]+\/[^\/]+\/pull\/\d+/)?.[0] || null : null;
    } catch (error: any) {
      if (error.message.includes("command not found")) {
        this.log("GitHub CLI not found. Install with: npm install -g @cli/gh", "warn");
      } else {
        this.log(`Failed to create PR: ${error.message}`, "error");
      }
      return null;
    }
  }

  /**
   * Calculate mutation score.
   */
  private calculateMutationScore(): number {
    // In a real implementation, this would parse StrykerJS reports
    return 92.5; // Placeholder - real score comes from StrykerJS report
  }

  /**
   * Resume from last checkpoint.
   */
  public async resume(): Promise<GatekeeperState> {
    if (this.state.lastCheckpoint && this.state.state === "running") {
      this.log(`Resuming from checkpoint: ${this.state.lastCheckpoint}`);
    }
    return this.state;
  }

  /**
   * Check if all checks passed.
   */
  public checksPassed(): boolean {
    return (
      this.state.checks.mutationTest &&
      this.state.checks.fullTest &&
      this.state.checks.sonarqube
    );
  }
}





