declare module 'mux.js' {
  interface TransmuxerSegment {
    initSegment?: Uint8Array;
    data: Uint8Array;
  }

  interface TransmuxerOptions {
    remux?: boolean;
    keepOriginalTimestamps?: boolean;
    [key: string]: unknown;
  }

  export class Transmuxer {
    constructor(options?: TransmuxerOptions);
    on(event: 'data', callback: (segment: TransmuxerSegment) => void): void;
    on(event: 'done', callback: () => void): void;
    push(data: Uint8Array): void;
    flush(): void;
  }

  export const mp4: {
    Transmuxer: typeof Transmuxer;
    [key: string]: unknown;
  };

  const muxjs: {
    mp4: typeof mp4;
    [key: string]: unknown;
  };

  export default muxjs;
}
