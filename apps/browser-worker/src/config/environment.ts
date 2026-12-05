import { hostname } from 'node:os';

export interface WorkerEnvironment {
  nodeEnv: string;
  workerName: string;
  workerVersion: string;
  profileRoot: string;
  artifactRoot: string;
  objectStorageRoot: string;
  objectStorageDriver: 'local' | 's3';
  profileEncryptionKey: string;
  secretRoot: string;
  browserSlots: number;
  browserHeadless: boolean;
  /** Time to leave Chromium open after an action result before closing it. */
  browserCloseDelayMs: number;
  /** Maximum time a single browser action may run before a safe teardown. */
  browserTaskTimeoutMs: number;
  browserChannel?: string;
  browserEngine: 'chrome' | 'fingerprint-chromium' | 'morelogin' | 'adspower';
  browserExecutablePath?: string;
  browserFingerprintDisableSpoofing?: string;
  browserUseXvfb: boolean;
  moreLoginApiUrl: string;
  moreLoginApiToken?: string;
  moreLoginOsType: 'windows' | 'macos' | 'linux';
  adsPowerApiUrl: string;
  adsPowerApiKey?: string;
  adsPowerGroupId: string;
  browserLocale?: string;
  browserTimezoneId?: string;
  browserColorScheme?: 'light' | 'dark' | 'no-preference';
  browserViewport?: { width: number; height: number } | null;
  browserFingerprintEmulation: boolean;
  /** Diagnostic screenshots are opt-in and should remain disabled in production. */
  captureStepScreenshots: boolean;
  anticaptchaApiKey?: string;
  anticaptchaApiUrl: string;
  anticaptchaRecognitionUrl: string;
  anticaptchaResultUrl: string;
  anticaptchaApiTransport: 'json' | 'multipart';
  anticaptchaAutoSolve: boolean;
  anticaptchaTimeoutMs: number;
  anticaptchaTikTokRotateInvert: boolean;
  anticaptchaTikTokRotateMode: 'ratio' | 'degrees';
  /** Search provider used by TikTok product tests; live is the production-safe default. */
  tiktokSearchMode: 'live' | 'fixture';
  tiktokSearchFixtureScenario: 'success' | 'empty' | 'challenge';
  redisUrl: string;
  profileLeaseTtlMs: number;
  remoteSessionPort: number;
  remoteSessionPublicUrl: string;
  remoteSessionSecret: string;
  remoteSessionRedisRelay: boolean;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3ForcePathStyle: boolean;
  temporalAddress: string;
  temporalNamespace: string;
  temporalTaskQueue: string;
}

