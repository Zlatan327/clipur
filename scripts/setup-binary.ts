import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';

async function downloadYtDlp() {
  const binDir = path.resolve('bin');
  if (!fs.existsSync(binDir)) fs.mkdirSync(binDir, { recursive: true });

  const targetPath = path.join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  if (fs.existsSync(targetPath)) {
    console.log('yt-dlp already exists at', targetPath);
    return targetPath;
  }

  const url =
    process.platform === 'win32'
      ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
      : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

  console.log(`Downloading yt-dlp binary from ${url}...`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed: ${response.statusText}`);
  if (!response.body) throw new Error('No body in response');

  const fileStream = fs.createWriteStream(targetPath);
  // @ts-ignore
  await pipeline(response.body, fileStream);

  if (process.platform !== 'win32') {
    fs.chmodSync(targetPath, 0o755);
  }

  console.log(`yt-dlp downloaded successfully to ${targetPath}`);
  return targetPath;
}

downloadYtDlp().catch(console.error);
