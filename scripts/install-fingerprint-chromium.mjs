import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_VERSION = '150.0.7871.186';

function parseArgs(argv) {
  let version = process.env.FINGERPRINT_CHROMIUM_VERSION?.trim() || DEFAULT_VERSION;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version' && argv[i + 1]) {
      version = argv[i + 1].trim();
      i += 1;
    } else if (arg?.startsWith('--version=')) {
      version = arg.slice('--version='.length).trim();
    }
  }
  return { version };
}

function releaseAsset(version) {
  if (process.arch !== 'x64') {
    throw new Error(`Unsupported CPU architecture for fingerprint-chromium: ${process.arch}`);
  }
  if (process.platform === 'win32') {
    const fileName = `ungoogled-chromium_${version}-1.1_windows_x64.zip`;
    return {
      fileName,
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/${version}/${fileName}`,
      candidates: ['chrome.exe', 'chromium.exe'],
    };
  }
  if (process.platform === 'linux') {
    const fileName = `ungoogled-chromium-${version}-1-x86_64_linux.tar.xz`;
    return {
      fileName,
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/${version}/${fileName}`,
      candidates: ['chrome', 'chromium'],
    };
  }
  throw new Error(`Unsupported platform for fingerprint-chromium installer: ${process.platform}`);
}

async function findExecutable(rootDir, candidates, depth = 0) {
  if (depth > 3) return undefined;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.isFile() && candidates.includes(entry.name.toLowerCase())) {
      const fullPath = join(rootDir, entry.name);
      try {
        await access(fullPath);
        return fullPath;
      } catch {
        // Keep searching.
      }
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nested = await findExecutable(join(rootDir, entry.name), candidates, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

async function downloadFile(url, destination) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'socio-bot-installer' },
  });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  const readable = Readable.fromWeb(response.body);
  await pipeline(readable, createWriteStream(destination));
}

async function extractArchive(archivePath, targetDir) {
  if (process.platform === 'win32') {
    const escapedArchive = archivePath.replace(/'/g, "''");
    const escapedTarget = targetDir.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${escapedArchive}' -DestinationPath '${escapedTarget}' -Force`,
      ],
      { windowsHide: true, timeout: 180_000 },
    );
    return;
  }
  await execFileAsync('tar', ['-xJf', archivePath, '-C', targetDir], { timeout: 180_000 });
}

async function main() {
  const { version } = parseArgs(process.argv.slice(2));
  const asset = releaseAsset(version);
  const baseDir = resolve('.local', 'fingerprint-chromium');
  const installDir = join(baseDir, version);

  const existing = await findExecutable(installDir, asset.candidates);
  if (existing) {
    console.log(existing);
    return;
  }

  await mkdir(baseDir, { recursive: true });
  await mkdir(installDir, { recursive: true });
  const archivePath = join(baseDir, `${process.pid}-${asset.fileName}`);
  try {
    console.error(`Downloading fingerprint-chromium ${version} from ${asset.url}...`);
    await downloadFile(asset.url, archivePath);
    console.error(`Extracting into ${installDir}...`);
    await extractArchive(archivePath, installDir);
  } finally {
    await rm(archivePath, { force: true }).catch(() => undefined);
  }

  const executable = await findExecutable(installDir, asset.candidates);
  if (!executable) {
    throw new Error(`Extraction finished but no ${asset.candidates.join('/')} found in ${installDir}`);
  }
  console.log(executable);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
