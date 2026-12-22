import * as path from "node:path";
import * as fs from "node:fs";
import { ScoutAgent, ScoutState, type SurvivingMutant } from "../agents/ScoutAgent.js";
import { TestSurgeonAgent, type SurgeonState } from "../agents/TestSurgeonAgent.js";
import { GatekeeperAgent, type GatekeeperState } from "../agents/GatekeeperAgent.js";
import { MorningReportGenerator } from "../agents/MorningReport.js";

export interface WorkflowState {
  shiftId: string;
  startTime: string;
  endTime?: string;
  status: "pending" | "running" | "completed" | "failed" | "paused";
  currentStep: "scout" | "surgeon" | "gatekeeper" | "report" | "completed";
  scoutState?: ScoutState;
  surgeonState?: SurgeonState;
  gatekeeperState?: GatekeeperState;
  lastCheckpoint?: string;
  crashResumes: { timestamp: string; resumedFrom: string }[];
  statistics: {
    mutationsTotal: number;
    mutationsProcessed: number;
    mutationsKilled: number;
    mutationsSurvived: number;
    prsOpened: number;
    skippedBlockers: number;
  };
  scores: {
    before: number;
    after: number;
  };
}

export interface WorkflowConfig {
  targetRepoPath: string;
  runsDir?: string;
  enableGatekeeper?: boolean;
  sonarqube?: {
    enabled?: boolean;
    hostUrl?: string;
    projectKey?: string;
  };
}

/**
 * Workflow Orchestrator: Coordinates all 3 agents with crash-safety.
 */
export class WorkflowOrchestrator {
  private readonly config: WorkflowConfig;
  private scoutAgent: ScoutAgent | null = null;
  private surgeonAgent: TestSurgeonAgent | null = null;
  private gatekeeperAgent: GatekeeperAgent | null = null;
  private state: WorkflowState;
  private statePath: string;

  constructor(config: WorkflowConfig) {
    this.config = {
      runsDir: "runs",
      enableGatekeeper: true,
      ...config,
    };

    this.statePath = path.join(this.config.runsDir, "workflow.state.json");
    this.state = this.loadState() || this.getDefaultState();
  }

