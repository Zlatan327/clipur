import 'dotenv/config';
import fs from 'fs';
import { put } from '@vercel/blob';

async function testUpload() {
  const filePath = 'tmp/test-clip.mp4';
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const fileBuffer = fs.readFileSync(filePath);
  console.log(`Uploading ${filePath} (${fileBuffer.length} bytes) to Vercel Blob...`);

  const blob = await put('clips/test-clip.mp4', fileBuffer, {
    access: 'public',
    contentType: 'video/mp4',
  });

  console.log('✅ Upload successful!');
  console.log('Blob URL:', blob.url);
  console.log('Download URL:', blob.downloadUrl);
}

testUpload().catch(console.error);
