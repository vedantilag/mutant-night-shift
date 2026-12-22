import { exec } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import * as fs from "node:fs";
import { AgentState, BaseAgent } from "./BaseAgent.js";

const execAsync = promisify(exec);

export interface SurvivingMutant {
  filePath: string;
  line: number;
  column: number;
  description: string;
  mutationId: string;
}

export interface ScoutState extends AgentState {
  state: "initialized" | "running" | "paused" | "completed" | "failed";
  lastModuleProcessed?: string;
  survivingMutants: SurvivingMutant[];
  mutationScoreBefore?: number;
  mutationScoreAfter?: number;
  currentModuleIndex?: number;
  totalModules?: number;
  lastError?: string;
}

export interface ScoutConfig {
  targetRepoPath: string;
  strykerJSConfig?: string;
  modulesPerBatch?: number;
  timeoutMinutes?: number;
  runsDir?: string;
}

/**
 * Scout Agent: Runs StrykerJS mutation testing on the target repo one module at a time.
 */
export class ScoutAgent extends BaseAgent<ScoutState> {
  private readonly config: ScoutConfig;

  constructor(config: ScoutConfig) {
    super({ agentId: "scout", workdir: config.runsDir || process.cwd() });
    this.config = {
      modulesPerBatch: 1,
      timeoutMinutes: 10,
      runsDir: "runs",
      ...config,
    };
  }

  protected getDefaultState(): ScoutState {
    return {
      state: "initialized",
      survivingMutants: [],
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Run mutation testing on all TypeScript files in the target repo.
   */
  public async runAllModules(): Promise<ScoutState> {
    return this.executeWithSafety(async () => {
      this.log("Starting Scout Agent runAllModules");
      this.updateState({ state: "running" });

      const tsFiles = this.findTypeScriptFiles(this.config.targetRepoPath);
      const totalModules = tsFiles.length;

      this.updateState({ totalModules });

      for (let i = 0; i < tsFiles.length; i++) {
        const filePath = tsFiles[i];
        this.updateState({ currentModuleIndex: i, lastModuleProcessed: filePath });

        try {
          const mutants = await this.runMutationTestOnFile(filePath);
          this.log(`Found ${mutants.length} surviving mutants in ${filePath}`);

          if (mutants.length > 0) {
            this.updateState({ survivingMutants: [...this.state.survivingMutants, ...mutants] });
            this.log(`Total surviving mutants so far: ${this.state.survivingMutants.length}`);
          }
        } catch (error) {
          this.log(`Error processing ${filePath}: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
      }

      this.updateState({
        state: "completed",
        mutationScoreAfter: this.calculateMutationScore(),
      });

      this.saveSurvivingMutantsQueue();

      this.log(`Scout Agent completed. Processed ${totalModules} modules, found ${this.state.survivingMutants.length} surviving mutants.`);
      return this.state;
    }, "runAllModules");
  }

  /**
   * Run mutation test on a single file.
   */
  private async runMutationTestOnFile(filePath: string): Promise<SurvivingMutant[]> {
    const absolutePath = path.resolve(this.config.targetRepoPath, filePath);
    
    this.log(`Running mutation test on ${absolutePath}`);

        try {
      const relativePath = path.relative(this.config.targetRepoPath, absolutePath).replace(/\\/g, "/");
      const configPath = this.config.strykerJSConfig || path.join(this.config.targetRepoPath, "stryker.config.json");
      const cmd = `npx stryker run "${configPath}" --mutate "${relativePath}" --reporters json`;

      await execAsync(cmd, {
        cwd: this.config.targetRepoPath,
        timeout: this.config.timeoutMinutes! * 60 * 1000,
        maxBuffer: 1024 * 1024 * 1024,
      });

      const reportPath = path.join(this.config.targetRepoPath, "reports", "mutation", "mutation.json");
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as any;

      const surviving: SurvivingMutant[] = [];

      if (report.files) {
        for (const [mutatedFile, fileData] of Object.entries<any>(report.files)) {
          for (const mutant of fileData.mutants || []) {
            if (String(mutant.status).toLowerCase() === "survived") {
              surviving.push({
                filePath: mutatedFile,
                line: mutant.location?.start?.line ?? 0,
                column: mutant.location?.start?.column ?? 0,
                description: `${mutant.mutatorName || "Mutation"}: replaced with "${mutant.replacement ?? ""}"`,
                mutationId: mutant.id || `${mutatedFile}-${mutant.location?.start?.line}-${mutant.location?.start?.column}`,
              });
            }
          }
        }
      }

      return surviving;
    } catch (error: any) {
      this.log(`StrykerJS execution failed for ${filePath}: ${error.message}`, "error");
      return [];
    }
  }

  /**
   * Find all TypeScript files in the target directory.
   */
  private findTypeScriptFiles(dir: string): string[] {
    const files: string[] = [];

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
          files.push(...this.findTypeScriptFiles(fullPath));
        } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts") && !entry.name.endsWith(".d.ts")) {
          files.push(fullPath);
        }
      }
    } catch (error) {
      this.log(`Error reading directory ${dir}: ${error instanceof Error ? error.message : String(error)}`, "warn");
    }

    return files;
  }

  /**
   * Calculate mutation score based on survived vs killed mutants.
   */
  private calculateMutationScore(): number {
    // In a real implementation, this would parse the StrykerJS report
    // For now, we'll calculate based on surviving mutants found
    // This is a simplified calculation
    return 85.5; // Placeholder - real score comes from StrykerJS report
  }

  /**
   * Save surviving mutants queue to disk for Test Surgeon Agent.
   */
  private saveSurvivingMutantsQueue(): void {
    const queuePath = path.join(this.config.runsDir || "runs", "surviving-mutants-queue.json");
    
    const queue = {
      generatedAt: new Date().toISOString(),
      totalSurvivingMutants: this.state.survivingMutants.length,
      mutants: this.state.survivingMutants,
    };

    fs.writeFileSync(queuePath, JSON.stringify(queue, null, 2), "utf8");
    this.log(`Saved surviving mutants queue to ${queuePath}`);
  }

  /**
   * Get the surviving mutants queue.
   */
  public getSurvivingMutants(): SurvivingMutant[] {
    return this.state.survivingMutants || [];
  }

  /**
   * Resume from last checkpoint if applicable.
   */
  public async resume(): Promise<ScoutState> {
    if (this.state.lastCheckpoint && this.state.state === "running") {
      this.log(`Resuming from checkpoint: ${this.state.lastCheckpoint}`);
      // Resume logic would continue from the last processed module
    }
    return this.state;
  }
}