  private loadState(): WorkflowState | null {
    try {
      if (fs.existsSync(this.statePath)) {
        const content = fs.readFileSync(this.statePath, "utf8");
        return JSON.parse(content) as WorkflowState;
      }
      return null;
    } catch (error) {
      console.error(`State load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private saveState(): void {
    try {
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), "utf8");
    } catch (error) {
      console.error(`State save failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private getDefaultState(): WorkflowState {
    const shiftId = `shift-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    return {
      shiftId,
      startTime: new Date().toISOString(),
      status: "pending",
      currentStep: "scout",
      crashResumes: [],
      statistics: {
        mutationsTotal: 0,
        mutationsProcessed: 0,
        mutationsKilled: 0,
        mutationsSurvived: 0,
        prsOpened: 0,
        skippedBlockers: 0,
      },
      scores: {
        before: 0,
        after: 0,
      },
    };
  }

  /**
   * Run the complete Mutant Night Shift workflow.
   */
  public async run(): Promise<WorkflowState> {
    this.log(`Starting Mutant Night Shift workflow (${this.state.shiftId})`);
    this.updateState({ status: "running" });

    try {
      // Step 1: Scout Agent - Run mutation testing
      const scoutState = await this.runScoutAgent();
      this.updateState({ scoutState, lastCheckpoint: "scout" });

      if (scoutState.state !== "completed") {
        this.updateState({ status: "failed" });
        this.log(`Scout agent failed: ${scoutState.lastError}`, "error");
        return this.state;
      }

      // Step 2: Test Surgeon Agent - Generate fixes
      const surgeonState = await this.runTestSurgeonAgent();
      this.updateState({ surgeonState, lastCheckpoint: "surgeon" });

      if (surgeonState.state !== "completed") {
        this.updateState({ status: "failed" });
        this.log(`Test Surgeon agent failed: ${surgeonState.lastError}`, "error");
        return this.state;
      }

      // Step 3: Gatekeeper Agent - Validate and create PRs
      if (this.config.enableGatekeeper!) {
        const gatekeeperState = await this.runGatekeeperAgent();
        this.updateState({ gatekeeperState, lastCheckpoint: "gatekeeper" });

        if (gatekeeperState.state !== "completed" && !gatekeeperState.prCreated) {
          this.updateState({ status: "failed" });
          this.log(`Gatekeeper agent failed: ${gatekeeperState.lastError}`, "error");
          return this.state;
        }
      }

      // Step 4: Generate Morning Report
      await this.generateMorningReport();
      this.updateState({ currentStep: "report", lastCheckpoint: "report" });

      this.updateState({ status: "completed", endTime: new Date().toISOString() });
      this.log("Mutant Night Shift workflow completed successfully");

      return this.state;
    } catch (error) {
      this.updateState({ status: "failed", lastCheckpoint: undefined });
      this.log(`Workflow failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      return this.state;
    }
  }

  /**
   * Run Scout Agent.
   */
  private async runScoutAgent(): Promise<ScoutState> {
    this.log("=== RUNNING SCOUT AGENT ===");

    this.scoutAgent = new ScoutAgent({
      targetRepoPath: this.config.targetRepoPath,
      runsDir: this.config.runsDir,
    });

    // Resume from checkpoint if applicable
    if (this.state.scoutState && this.state.scoutState.state === "running") {
      this.log("Resuming Scout Agent from checkpoint");
      await this.scoutAgent.resume();
      // Resume logic would continue from lastModuleProcessed
    }

    return await this.scoutAgent.runAllModules();
  }

  /**
   * Run Test Surgeon Agent.
   */
  private async runTestSurgeonAgent(): Promise<SurgeonState> {
    this.log("=== RUNNING TEST SURGEON AGENT ===");

    this.surgeonAgent = new TestSurgeonAgent({
      targetRepoPath: this.config.targetRepoPath,
      queuePath: path.join(this.config.runsDir, "surviving-mutants-queue.json"),
      runsDir: this.config.runsDir,
    });

    // Resume from checkpoint if applicable
    if (this.state.surgeonState && this.state.surgeonState.state === "running") {
      this.log("Resuming Test Surgeon Agent from checkpoint");
      await this.surgeonAgent.resume();
      // Resume logic would continue from currentIndex
    }

    return await this.surgeonAgent.processAllMutants();
  }

  /**
   * Run Gatekeeper Agent.
   */
  private async runGatekeeperAgent(): Promise<GatekeeperState> {
    this.log("=== RUNNING GATEKEEPER AGENT ===");

    this.gatekeeperAgent = new GatekeeperAgent({
      targetRepoPath: this.config.targetRepoPath,
      runsDir: this.config.runsDir,
      sonarqube: this.config.sonarqube,
    });

    // Resume from checkpoint if applicable
    if (this.state.gatekeeperState && this.state.gatekeeperState.state === "running") {
      this.log("Resuming Gatekeeper Agent from checkpoint");
      await this.gatekeeperAgent.resume();
    }

    // Get the branch created by Test Surgeon Agent
    const branchName = this.state.surgeonState?.currentBranch || "mutant-fix/main";
    const validationPassed = await this.gatekeeperAgent.validateBranchAndCreatePR(branchName);
    
    // Save state after validation
    const finalState = this.gatekeeperAgent.getState();
    this.updateState({ gatekeeperState: finalState });
    return finalState;
  }

  /**
   * Generate Morning Report.
   */
  private async generateMorningReport(): Promise<void> {
    this.log("=== GENERATING MORNING REPORT ===");

    const beforeScore = this.state.scoutState?.mutationScoreBefore || 0;
    const afterScore = this.state.scoutState?.mutationScoreAfter || this.state.gatekeeperState?.mutationScoreAfter || 0;

    const statistics = {
      mutationsTotal: this.state.scoutState?.totalModules || 0,
      mutationsProcessed: this.state.scoutState?.survivingMutants.length || 0,
      mutationsKilled: this.state.statistics.mutationsProcessed - this.state.statistics.mutationsSurvived,
      mutationsSurvived: this.state.scoutState?.survivingMutants.length - (this.state.surgeonState?.totalMutants || 0),
      prsOpened: this.state.gatekeeperState?.prCreated ? 1 : 0,
      skippedBlockers: this.state.surgeonState?.skippedBlockers.length || 0,
    };

    const agentStats = [
      this.generateAgentStats("Scout Agent", this.state.scoutState),
      this.generateAgentStats("Test Surgeon Agent", this.state.surgeonState),
      this.generateAgentStats("Gatekeeper Agent", this.state.gatekeeperState),
    ];

    const report: MorningReport = {
      shiftId: this.state.shiftId,
      startTime: this.state.startTime,
      endTime: new Date().toISOString(),
      targetRepo: this.config.targetRepoPath,
      mutationMetrics: {
        beforeScore,
        afterScore,
        improvement: afterScore - beforeScore,
        totalMutants: statistics.mutationsTotal,
        killed: statistics.mutationsKilled,
        survived: statistics.mutationsSurvived,
      },
      agentStats,
      prsOpened: statistics.prsOpened,
      skippedBlockers: this.state.surgeonState?.skippedBlockers || [],
      crashResumes: this.state.crashResumes,
      summary: this.generateReportSummary(statistics, beforeScore, afterScore),
    };

    const generator = new MorningReportGenerator(report);
    generator.saveReports();

    this.log("Morning report generated and saved to runs/ directory");
  }

  /**
   * Generate agent statistics from state.
   */
  private generateAgentStats(agentName: string, agentState: any): any {
    return {
      agentId: agentName,
      startTime: agentState?.timestamp || this.state.startTime,
      endTime: agentState?.timestamp || this.state.endTime || new Date().toISOString(),
      operations: agentState?.operations || 0,
      failures: agentState?.lastError ? 1 : 0,
    };
  }

  /**
   * Generate report summary.
   */
  private generateReportSummary(statistics: any, beforeScore: number, afterScore: number): string {
    const improvement = afterScore - beforeScore;
    const passed = statistics.mutationsKilled > 0;
    const qualityImprovement = improvement >= 5 ? "significantly" : improvement > 0 ? "slightly" : "with no change";

    let summary = `Mutant Night Shift completed successfully.\n\n`;
    summary += `Mutation Coverage:\n`;
    summary += `- Before: ${beforeScore}%\n`;
    summary += `- After: ${afterScore}%\n`;
    summary += `- Improvement: ${qualityImprovement} (${improvement >= 0 ? "+" : ""}${improvement}%)`;

    if (passed) {
      summary += `\n\nFixes:\n- ${statistics.mutationsKilled} mutations killed by new tests`;
    }

    if (statistics.prsOpened > 0) {
      summary += `\n\nPull Requests:\n- ${statistics.prsOpened} PR(s) opened to fix mutations`;
    }

    if (statistics.skippedBlockers > 0) {
      summary += `\n\nSkipped:\n- ${statistics.skippedBlockers} fix(es) were skipped due to blockers`;
    }

    return summary;
  }

  /**
   * Update state and save.
   */
  private updateState(partial: Partial<WorkflowState>): void {
    this.state = { ...this.state, ...partial };
    this.saveState();
  }

  /**
   * Log a timestamped message.
   */
  private log(message: string, level: "info" | "warn" | "error" = "info"): void {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [${level.toUpperCase()}] [WORKFLOW] ${message}`;
    const logPath = path.join(this.config.runsDir, "log.txt");

    try {
      const existing = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
      fs.writeFileSync(logPath, (existing ? existing + "\n" : "") + entry, "utf8");
    } catch (error) {
      console.error(`[LOG FAIL] ${entry}`);
    }
  }

  /**
   * Resume from last checkpoint.
   */
  public async resume(): Promise<WorkflowState> {
    if (this.state.lastCheckpoint && this.state.status === "running") {
      this.log(`Resuming from checkpoint: ${this.state.lastCheckpoint}`);
      
      // Add crash resume record
      this.updateState((state) => ({
        crashResumes: [
          ...state.crashResumes,
          {
            timestamp: new Date().toISOString(),
            resumedFrom: this.state.lastCheckpoint || "unknown",
          },
        ],
      }));

      switch (this.state.lastCheckpoint) {
        case "scout":
          return await this.runScoutAgent().then(() => this.state);
        case "surgeon":
          return await this.runTestSurgeonAgent().then(() => this.state);
        case "gatekeeper":
          return await this.runGatekeeperAgent().then(() => this.state);
      }
    }

    return this.state;
  }

  /**
   * Get current state.
   */
  public getState(): WorkflowState {
    return this.state;
  }
}


// CLI Entry Point
async function main() {
  try {
    process.loadEnvFile();
  } catch {
    // .env is optional if vars are already in the environment
  }

  const targetRepoPath =
    process.argv[2] ||
    process.env.TARGET_REPO_PATH ||
    "C:\\Users\\Vedant\\mutant-demo-target";

  const config: WorkflowConfig = {
    targetRepoPath,
    runsDir: process.env.RUNS_DIR || path.resolve(process.cwd(), "runs"),
    enableGatekeeper: process.env.ENABLE_GATEKEEPER !== "false",
    sonarqube: {
      enabled: Boolean(process.env.SONAR_TOKEN && process.env.SONAR_PROJECT_KEY),
      hostUrl: process.env.SONAR_HOST_URL,
      projectKey: process.env.SONAR_PROJECT_KEY,
    },
  };

  console.log(`[Mutant Night Shift] Starting shift on: ${config.targetRepoPath}`);
  const orchestrator = new WorkflowOrchestrator(config);
  const finalState = await orchestrator.run();
  console.log("[Mutant Night Shift] Shift finished:", JSON.stringify(finalState.statistics, null, 2));
}

main().catch((err) => {
  console.error("[Mutant Night Shift] Fatal error:", err);
  process.exit(1);
});


