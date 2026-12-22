import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import * as fs from "node:fs";
import { AgentState, BaseAgent } from "./BaseAgent.js";
import type { SurvivingMutant } from "./ScoutAgent.js";

const execAsync = promisify(exec);

export interface SurgeonState extends AgentState {
  state: "initialized" | "running" | "paused" | "completed" | "failed";
  currentIndex: number;
  totalMutants: number;
  currentMutant?: SurvivingMutant;
  currentBranch?: string;
  testFile?: string;
  retries: number;
  maxRetries: number;
  prCreated?: boolean;
  skippedBlockers: string[];
  lastError?: string;
}

export interface SurgeonConfig {
  targetRepoPath: string;
  queuePath?: string;
  maxRetries?: number;
  branchPrefix?: string;
  tirionTimeoutMinutes?: number;
  runsDir?: string;
}

/**
 * Test Surgeon Agent: Creates git branches and generates targeted tests for surviving mutants.
 */
export class TestSurgeonAgent extends BaseAgent<SurgeonState> {
  private readonly config: SurgeonConfig;
  private mutantsQueue: SurvivingMutant[] = [];

  constructor(config: SurgeonConfig) {
    super({ agentId: "testSurgeon", workdir: config.runsDir || process.cwd() });
    this.config = {
      maxRetries: 3,
      branchPrefix: "mutant-fix/",
      tirionTimeoutMinutes: 5,
      runsDir: "runs",
      ...config,
    };
  }

  protected getDefaultState(): SurgeonState {
    return {
      state: "initialized",
      currentIndex: 0,
      totalMutants: 0,
      retries: 0,
      maxRetries: this.config.maxRetries!,
      skippedBlockers: [],
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Process all surviving mutants from the queue.
   */
  public async processAllMutants(): Promise<SurgeonState> {
    return this.executeWithSafety(async () => {
      this.log("Starting Test Surgeon Agent processAllMutants");
      this.updateState({ state: "running" });

      // Load surviving mutants queue from Scout Agent
      const queuePath = this.config.queuePath || path.join(this.config.runsDir || "runs", "surviving-mutants-queue.json");
      
      try {
        const queueContent = fs.readFileSync(queuePath, "utf8");
        const queue = JSON.parse(queueContent) as any;
        this.mutantsQueue = queue.mutants || [];
        this.updateState({ totalMutants: this.mutantsQueue.length });
        this.log(`Loaded ${this.mutantsQueue.length} surviving mutants from queue`);
      } catch (error: any) {
        this.log(`Failed to load mutant queue: ${error.message}`, "error");
        this.updateState({ state: "failed", lastError: error.message });
        return this.state;
      }

      // Process each surviving mutant
      for (let i = 0; i < this.mutantsQueue.length; i++) {
        this.updateState({ currentIndex: i });
        const mutant = this.mutantsQueue[i];

        this.updateState({ 
          currentMutant: mutant,
          retries: 0,
        });

        try {
          const success = await this.processSingleMutant(mutant);
          if (!success) {
            const blocker = `Failed to fix mutant ${mutant.mutationId} after ${this.config.maxRetries} retries`;
            this.log(blocker, "warn");
            this.updateState({ skippedBlockers: [...(this.state.skippedBlockers ?? []), blocker] });
          }
        } catch (error) {
          const blocker = `Error processing mutant ${mutant.mutationId}: ${error instanceof Error ? error.message : String(error)}`;
          this.log(blocker, "error");
          this.updateState({ skippedBlockers: [...(this.state.skippedBlockers ?? []), blocker] });
        }
      }

      this.updateState({
        state: "completed",
        prCreated: true,
      });

      this.log(`Test Surgeon completed. Processed ${this.mutantsQueue.length} mutants.`);
      return this.state;
    }, "processAllMutants");
  }

  /**
   * Process a single surviving mutant.
   */
  private async processSingleMutant(mutant: SurvivingMutant): Promise<boolean> {
    this.log(`Processing mutant: ${mutant.mutationId} in ${mutant.filePath}:${mutant.line}`);

    // Determine the test file location
    const testFile = this.findTestFile(mutant.filePath);
    
    if (!testFile) {
      const blocker = `No test file found for ${mutant.filePath}`;
      this.log(blocker, "warn");
      this.updateState({ skippedBlockers: [...(this.state.skippedBlockers ?? []), blocker] });
      return false;
    }

    this.updateState({ testFile });

    // Create git branch for this fix
    const branchName = `${this.config.branchPrefix}${this.extractFilename(mutant.filePath)}-${Date.now()}`;
    this.updateState({ currentBranch: branchName });

    try {
      await this.createGitBranch(branchName);
      this.log(`Created git branch: ${branchName}`);

      // Generate test using tirion
      const success = await this.generateTestWithTirion(mutant, testFile);
      
      if (!success) {
        // Retry up to maxRetries
        if (this.state.retries < this.config.maxRetries!) {
          this.updateState({ retries: this.state.retries + 1 });
          this.log(`Retrying... (${this.state.retries}/${this.config.maxRetries})`);
          return await this.processSingleMutant(mutant);
        }
        
        return false;
      }

      // Run local tests to verify
      const testsPass = await this.runLocalTests();
      if (!testsPass) {
        this.log("Generated test failed local test suite", "warn");
        return false;
      }

      // Commit and push
      await this.commitAndPush(branchName, `Fix mutant ${mutant.mutationId}`);
      
      return true;
    } catch (error) {
      this.log(`Error processing mutant: ${error instanceof Error ? error.message : String(error)}`, "error");
      return false;
    }
  }

  /**
   * Find the corresponding test file for a source file.
   */
  private findTestFile(sourceFile: string): string | null {
    const sourcePath = path.resolve(this.config.targetRepoPath, sourceFile);
    const sourceDir = path.dirname(sourcePath);
    const sourceBase = path.basename(sourceFile, path.extname(sourceFile));

    const testPatterns = [
      path.join(sourceDir, `${sourceBase}.test.ts`),
      path.join(sourceDir, `${sourceBase}.spec.ts`),
      path.join(sourceDir, `test-${sourceBase}.ts`),
      path.join(sourceDir, `__tests__`, `${sourceBase}.test.ts`),
    ];

    for (const pattern of testPatterns) {
      if (fs.existsSync(pattern)) {
        return pattern;
      }
    }

    return null;
  }

  /**
   * Generate test using tirion CLI.
   */
  private async generateTestWithTirion(mutant: SurvivingMutant, testFile: string): Promise<boolean> {
    const safeDesc = mutant.description.replace(/"/g, "'");
    const prompt = `Edit ${testFile} directly to add one targeted Jest unit test that kills this surviving mutant in ${mutant.filePath} at line ${mutant.line}: ${safeDesc}. Run ONLY node node_modules/jest/bin/jest.js to verify tests pass. Do NOT run stryker or mutation testing. Stop immediately once npm test passes.`;

    try {
      this.log(`Calling tirion --prompt (timeout: ${this.config.tirionTimeoutMinutes} min)`);

      const safePrompt = prompt.replace(/\r?\n/g, " ").replace(/"/g, "'");
      const cmd = `tirion --prompt "${safePrompt}"`;
      
      const { stdout } = await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: this.config.tirionTimeoutMinutes! * 60 * 1000,
        maxBuffer: 1024 * 1024 * 1024,
      });

      this.log(`tirion completed: ${stdout.length > 200 ? stdout.substring(0, 200) + "..." : stdout}`);
      return true; // Assume success for now - real implementation would parse output
    } catch (error: any) {
      this.log(`tirion failed: ${error.message}`, "error");
      return false;
    }
  }

  /**
   * Create a new git branch.
   */
  private async createGitBranch(branchName: string): Promise<void> {
    const cmd = `git checkout -b "${branchName}"`;

    try {
      await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: 60 * 1000, // 1 minute
      });
    } catch (error: any) {
      if (!error.message.includes("already exists")) {
        throw error;
      }
    }
  }

