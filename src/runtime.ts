// Production wiring for Azure Functions: managed identity for Storage, secrets
// from app settings (Key Vault references resolved by the platform).

import { DefaultAzureCredential } from '@azure/identity';
import type { InvocationContext } from '@azure/functions';
import { CanvasClient, canvasTokenProvider } from './canvas.js';
import { loadCanvasConfig, loadGoogleConfig, loadPipelineConfig, type CanvasConfig } from './config.js';
import { DriveClient, GoogleAuth } from './google.js';
import { defaultHttpDeps } from './http.js';
import type { Logger, PipelineDeps } from './pipeline.js';
import { AzureJobQueue } from './queue.js';
import { DriveSink } from './sink.js';
import { TableState } from './state.js';

let cached: { deps: Omit<PipelineDeps, 'log'>; canvas: CanvasConfig } | undefined;

function storageEndpoint(service: 'queue' | 'table'): string {
  const explicit = process.env[`AzureWebJobsStorage__${service}ServiceUri`];
  if (explicit) return explicit;
  const account = process.env.AzureWebJobsStorage__accountName;
  if (!account) throw new Error('AzureWebJobsStorage__accountName is not set (identity-based storage connection expected)');
  return `https://${account}.${service}.core.windows.net`;
}

export function runtime(): { deps: Omit<PipelineDeps, 'log'>; canvas: CanvasConfig } {
  if (cached) return cached;
  const canvas = loadCanvasConfig();
  const google = loadGoogleConfig();
  const config = loadPipelineConfig();
  const http = defaultHttpDeps();
  const credential = new DefaultAzureCredential();
  const state = new TableState(storageEndpoint('table'), credential);
  const drive = new DriveClient(new GoogleAuth(google, http), http);
  cached = {
    canvas,
    deps: {
      canvas: new CanvasClient(canvas.baseUrl, canvasTokenProvider(canvas.baseUrl, canvas.auth, http), http),
      sink: new DriveSink(drive, state, { prefix: google.drivePrefix, notify: google.notifyInstructors }),
      queue: new AzureJobQueue(storageEndpoint('queue'), credential),
      state,
      config,
      domain: google.domain,
      now: () => new Date(),
    },
  };
  return cached;
}

export function contextLogger(ctx: InvocationContext): Logger {
  // Structured fields only; never secrets, tokens or signed URLs.
  const fmt = (msg: string, data?: Record<string, unknown>) => (data ? `${msg} ${JSON.stringify(data)}` : msg);
  return {
    info: (m, d) => ctx.log(fmt(m, d)),
    warn: (m, d) => ctx.warn(fmt(m, d)),
    error: (m, d) => ctx.error(fmt(m, d)),
  };
}
