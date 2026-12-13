import type { Express, Response } from 'express';
import type { AppConfig, ConfigLoadWarning, WsServerMessage } from '../../shared/types.js';
import type { GroupScenarioRunner } from '../groupScenarioRunner.js';
import type { createMcpController } from '../mcp.js';
import type { McpGatewayManager } from '../mcpGateway.js';
import type { PlaywrightAuthVault } from '../playwrightAuthVault.js';
import type { ProcessManager } from '../processManager.js';
import type { ScenarioRunner } from '../scenarioRunner.js';
import type { createUpdaterController } from '../updater.js';

export class HttpCommitError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface ServerRouteContext {
  app: Express;
  getConfig: () => AppConfig;
  getConfigWarning: () => ConfigLoadWarning | null;
  resetConfigAfterBackup: () => Promise<{ fresh: AppConfig; backupPath: string | null }>;
  commitConfig: <R>(mutate: (draft: AppConfig) => R) => Promise<R>;
  sendCommitError: (res: Response, err: unknown) => void;
  broadcast: (msg: WsServerMessage) => void;
  getListenPort: () => number;
  authToken: string;
  pm: ProcessManager;
  scenarioRunner: ScenarioRunner;
  groupScenarioRunner: GroupScenarioRunner;
  authVault: PlaywrightAuthVault;
  mcpGateway: McpGatewayManager;
  mcpController: ReturnType<typeof createMcpController>;
  updater: ReturnType<typeof createUpdaterController>;
}
