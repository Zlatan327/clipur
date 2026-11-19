import muxjs from 'mux.js';

export function transmuxTsToMp4(tsBuffers: Buffer[]): Promise<Buffer> {
  const validBuffers = tsBuffers.filter((b) => b && b.length > 0);
  if (validBuffers.length === 0) {
    return Promise.resolve(Buffer.alloc(0));
  }

  return new Promise((resolve, reject) => {
    try {
      const transmuxer = new muxjs.mp4.Transmuxer({
        remux: true,
        keepOriginalTimestamps: false,
      });

      const chunks: Buffer[] = [];
      let initSegmentAdded = false;

      transmuxer.on('data', (segment: { initSegment?: Uint8Array; data: Uint8Array }) => {
        if (segment.initSegment && !initSegmentAdded) {
          chunks.push(Buffer.from(segment.initSegment));
          initSegmentAdded = true;
        }
        if (segment.data) {
          chunks.push(Buffer.from(segment.data));
        }
      });

      transmuxer.on('done', () => {
        const fullMp4 = Buffer.concat(chunks);
        resolve(fullMp4);
      });

      // Feed each ts buffer
      for (const buf of tsBuffers) {
        transmuxer.push(new Uint8Array(buf));
      }

      transmuxer.flush();
    } catch (err) {
      reject(err);
    }
  });
}
