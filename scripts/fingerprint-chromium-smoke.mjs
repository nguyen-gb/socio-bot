import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BrowserRuntime } from '../packages/browser-runtime/dist/index.js';

const DEFAULT_EXECUTABLE = resolve(
  '.local/fingerprint-chromium/150.0.7871.186/ungoogled-chromium_150.0.7871.186-1.1_windows_x64/chrome.exe',
);

const argEngine = process.argv.find((arg) => arg.startsWith('--engine='))?.slice('--engine='.length);
const engine = argEngine === 'fingerprint-chromium' ? 'fingerprint-chromium' : 'chrome';
const executablePath = process.env.BROWSER_EXECUTABLE_PATH?.trim() || DEFAULT_EXECUTABLE;
const skipLiveSites = process.argv.includes('--skip-live');

async function collectSignals(page) {
  return page.evaluate(async () => {
    const video = document.createElement('video');
    const audio = document.createElement('audio');
    const h264 = video.canPlayType('video/mp4; codecs="avc1.42E01E"');
    const aac = audio.canPlayType('audio/mp4; codecs="mp4a.40.2"');

    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 60;
    const ctx = canvas.getContext('2d');
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillStyle = '#f60';
    ctx.fillRect(10, 10, 100, 30);
    ctx.fillStyle = '#069';
    ctx.fillText('SocioBot FP Test 123!', 2, 15);
    const canvasDataUrl = canvas.toDataURL();

    const glCanvas = document.createElement('canvas');
    const gl = glCanvas.getContext('webgl') || glCanvas.getContext('experimental-webgl');
    const dbg = gl ? gl.getExtension('WEBGL_debug_renderer_info') : null;
    const webglVendor = gl && dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null;
    const webglRenderer = gl && dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null;

    let audioSum = 0;
    try {
      const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      const oac = new OfflineCtx(1, 4410, 44100);
      const osc = oac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = 1000;
      const comp = oac.createDynamicsCompressor();
      osc.connect(comp);
      comp.connect(oac.destination);
      osc.start(0);
      const rendered = await oac.startRendering();
      const samples = rendered.getChannelData(0);
      for (let i = 0; i < samples.length; i += 1) audioSum += Math.abs(samples[i]);
    } catch {
      audioSum = -1;
    }

    let workerSignals = null;
    try {
      const workerCode = `self.onmessage = () => {
        self.postMessage({
          hardwareConcurrency: navigator.hardwareConcurrency,
          deviceMemory: navigator.deviceMemory ?? null,
          userAgent: navigator.userAgent,
          language: navigator.language,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
      };`;
      const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: 'application/javascript' }));
      workerSignals = await new Promise((resolveWorker, rejectWorker) => {
        const w = new Worker(blobUrl);
        w.onmessage = (event) => { URL.revokeObjectURL(blobUrl); w.terminate(); resolveWorker(event.data); };
        w.onerror = (err) => { URL.revokeObjectURL(blobUrl); w.terminate(); rejectWorker(err); };
        w.postMessage('ping');
      });
    } catch (error) {
      workerSignals = { error: String(error) };
    }

    const hints = navigator.userAgentData
      ? await navigator.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'uaFullVersion', 'brands']).catch(() => null)
      : null;

    return {
      h264,
      aac,
      canvasDataUrl,
      webglVendor,
      webglRenderer,
      audioSum,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory ?? null,
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      language: navigator.language,
      languages: [...navigator.languages],
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      colorDepth: screen.colorDepth,
      toStringNative: Function.prototype.toString.toString().includes('[native code]'),
      brands: navigator.userAgentData?.brands ?? null,
      hints,
      workerSignals,
    };
  });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

