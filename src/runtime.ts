// Production wiring for Cloud Run: the service account's own credentials (from
// the metadata server) for Cloud Tasks and Firestore; secrets from environment
// variables that Cloud Run fills from Secret Manager.

import { Firestore } from '@google-cloud/firestore';
import { GoogleAuth as ApplicationDefaultAuth } from 'google-auth-library';
import { CanvasClient, canvasTokenProvider } from './canvas.js';
import { loadCanvasConfig, loadGcpConfig, loadGoogleConfig, loadPipelineConfig, type CanvasConfig } from './config.js';
import { DriveClient, GoogleAuth } from './google.js';
import { defaultHttpDeps } from './http.js';
import type { Logger, PipelineDeps } from './pipeline.js';
import { CloudTasksQueue } from './queue.js';
import { DriveSink } from './sink.js';
import { FirestoreState } from './state.js';

const CLOUD_PLATFORM = 'https://www.googleapis.com/auth/cloud-platform';

export interface Runtime {
  deps: Omit<PipelineDeps, 'log'>;
  canvas: CanvasConfig;
  /** The queues' max attempts; the handler records a failure on the last one. */
  taskMaxAttempts: number;
  port: number;
}

export function gcpRuntime(env: Record<string, string | undefined> = process.env): Runtime {
  const canvas = loadCanvasConfig(env);
  const google = loadGoogleConfig(env);
  const config = loadPipelineConfig(env);
  const gcp = loadGcpConfig(env);
  const http = defaultHttpDeps();

  const adc = new ApplicationDefaultAuth({ scopes: [CLOUD_PLATFORM] });
  const cloudToken = async () => {
    const t = await adc.getAccessToken();
    if (!t) throw new Error('no access token from application default credentials');
    return t;
  };
  const state = new FirestoreState(new Firestore({ projectId: gcp.project, databaseId: gcp.firestoreDatabase }));
  const drive = new DriveClient(new GoogleAuth(google, http), http);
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
    cloudToken,
    http,
  );
  return {
    canvas,
    taskMaxAttempts: gcp.taskMaxAttempts,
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