export function loadEnvironment(): WorkerEnvironment {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const remoteSessionSecret =
    process.env.REMOTE_SESSION_SECRET ??
    (nodeEnv === 'development'
      ? 'local-remote-session-secret-change-me'
      : '');
  if (remoteSessionSecret.length < 32) {
    throw new Error('REMOTE_SESSION_SECRET must contain at least 32 characters');
  }
  const profileEncryptionKey =
    process.env.PROFILE_ENCRYPTION_KEY ??
    (nodeEnv === 'development'
      ? 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='
      : '');
  if (Buffer.from(profileEncryptionKey, 'base64').length !== 32) {
    throw new Error('PROFILE_ENCRYPTION_KEY must encode exactly 32 bytes');
  }
  const objectStorageDriver = process.env.OBJECT_STORAGE_DRIVER ?? 'local';
  if (objectStorageDriver !== 'local' && objectStorageDriver !== 's3') {
    throw new Error('OBJECT_STORAGE_DRIVER must be local or s3');
  }
  const tiktokSearchMode = enumValue(
    process.env.TIKTOK_SEARCH_MODE,
    ['live', 'fixture'] as const,
    'live',
  );
  const tiktokSearchFixtureScenario = enumValue(
    process.env.TIKTOK_SEARCH_FIXTURE_SCENARIO,
    ['success', 'empty', 'challenge'] as const,
    'success',
  );
  if (nodeEnv === 'production' && tiktokSearchMode === 'fixture') {
    throw new Error('TIKTOK_SEARCH_MODE=fixture is only allowed outside production');
  }
  const engineConfig = loadBrowserEngineConfig();
  return {
    nodeEnv,
    workerName:
      process.env.WORKER_NAME ?? `${hostname()}-${process.pid.toString()}`,
    workerVersion: process.env.WORKER_VERSION ?? '0.1.0',
    profileRoot: process.env.PROFILE_ROOT ?? './profiles',
    artifactRoot: process.env.ARTIFACT_ROOT ?? './artifacts',
    objectStorageRoot: process.env.OBJECT_STORAGE_ROOT ?? './object-storage',
    objectStorageDriver,
    profileEncryptionKey,
    secretRoot: process.env.SECRET_ROOT ?? './secrets',
    browserSlots: positiveInteger(process.env.BROWSER_MAX_SLOTS, 4),
    // Keep the execution mode deterministic by deployment environment while
    // allowing an explicit deployment override. External antidetect providers
    // and Xvfb runs default to headful (false) so Chrome/antidetect kernels do
    // not expose detectable --headless flags and CDP screencasting stays live.
    browserHeadless: booleanValue(
      process.env.BROWSER_HEADLESS,
      engineConfig.browserEngine === 'morelogin'
        || engineConfig.browserEngine === 'adspower'
        || engineConfig.browserUseXvfb
        ? false
        : nodeEnv === 'production',
    ),
    // Give Facebook's UI a short settling window after submit/confirmation
    // and before profile teardown. Override per deployment when a slower
    // connection needs more time (for example BROWSER_CLOSE_DELAY_MS=10000).
    browserCloseDelayMs: positiveInteger(process.env.BROWSER_CLOSE_DELAY_MS, 5_000),
    browserTaskTimeoutMs: browserTaskTimeout(process.env.BROWSER_TASK_TIMEOUT_MS),
    browserChannel: optionalString(process.env.BROWSER_CHANNEL) ?? 'chrome',
    ...engineConfig,
    browserLocale: browserLocale(process.env.BROWSER_LOCALE),
    browserTimezoneId: browserTimezone(process.env.BROWSER_TIMEZONE_ID),
    browserColorScheme: optionalEnumValue(
      process.env.BROWSER_COLOR_SCHEME,
      ['light', 'dark', 'no-preference'] as const,
    ),
    browserViewport: browserViewport(process.env.BROWSER_VIEWPORT),
    browserFingerprintEmulation: booleanValue(
      process.env.BROWSER_FINGERPRINT_EMULATION,
      false,
    ),
    captureStepScreenshots: booleanValue(process.env.CAPTURE_STEP_SCREENSHOTS, false),
    anticaptchaApiKey: optionalString(process.env.ANTICAPTCHA_API_KEY),
    anticaptchaApiUrl: anticaptchaApiUrl(process.env.ANTICAPTCHA_API_URL),
    anticaptchaRecognitionUrl: anticaptchaEndpoint(
      process.env.ANTICAPTCHA_RECOGNITION_URL,
      'https://anticaptcha.top/in.php',
      'ANTICAPTCHA_RECOGNITION_URL',
    ),
    anticaptchaResultUrl: anticaptchaEndpoint(
      process.env.ANTICAPTCHA_RESULT_URL,
      'https://anticaptcha.top/res.php',
      'ANTICAPTCHA_RESULT_URL',
    ),
    anticaptchaApiTransport: enumValue(
      process.env.ANTICAPTCHA_API_TRANSPORT,
      ['json', 'multipart'] as const,
      'json',
    ),
    anticaptchaAutoSolve: anticaptchaAutoSolve(
      process.env.ANTICAPTCHA_AUTO_SOLVE,
      process.env.ANTICAPTCHA_API_KEY,
    ),
    anticaptchaTimeoutMs: positiveInteger(
      process.env.ANTICAPTCHA_TIMEOUT_MS,
      30_000,
    ),
    anticaptchaTikTokRotateInvert: booleanValue(
      process.env.ANTICAPTCHA_TIKTOK_ROTATE_INVERT,
      false,
    ),
    anticaptchaTikTokRotateMode: enumValue(
      process.env.ANTICAPTCHA_TIKTOK_ROTATE_MODE,
      ['ratio', 'degrees'] as const,
      'degrees',
    ),
    tiktokSearchMode,
    tiktokSearchFixtureScenario,
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    profileLeaseTtlMs: positiveInteger(
      process.env.PROFILE_LEASE_TTL_MS,
      20 * 60 * 1_000,
    ),
    remoteSessionPort: positiveInteger(process.env.REMOTE_SESSION_PORT, 3010),
    remoteSessionPublicUrl:
      process.env.REMOTE_SESSION_PUBLIC_URL ?? 'ws://localhost:3010',
    remoteSessionSecret,
    remoteSessionRedisRelay: booleanValue(
      process.env.REMOTE_SESSION_REDIS_RELAY,
      false,
    ),
    s3Endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    s3Region: process.env.S3_REGION ?? 'us-east-1',
    s3Bucket: process.env.S3_BUCKET ?? 'socio-assets',
    s3AccessKey: process.env.S3_ACCESS_KEY ?? 'socio',
    s3SecretKey: process.env.S3_SECRET_KEY ?? 'replace-me',
    s3ForcePathStyle: booleanValue(process.env.S3_FORCE_PATH_STYLE, true),
    temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
    temporalNamespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
    temporalTaskQueue:
      // Keep the local fallback aligned with docker/.env.example so a worker
      // started from its package directory still polls the API's queue.
      process.env.TEMPORAL_TASK_QUEUE ?? 'browser-automation',
  };
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Expected a positive integer, received ${value}`);
  }
  return parsed;
}

function browserTaskTimeout(value: string | undefined): number {
  const timeoutMs = positiveInteger(value, 15 * 60_000);
  // Keep the configurable task deadline aligned with the Temporal activity
  // budget. Browser teardown is separately bounded and always runs in the
  // deadline's finally path.
  if (timeoutMs < 30_000 || timeoutMs > 15 * 60_000) {
    throw new Error('BROWSER_TASK_TIMEOUT_MS must be between 30000 and 900000');
  }
  return timeoutMs;
}

function booleanValue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Expected true or false, received ${value}`);
}

function optionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function anticaptchaApiUrl(value: string | undefined): string {
  const endpoint = optionalString(value) ?? 'https://anticaptcha.top/api/captcha';
  return anticaptchaEndpoint(endpoint, endpoint, 'ANTICAPTCHA_API_URL');
}

function anticaptchaEndpoint(value: string | undefined, fallback: string, name: string): string {
  const endpoint = optionalString(value) ?? fallback;
  let parsed: URL;
  try { parsed = new URL(endpoint); }
  catch { throw new Error(`Invalid ${name}`); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`${name} must use http or https`);
  }
  return parsed.toString().replace(/\/$/, '');
}

function anticaptchaAutoSolve(value: string | undefined, apiKey: string | undefined): boolean {
  const enabled = booleanValue(value, false);
  if (enabled && !optionalString(apiKey)) {
    throw new Error('ANTICAPTCHA_API_KEY is required when ANTICAPTCHA_AUTO_SOLVE=true');
  }
  return enabled;
}

function enumValue<const T extends readonly string[]>(
  value: string | undefined,
  allowed: T,
  fallback: T[number],
): T[number] {
  const resolved = value ?? fallback;
  if (!allowed.includes(resolved)) {
    throw new Error(`Expected one of ${allowed.join(', ')}, received ${resolved}`);
  }
  return resolved as T[number];
}

function optionalEnumValue<const T extends readonly string[]>(
  value: string | undefined,
  allowed: T,
): T[number] | undefined {
  const normalized = optionalString(value);
  if (!normalized) return undefined;
  if (!allowed.includes(normalized)) {
    throw new Error(`Expected one of ${allowed.join(', ')}, received ${normalized}`);
  }
  return normalized as T[number];
}

/** Fail fast on invalid standard browser settings instead of repeatedly
 * failing task launches and retrying a broken configuration. */
function browserLocale(value: string | undefined): string | undefined {
  const locale = optionalString(value);
  if (!locale) return undefined;
  try { return Intl.getCanonicalLocales(locale)[0]; }
  catch { throw new Error(`Invalid BROWSER_LOCALE: ${locale}`); }
}