async function verifyCdpScreencast(session) {
  const cdp = await session.context.newCDPSession(session.page);
  try {
    const layout = await cdp.send('Page.getLayoutMetrics');
    const frameReceived = await new Promise((resolveFrame) => {
      const timer = setTimeout(() => resolveFrame(false), 5000);
      cdp.once('Page.screencastFrame', async (event) => {
        clearTimeout(timer);
        await cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
        resolveFrame(typeof event.data === 'string' && event.data.length > 50);
      });
      void cdp.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
    });
    await cdp.send('Page.stopScreencast').catch(() => undefined);
    return {
      hasLayoutMetrics: Boolean(layout?.cssLayoutViewport?.clientWidth || layout?.layoutViewport?.clientWidth),
      screencastFrameReceived: frameReceived,
    };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function inspectLiveSites(session, reportDir, tag) {
  const results = {};

  const scanPage = await session.context.newPage();
  try {
    await scanPage.goto('https://scanbrowser.net/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await scanPage.waitForTimeout(12_000);
    await scanPage.screenshot({ path: join(reportDir, `scanbrowser-${tag}.png`), fullPage: true });
    results.scanbrowser = await scanPage.evaluate(() => {
      const text = (document.body?.innerText ?? '').replace(/\r/g, '');
      const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
      return {
        title: document.title,
        summary: lines.slice(0, 45),
      };
    });
  } catch (error) {
    results.scanbrowser = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await scanPage.close().catch(() => undefined);
  }

  const ipPage = await session.context.newPage();
  try {
    await ipPage.goto('https://ipfighter.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await ipPage.waitForTimeout(10_000);
    await ipPage.screenshot({ path: join(reportDir, `ipfighter-${tag}.png`), fullPage: true });
    results.ipfighter = await ipPage.evaluate(() => {
      const text = (document.body?.innerText ?? '').replace(/\r/g, '');
      const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
      return {
        title: document.title,
        findings: lines.filter((line) => /timezone|dns|webrtc|proxy|residential|score|%|mismatch|leak/i.test(line)).slice(0, 40),
      };
    });
  } catch (error) {
    results.ipfighter = { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await ipPage.close().catch(() => undefined);
  }

  return results;
}

async function main() {
  const reportDir = resolve('.local', 'fingerprint-smoke');
  await mkdir(reportDir, { recursive: true });
  const tempRoot = await mkdtemp(join(tmpdir(), 'socio-fp-smoke-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>fp-smoke</title></head><body><h1>Socio Fingerprint Smoke</h1></body></html>');
  });
  await new Promise((resolveServer) => server.listen(0, '127.0.0.1', resolveServer));
  const port = server.address().port;
  const localUrl = `http://127.0.0.1:${port}/`;

  const runtime = new BrowserRuntime(tempRoot, 2, Buffer.alloc(32, 7));
  const report = { engine, executablePath: engine === 'fingerprint-chromium' ? executablePath : 'channel:chrome', checks: {} };
  const engineOptions = engine === 'fingerprint-chromium'
    ? {
        engine: 'fingerprint-chromium',
        executablePath,
        // Avoid the 150.0.7871.186 Windows Canvas 2D renderer crash when canvas spoofing is active.
        fingerprintDisableSpoofing: process.env.BROWSER_FINGERPRINT_DISABLE_SPOOFING?.trim() || 'canvas',
      }
    : {
        engine: 'chrome',
        emulateFingerprint: false,
      };

  try {
    const a1 = await runtime.openProfile({
      profileId: 'smoke-profile-a',
      ...engineOptions,
      fingerprintSeed: 100001,
      headless: false,
      localeEnvironment: {
        locale: 'vi-VN',
        languages: ['vi-VN', 'vi'],
        timezoneId: 'Asia/Ho_Chi_Minh',
        source: 'proxy-ip',
      },
    });
    await a1.page.goto(localUrl);
    const sigA1 = await collectSignals(a1.page);
    const cdpA1 = await verifyCdpScreencast(a1);
    await a1.close();

    const a2 = await runtime.openProfile({
      profileId: 'smoke-profile-a',
      ...engineOptions,
      fingerprintSeed: 100001,
      headless: false,
      localeEnvironment: {
        locale: 'vi-VN',
        languages: ['vi-VN', 'vi'],
        timezoneId: 'Asia/Ho_Chi_Minh',
        source: 'proxy-ip',
      },
    });
    await a2.page.goto(localUrl);
    const sigA2 = await collectSignals(a2.page);
    await a2.close();

    const hashA1 = sha256(sigA1.canvasDataUrl);
    const hashA2 = sha256(sigA2.canvasDataUrl);

    assert.equal(sigA1.h264, 'probably', 'H.264 codec must be supported');
    assert.equal(sigA1.aac, 'probably', 'AAC codec must be supported');
    assert.equal(sigA1.webdriver, false, 'navigator.webdriver must be false');
    assert.equal(sigA1.toStringNative, true, 'Function.prototype.toString must remain native');
    assert.equal(sigA1.workerSignals?.hardwareConcurrency, sigA1.hardwareConcurrency, 'Worker hardwareConcurrency must match main window');
    assert.equal(sigA1.workerSignals?.deviceMemory, sigA1.deviceMemory, 'Worker deviceMemory must match main window');
    assert.equal(sigA1.workerSignals?.timezone, sigA1.timezone, 'Worker timezone must match main window');
    assert.equal(cdpA1.hasLayoutMetrics, true, 'CDP Page.getLayoutMetrics must succeed');
    assert.equal(cdpA1.screencastFrameReceived, true, 'CDP Page.startScreencast must deliver frames');
    assert.equal(hashA1, hashA2, 'Reopen must preserve canvas hash');
    assert.equal(sigA1.audioSum, sigA2.audioSum, 'Reopen must preserve audio sum');
    assert.equal(sigA1.hardwareConcurrency, sigA2.hardwareConcurrency, 'Reopen must preserve CPU cores');

    report.checks.local = {
      h264: sigA1.h264,
      aac: sigA1.aac,
      webdriver: sigA1.webdriver,
      toStringNative: sigA1.toStringNative,
      colorDepth: sigA1.colorDepth,
      timezone: sigA1.timezone,
      language: sigA1.language,
      canvasHashRun1: hashA1,
      canvasHashRun2: hashA2,
      audioSumRun1: sigA1.audioSum,
      audioSumRun2: sigA2.audioSum,
      cpu: sigA1.hardwareConcurrency,
      ram: sigA1.deviceMemory,
      webglVendor: sigA1.webglVendor,
      webglRenderer: sigA1.webglRenderer,
      workerMatches: true,
      cdp: cdpA1,
    };

    if (!skipLiveSites) {
      const liveSession = await runtime.openProfile({
        profileId: 'smoke-profile-live',
        ...engineOptions,
        fingerprintSeed: 200002,
        headless: false,
        localeEnvironment: {
          locale: 'vi-VN',
          languages: ['vi-VN', 'vi'],
          timezoneId: 'Asia/Ho_Chi_Minh',
          source: 'proxy-ip',
        },
      });
      report.checks.live = await inspectLiveSites(liveSession, reportDir, engine);
      await liveSession.close();
    }

    await writeFile(join(reportDir, `report-${engine}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await runtime.closeAll();
    await new Promise((resolveServer) => server.close(resolveServer));
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
