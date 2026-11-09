// Tokens from Application Default Credentials: on Cloud Run, the service
// account's short-lived tokens from the metadata server; locally, whatever
// `gcloud auth application-default login` set up. Nothing is stored.

import { GoogleAuth } from 'google-auth-library';
import { GoogleAuth as RefreshTokenAuth, type AccessTokenSource } from './google.js';
import type { GoogleAuthConfig } from './config.js';
import type { HttpDeps } from './http.js';

export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

export function adcTokens(scopes: string[]): AccessTokenSource {
  const auth = new GoogleAuth({ scopes });
  return {
    async token() {
      const t = await auth.getAccessToken();
      if (!t) throw new Error('no access token from application default credentials');
      return t;
    },
  };
}

/** Token source for Drive according to GOOGLE_AUTH_MODE. */
export function driveTokens(auth: GoogleAuthConfig, http: HttpDeps): AccessTokenSource {
  return auth.kind === 'refresh-token' ? new RefreshTokenAuth(auth, http) : adcTokens([DRIVE_SCOPE]);
}