function browserTimezone(value: string | undefined): string | undefined {
  const timezone = optionalString(value);
  if (!timezone) return undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch { throw new Error(`Invalid BROWSER_TIMEZONE_ID: ${timezone}`); }
  return timezone;
}

function browserViewport(
  value: string | undefined,
): { width: number; height: number } | null | undefined {
  const viewport = optionalString(value);
  if (!viewport) return undefined;
  if (viewport === 'auto') return null;
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(viewport);
  if (!match) throw new Error('Invalid BROWSER_VIEWPORT: expected auto or WIDTHxHEIGHT');
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 640 || width > 3840 || height < 480 || height > 2160) {
    throw new Error('Invalid BROWSER_VIEWPORT: width must be 640..3840 and height 480..2160');
  }
  return { width, height };
}

const ALLOWED_SPOOFING_DOMAINS = new Set(['font', 'audio', 'canvas', 'clientrects', 'gpu']);

function loadBrowserEngineConfig(): {
  browserEngine: 'chrome' | 'fingerprint-chromium' | 'morelogin' | 'adspower';
  browserExecutablePath?: string;
  browserFingerprintDisableSpoofing?: string;
  browserUseXvfb: boolean;
  moreLoginApiUrl: string;
  moreLoginApiToken?: string;
  moreLoginOsType: 'windows' | 'macos' | 'linux';
  adsPowerApiUrl: string;
  adsPowerApiKey?: string;
  adsPowerGroupId: string;
} {
  const browserEngine = enumValue(
    optionalString(process.env.BROWSER_ENGINE),
    ['chrome', 'fingerprint-chromium', 'morelogin', 'adspower'] as const,
    'chrome',
  );
  const browserExecutablePath = optionalString(process.env.BROWSER_EXECUTABLE_PATH);
  if (browserEngine === 'fingerprint-chromium' && !browserExecutablePath) {
    throw new Error('BROWSER_EXECUTABLE_PATH is required when BROWSER_ENGINE=fingerprint-chromium');
  }
  const rawDisableSpoofing = optionalString(process.env.BROWSER_FINGERPRINT_DISABLE_SPOOFING);
  let browserFingerprintDisableSpoofing: string | undefined;
  if (rawDisableSpoofing) {
    const tokens = rawDisableSpoofing.split(',').map((token) => token.trim().toLowerCase()).filter(Boolean);
    for (const token of tokens) {
      if (!ALLOWED_SPOOFING_DOMAINS.has(token)) {
        throw new Error(`Invalid BROWSER_FINGERPRINT_DISABLE_SPOOFING token: ${token}`);
      }
    }
    browserFingerprintDisableSpoofing = [...new Set(tokens)].join(',');
  }
  const browserUseXvfb = booleanValue(optionalString(process.env.BROWSER_USE_XVFB), false);
  const moreLoginApiUrl = anticaptchaEndpoint(
    process.env.MORELOGIN_API_URL,
    'http://127.0.0.1:40000',
    'MORELOGIN_API_URL',
  );
  const moreLoginApiToken = optionalString(process.env.MORELOGIN_API_TOKEN);
  const moreLoginOsType = enumValue(
    optionalString(process.env.MORELOGIN_OS_TYPE),
    ['windows', 'macos', 'linux'] as const,
    'windows',
  );
  const adsPowerApiUrl = anticaptchaEndpoint(
    process.env.ADSPOWER_API_URL,
    'http://127.0.0.1:50325',
    'ADSPOWER_API_URL',
  );
  const adsPowerApiKey = optionalString(process.env.ADSPOWER_API_KEY);
  const adsPowerGroupId = optionalString(process.env.ADSPOWER_GROUP_ID) ?? '0';
  return {
    browserEngine,
    browserExecutablePath,
    browserFingerprintDisableSpoofing,
    browserUseXvfb,
    moreLoginApiUrl,
    moreLoginApiToken,
    moreLoginOsType,
    adsPowerApiUrl,
    adsPowerApiKey,
    adsPowerGroupId,
  };
}
