import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function loadDotEnv() {
  const envPath = join(rootDir, '.env');
  let raw = '';
  try {
    raw = await readFile(envPath, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function parseArgs(argv) {
  const result = {
    provider: undefined,
    profileId: undefined,
    checkOnly: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--provider=')) result.provider = arg.slice('--provider='.length).trim().toLowerCase();
    else if (arg.startsWith('--profile-id=')) result.profileId = arg.slice('--profile-id='.length).trim();
    else if (arg === '--check-only') result.checkOnly = true;
  }
  return result;
}

async function main() {
  await loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const envEngine = (process.env.BROWSER_ENGINE || 'morelogin').trim().toLowerCase();
  const providerName = args.provider || (envEngine === 'adspower' ? 'adspower' : 'morelogin');
  if (providerName !== 'morelogin' && providerName !== 'adspower') {
    throw new Error(`Unsupported provider "${providerName}". Expected morelogin or adspower.`);
  }

  const runtime = require(join(rootDir, 'packages', 'browser-runtime', 'dist', 'index.js'));
  const patchright = require(join(rootDir, 'packages', 'browser-runtime', 'node_modules', 'patchright'));

  const provider = providerName === 'morelogin'
    ? new runtime.MoreLoginProvider({
        baseUrl: process.env.MORELOGIN_API_URL || 'http://127.0.0.1:40000',
        apiToken: process.env.MORELOGIN_API_TOKEN || undefined,
        osType: process.env.MORELOGIN_OS_TYPE || (process.platform === 'linux' ? 'linux' : 'windows'),
      })
    : new runtime.AdsPowerProvider({
        baseUrl: process.env.ADSPOWER_API_URL || 'http://127.0.0.1:50325',
        apiKey: process.env.ADSPOWER_API_KEY || undefined,
        groupId: process.env.ADSPOWER_GROUP_ID || '0',
      });

  console.log(`[smoke] Checking ${provider.name} Local API health...`);
  const health = await provider.healthCheck();
  console.log(`[smoke] Health: ok=${health.ok} message="${health.message ?? ''}"`);
  if (!health.ok) {
    console.error(`[smoke] ${provider.name} Local API is not reachable or returned an error.`);
    if (provider.name === 'morelogin') {
      console.error('  -> Open the MoreLogin client, log in, and enable Settings -> Local API (default http://127.0.0.1:40000).');
    } else {
      console.error('  -> Start AdsPower (or adspower_global --headless=true --api-key=...) on http://127.0.0.1:50325.');
    }
    process.exit(1);
  }

  if (args.checkOnly) {
    console.log('[smoke] --check-only completed successfully.');
    return;
  }

  const outDir = join(rootDir, '.local', 'provider-smoke');
  await mkdir(outDir, { recursive: true });

  const externalProfileId = await provider.ensureProfile({
    profileId: `smoke-${provider.name}`,
    name: `Socio Smoke (${provider.name})`,
    externalProfileId: args.profileId,
  });
  console.log(`[smoke] Profile ID (${provider.name}): ${externalProfileId}`);

  let browser;
  try {
    const headless = process.env.BROWSER_HEADLESS === 'true';
    const started = await provider.startProfile({ externalProfileId, headless });
    console.log(`[smoke] Started CDP endpoint: ${started.cdpEndpoint}`);

    browser = await patchright.chromium.connectOverCDP(started.cdpEndpoint, { timeout: 45_000 });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = context.pages()[0] ?? (await context.newPage());

    // Verify CDP screencast frames work (required by Socio Bot RemoteBrowser UI).
    const cdp = await context.newCDPSession(page);
    let framesReceived = 0;
    cdp.on('Page.screencastFrame', async (event) => {
      framesReceived += 1;
      await cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });

    await page.goto('https://scanbrowser.net/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(8_000);
    const scanShot = join(outDir, `${provider.name}-scanbrowser.png`);
    await page.screenshot({ path: scanShot, fullPage: true });
    const scanSummary = await page.evaluate(() => document.body?.innerText?.replace(/\s+/g, ' ').slice(0, 400) ?? '');
    console.log(`[smoke] scanbrowser.net title="${await page.title()}" frames=${framesReceived} screenshot=${scanShot}`);
    console.log(`[smoke] scanbrowser.net snippet: ${scanSummary}`);

    await page.goto('https://ipfighter.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(8_000);
    const ipShot = join(outDir, `${provider.name}-ipfighter.png`);
    await page.screenshot({ path: ipShot, fullPage: true });
    const ipSummary = await page.evaluate(() => document.body?.innerText?.replace(/\s+/g, ' ').slice(0, 400) ?? '');
    console.log(`[smoke] ipfighter.com title="${await page.title()}" screenshot=${ipShot}`);
    console.log(`[smoke] ipfighter.com snippet: ${ipSummary}`);

    await cdp.send('Page.stopScreencast').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
    if (framesReceived < 1) {
      throw new Error('Expected at least 1 CDP screencast frame for RemoteBrowser compatibility');
    }
    console.log(`[smoke] PASS: CDP + screencast (${framesReceived} frames) + checks completed.`);
  } finally {
    await browser?.close().catch(() => undefined);
    await provider.stopProfile(externalProfileId).catch((error) => {
      console.warn(`[smoke] stopProfile warning: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

main().catch((error) => {
  console.error('[smoke] FAILED:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
