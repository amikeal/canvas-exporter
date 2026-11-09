import { describe, expect, it } from 'vitest';
import { ConfigError, loadCanvasConfig, loadGoogleConfig, loadPipelineConfig } from '../src/config.js';

const canvasEnv = { CANVAS_BASE_URL: 'https://canvas.example.edu/', CANVAS_TOKEN: 'secret-token', CANVAS_TERM_IDS: '117, sis_term_id:2026FA' };
const googleEnv = { GOOGLE_DOMAIN: 'Example.EDU', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's', GOOGLE_REFRESH_TOKEN: 'r' };

describe('config', () => {
  it('normalizes valid settings', () => {
    expect(loadCanvasConfig(canvasEnv)).toEqual({ baseUrl: 'https://canvas.example.edu', auth: { kind: 'static', token: 'secret-token' }, accountId: '1', termIds: ['117', 'sis_term_id:2026FA'] });
    expect(loadGoogleConfig(googleEnv)).toMatchObject({ domain: 'example.edu', drivePrefix: 'Canvas Backups', notifyInstructors: false });
    expect(loadPipelineConfig({})).toMatchObject({ retention: 4, startsPerMinute: 10 });
  });

  it('prefers OAuth refresh credentials and requires all three parts', () => {
    const oauth = { ...canvasEnv, CANVAS_CLIENT_ID: '10000000000001', CANVAS_CLIENT_SECRET: 'cs', CANVAS_REFRESH_TOKEN: 'rt' };
    expect(loadCanvasConfig(oauth).auth).toEqual({ kind: 'oauth', clientId: '10000000000001', clientSecret: 'cs', refreshToken: 'rt' });
    expect(() => loadCanvasConfig({ CANVAS_BASE_URL: 'https://c.example.edu', CANVAS_REFRESH_TOKEN: 'rt' })).toThrow(/CANVAS_CLIENT_ID/);
    expect(() => loadCanvasConfig({ CANVAS_BASE_URL: 'https://c.example.edu' })).toThrow(/Missing Canvas credentials/);
  });

  it('supports keyless Drive auth via the service account, with no Google secrets', () => {
    expect(loadGoogleConfig(googleEnv).auth).toEqual({ kind: 'refresh-token', clientId: 'id', clientSecret: 's', refreshToken: 'r' });
    expect(loadGoogleConfig({ GOOGLE_DOMAIN: 'example.edu', GOOGLE_AUTH_MODE: 'service-account' }).auth).toEqual({ kind: 'service-account' });
    expect(() => loadGoogleConfig({ GOOGLE_DOMAIN: 'example.edu', GOOGLE_AUTH_MODE: 'impersonate' })).toThrow(ConfigError);
  });

  it('refuses to send the Canvas token over plain HTTP', () => {
    expect(() => loadCanvasConfig({ ...canvasEnv, CANVAS_BASE_URL: 'http://canvas.example.edu' })).toThrow(ConfigError);
  });

  it('names missing settings without echoing values', () => {
    try {
      loadGoogleConfig({ GOOGLE_DOMAIN: 'example.edu', GOOGLE_CLIENT_SECRET: 'super-secret' });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toMatch(/GOOGLE_CLIENT_ID, GOOGLE_REFRESH_TOKEN/);
      expect((e as Error).message).not.toContain('super-secret');
    }
  });

  it.each([
    [{ ...canvasEnv, CANVAS_TERM_IDS: '117;DROP' }],
    [{ ...canvasEnv, CANVAS_ACCOUNT_ID: '../1' }],
  ])('rejects malformed Canvas settings', (env) => expect(() => loadCanvasConfig(env)).toThrow(ConfigError));

  it('parses GRADES_ENABLED strictly and defaults it off', () => {
    expect(loadPipelineConfig({}).grades).toBe(false);
    expect(loadPipelineConfig({ GRADES_ENABLED: 'True' }).grades).toBe(true);
    expect(loadPipelineConfig({ GRADES_ENABLED: 'false' }).grades).toBe(false);
    expect(() => loadPipelineConfig({ GRADES_ENABLED: 'yes' })).toThrow(ConfigError);
  });

  it('rejects an invalid Google domain and out-of-range numbers', () => {
    expect(() => loadGoogleConfig({ ...googleEnv, GOOGLE_DOMAIN: 'example' })).toThrow(ConfigError);
    expect(() => loadPipelineConfig({ RETENTION_COUNT: '0' })).toThrow(ConfigError);
  });
});
