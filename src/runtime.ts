// Production wiring for Cloud Run: the service account's own credentials (from
// the metadata server) for Cloud Tasks and Firestore; secrets from environment
// variables that Cloud Run fills from Secret Manager.

import { Firestore } from '@google-cloud/firestore';
import { CanvasClient, canvasTokenProvider } from './canvas.js';
import { loadCanvasConfig, loadGcpConfig, loadGoogleConfig, loadPipelineConfig, type CanvasConfig } from './config.js';
import { adcTokens, CLOUD_PLATFORM_SCOPE, driveTokens } from './adc.js';
import { DriveClient } from './google.js';
import { defaultHttpDeps } from './http.js';
import type { Logger, PipelineDeps } from './pipeline.js';
import { CloudTasksQueue } from './queue.js';
import { DriveSink } from './sink.js';
import { FirestoreState } from './state.js';

export interface Runtime {
  deps: Omit<PipelineDeps, 'log'>;
  canvas: CanvasConfig;
  /** The queues' max attempts; the handler records a failure on the last one. */
  taskMaxAttempts: number;
  /** Stop waiting for a job this long after it starts, before Cloud Run's timeout cuts the request. */
  jobTimeoutSec: number;
  port: number;
}

export function gcpRuntime(env: Record<string, string | undefined> = process.env): Runtime {
  const canvas = loadCanvasConfig(env);
  const google = loadGoogleConfig(env);
  const config = loadPipelineConfig(env);
  const gcp = loadGcpConfig(env);
  const http = defaultHttpDeps();

  const cloud = adcTokens([CLOUD_PLATFORM_SCOPE]);
  const state = new FirestoreState(new Firestore({ projectId: gcp.project, databaseId: gcp.firestoreDatabase }));
  const drive = new DriveClient(driveTokens(google.auth, http), http);
  const queue = new CloudTasksQueue(
    {
      project: gcp.project,
      location: gcp.location,
      startQueue: gcp.startQueue,
      workQueue: gcp.workQueue,
      handlerUrl: `${gcp.serviceUrl}/task`,
      invokerServiceAccount: gcp.invokerServiceAccount,
      audience: gcp.audience,
      dispatchDeadlineSec: gcp.dispatchDeadlineSec,
    },
    () => cloud.token(),
    http,
  );
  return {
    canvas,
    taskMaxAttempts: gcp.taskMaxAttempts,
    jobTimeoutSec: Math.max(15, gcp.dispatchDeadlineSec - 60),
    port: gcp.port,
    deps: {
      canvas: new CanvasClient(canvas.baseUrl, canvasTokenProvider(canvas.baseUrl, canvas.auth, http), http),
      sink: new DriveSink(drive, state, { prefix: google.drivePrefix, notify: google.notifyInstructors }),
      queue,
      state,
      config,
      domain: google.domain,
      now: () => new Date(),
    },
  };
}

/**
 * One JSON object per line on stdout, which Cloud Logging parses into
 * severity + jsonPayload. Structured fields only; never secrets, tokens or
 * signed URLs (callers pass ids and counts).
 */
export function jsonLogger(write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  const at = (severity: string) => (message: string, data?: Record<string, unknown>) => write(JSON.stringify({ ...data, severity, message }));
  return { info: at('INFO'), warn: at('WARNING'), error: at('ERROR') };
}
