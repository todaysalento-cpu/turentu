import {
  analyzeCoverQuality
} from './event-cover-quality.service.js';

import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { cloudinary } from '../cloudinary.js';

const MAX_INPUT = 10 * 1024 * 1024;
const MAX_OUTPUT = 150 * 1024;
const FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);

export async function optimizeEventImage(input) {
  if (!Buffer.isBuffer(input)) {
    throw new Error('Immagine non valida');
  }

  if (!input.length || input.length > MAX_INPUT) {
    throw new Error('Dimensione immagine non consentita');
  }

  const options = {
    limitInputPixels: 25000000,
    failOn: 'error'
  };

  let metadata;

  try {
    metadata = await sharp(input, options).metadata();
  } catch (error) {
    if (
      /unsupported image format|corrupt header|premature end/i.test(
        error.message
      )
    ) {
      throw new Error(
        'Formato immagine non riconosciuto nei dati scaricati',
        { cause: error }
      );
    }

    throw error;
  }

  const avif =
    metadata.format === 'heif' &&
    metadata.compression === 'av1';

  if (!FORMATS.has(metadata.format) && !avif) {
    throw new Error(
      'Formato immagine non supportato: ' + metadata.format
    );
  }

  if ((metadata.pages || 1) > 1) {
    throw new Error('Immagini animate non supportate');
  }

  for (const quality of [80, 75, 70, 60, 50, 40]) {
    const buffer = await sharp(input, options)
      .rotate()
      .resize(480, 640, {
        fit: 'contain',
        background: '#ffffff'
      })
      .webp({
        quality,
        effort: 4
      })
      .toBuffer();

    if (buffer.length <= MAX_OUTPUT) {
      return {
        buffer,
        hash: createHash('sha256')
          .update(buffer)
          .digest('hex'),
        bytes: buffer.length,
        width: 480,
        height: 640,
        format: 'webp'
      };
    }
  }

  throw new Error('Impossibile ottimizzare la copertina');
}

export async function uploadEventImage(
  input,
  { beforeUpload = null } = {}
) {
  const image = await optimizeEventImage(input);

  if (typeof beforeUpload === 'function') {
    await beforeUpload(image);
  }

  // Analisi qualitativa dell'immagine originale.
  // Non deve impedire la pubblicazione della copertina.

  let quality = null;

  if (process.env.EVENT_COVER_QUALITY_ENABLED === 'true') {
    try {
      quality = await analyzeCoverQuality(input);

      console.log(
        '[COVER QUALITY] Analisi tecnica completata:',
        quality.technicalScore
      );

    } catch (error) {
      console.warn(
        '[COVER QUALITY] Analisi non riuscita:',
        error.message
      );
    }
  }

  // Caricamento della copertina ottimizzata su Cloudinary.

  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'turentu_eventi/copertine',
        public_id: image.hash,
        resource_type: 'image',
        format: 'webp',
        overwrite: false,
        unique_filename: false
      },
      (error, result) => {
        if (error) return reject(error);

        resolve(result);
      }
    );

    stream.on('error', reject);
    stream.end(image.buffer);
  });

  return {
    url: result.secure_url,
    publicId: result.public_id,
    hash: image.hash,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    format: image.format,
    quality
  };
}

export async function uploadEventImageBase64(
  value,
  options = {}
) {
  if (typeof value !== 'string') {
    throw new Error('Immagine Base64 non valida');
  }

  if (value.length > Math.ceil(MAX_INPUT / 3) * 4 + 100) {
    throw new Error('Immagine troppo grande');
  }

  const match = value.match(
    /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/
  );

  if (!match) {
    throw new Error('Formato Base64 non supportato');
  }

return uploadEventImage(
  Buffer.from(match[2], 'base64'),
  options
);
}