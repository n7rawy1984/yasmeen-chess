// gifenc ships no types; declare only what makeGif uses.
declare module 'gifenc' {
  export function GIFEncoder(): {
    writeFrame(
      index: Uint8Array,
      width: number,
      height: number,
      opts: { palette: number[][]; delay: number },
    ): void;
    finish(): void;
    bytes(): Uint8Array<ArrayBuffer>;
  };
  export function quantize(data: Uint8Array, maxColors: number): number[][];
  export function applyPalette(data: Uint8Array, palette: number[][]): Uint8Array;
}
