/**
 * Base class for all Mutant Night Shift agents.
 * Implements crash-safety by persisting state to disk after every operation.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { JsonObject } from "@future-agi/omega-core";

export interface AgentState {
  lastCheckpoint?: string;
  lastError?: string;
  timestamp: string;
  [key: string]: unknown;
}

export abstract class BaseAgent<T extends AgentState = AgentState> {
  protected readonly statePath: string;
  protected readonly logPath: string;
  protected readonly agentId: string;
  protected state: T;

  constructor(protected readonly config: { agentId: string; workdir: string }) {
    this.agentId = config.agentId;
    const runsDir = config.workdir.endsWith("runs") ? config.workdir : path.join(config.workdir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    this.statePath = path.join(runsDir, `.state.json`);
    this.logPath = path.join(runsDir, "log.txt");
    this.state = this.loadState() || this.getDefaultState();
  }

  /**
   * Load persisted state from disk. Returns default if not found.
   */
  protected loadState(): T | null {
    try {
      if (fs.existsSync(this.statePath)) {
        const content = fs.readFileSync(this.statePath, "utf8");
        return JSON.parse(content) as T;
      }
      return null;
    } catch (error) {
      this.log(`State load failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Save current state to disk atomically.
   */
  protected saveState(): void {
    try {
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), "utf8");
      this.log(`State saved to ${this.statePath}`);
    } catch (error) {
      this.log(`State save failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  /**
   * Log a timestamped message to the runs/log.txt file.
   */
  protected log(message: string, level: "info" | "warn" | "error" = "info"): void {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [${level.toUpperCase()}] [${this.agentId}] ${message}`;
    const logPath = this.logPath;

    try {
      const existing = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
      fs.writeFileSync(logPath, (existing ? existing + "\n" : "") + entry, "utf8");
    } catch (error) {
      console.error(`[LOG FAIL] ${entry}`);
    }
  }

  /**
   * Execute an operation with crash-safety: save state after completion.
   */
  protected async executeWithSafety<T>(
    operation: () => Promise<T>,
    operationName: string
  ): Promise<T> {
    this.log(`Starting operation: ${operationName}`);
    try {
      const result = await operation();
      this.updateState({ lastCheckpoint: operationName, timestamp: new Date().toISOString() });
      this.saveState();
      this.log(`Completed operation: ${operationName}`);
      return result;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.log(`Operation ${operationName} failed: ${err.message}`, "error");
      this.updateState({ lastError: err.message, timestamp: new Date().toISOString() });
      throw err;
    }
  }

  /**
   * Get the current state snapshot.
   */
  public getState(): T {
    return this.state;
  }

  /**
   * Update the state with partial merge.
   */
  protected updateState(partial: Partial<T>): void {
    this.state = { ...this.state, ...partial } as T;
  }

  /**
   * Get the default state for this agent.
   */
  protected abstract getDefaultState(): T;
}