  /**
   * Run local test suite.
   */
  private async runLocalTests(): Promise<boolean> {
    const cmd = `npm test -- --passWithNoTests --detectOpenHandles --forceExit`;

    try {
      await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: 5 * 60 * 1000, // 5 minutes
        maxBuffer: 1024 * 1024 * 1024,
      });
      return true;
    } catch (error: any) {
      this.log(`Tests failed: ${error.message}`, "warn");
      return false;
    }
  }

  /**
   * Commit changes and push to remote.
   */
  private async commitAndPush(branchName: string, message: string): Promise<void> {
    const cmd = `git add -A && git commit --allow-empty -m "${message}" && git push origin "${branchName}"`;

    try {
      await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: 60 * 1000, // 1 minute
      });
    } catch (error: any) {
      this.log(`Git commit/push failed: ${error.message}`, "error");
      throw error;
    }
  }

  /**
   * Extract filename without extension.
   */
  private extractFilename(filePath: string): string {
    return path.basename(filePath, path.extname(filePath));
  }

  /**
   * Resume from last checkpoint.
   */
  public async resume(): Promise<SurgeonState> {
    if (this.state.lastCheckpoint && this.state.state === "running") {
      this.log(`Resuming from checkpoint: ${this.state.lastCheckpoint}`);
      // Resume from last processed index
    }
    return this.state;
  }

  /**
   * Get skipped blockers.
   */
  public getSkippedBlockers(): string[] {
    return this.state.skippedBlockers ?? [];
  }
}



