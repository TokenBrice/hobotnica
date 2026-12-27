const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF_87A = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF_89A = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

// Agents reject an image whose declared type disagrees with its bytes, and the image stays in thread history.
export function imageMimeTypeFromBytes(bytes: Uint8Array): string | null {
  const hasBytes = (signature: ReadonlyArray<number>, offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (hasBytes(PNG)) return "image/png";
  if (hasBytes(JPEG)) return "image/jpeg";
  if (hasBytes(GIF_87A) || hasBytes(GIF_89A)) return "image/gif";
  if (hasBytes(RIFF) && hasBytes(WEBP, 8)) return "image/webp";
  return null;
}
