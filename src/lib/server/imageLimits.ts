import sharp from 'sharp';

/**
 * The longest side an image sent to a model may have. DeepSeek rejects sides over 8192 px
 * and Claude over 8000, and webtoon pages run to 16,000 px.
 */
export const MAX_MODEL_IMAGE_SIDE = 8000;

type Part = { type: string; text?: string; image_url?: { url: string } };
type Message = { role: string; content: string | Part[] };

/**
 * Scale an image down, keeping its aspect ratio, so neither side exceeds the limit. Prompts
 * use coordinates as fractions of the image, so answers about a scaled image stay true of
 * the original. Images within the limit come back unchanged.
 */
export async function fitModelImage(bytes: Buffer, max = MAX_MODEL_IMAGE_SIDE): Promise<Buffer> {
  // Bytes that are not a readable image go as they are: the model reports on them.
  const meta = await sharp(bytes, { limitInputPixels: false }).metadata().catch(() => undefined);
  if (!meta?.width || !meta.height || Math.max(meta.width, meta.height) <= max) return bytes;
  const resized = sharp(bytes, { limitInputPixels: false }).resize({ width: max, height: max, fit: 'inside' });
  return meta.format === 'png' ? resized.png().toBuffer() : resized.jpeg({ quality: 90 }).toBuffer();
}

/** The messages with every inline (data URL) image fitted within the limit. */
export async function fitMessageImages<M extends Message>(messages: M[], max = MAX_MODEL_IMAGE_SIDE): Promise<M[]> {
  let changed = false;
  const out = await Promise.all(messages.map(async (message) => {
    if (!Array.isArray(message.content)) return message;
    const content = await Promise.all(message.content.map(async (part) => {
      const url = part.type === 'image_url' ? part.image_url?.url : undefined;
      const match = url?.match(/^data:(image\/[\w.+-]+);base64,(.*)$/s);
      if (!match) return part;
      const bytes = Buffer.from(match[2], 'base64');
      const fitted = await fitModelImage(bytes, max);
      if (fitted === bytes) return part;
      changed = true;
      const mime = fitted[0] === 0x89 && fitted[1] === 0x50 ? 'image/png' : 'image/jpeg';
      return { ...part, image_url: { ...part.image_url, url: `data:${mime};base64,${fitted.toString('base64')}` } };
    }));
    return { ...message, content };
  }));
  return changed ? out : messages;
}
