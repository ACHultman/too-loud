/** What is refused without asking the decoder, and how long the decoder is given. No DOM here. */

/**
 * Things that are plainly something else: a picture, a PDF, a zip, or text.
 * They are refused without asking the decoder, because WebKit on Linux has been
 * seen to take a PNG and never answer.
 */
export function plainlyNotAudio(bytes: Uint8Array): boolean {
  const starts = (...magic: number[]): boolean => magic.every((byte, i) => bytes[i] === byte);
  if (
    starts(0x89, 0x50, 0x4e, 0x47) || // PNG
    starts(0xff, 0xd8, 0xff) || // JPEG
    starts(0x47, 0x49, 0x46, 0x38) || // GIF
    starts(0x25, 0x50, 0x44, 0x46) || // %PDF
    starts(0x50, 0x4b, 0x03, 0x04) // zip, and the office formats built on it
  ) {
    return true;
  }
  // Text: nothing in the first half kilobyte but printable ASCII and white space.
  const head = bytes.subarray(0, 512);
  return (
    head.length > 0 &&
    head.every((byte) => (byte >= 0x20 && byte < 0x7f) || (byte >= 0x09 && byte <= 0x0d))
  );
}

/**
 * How long the decoder gets before I stop waiting. An hour of MP3 is 58 MB and
 * took 19 seconds in the slowest browser I measured; this allows ten times that.
 */
export function decodeTimeoutMs(fileBytes: number): number {
  return 30_000 + 3000 * (fileBytes / 1024 ** 2);
}
