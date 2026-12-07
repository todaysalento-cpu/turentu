import {
    calculatePerceptualHash,
    PERCEPTUAL_HASH_VERSION
} from './event-cover-perceptual.service.js';
import sharp from 'sharp';
import { createHash } from 'node:crypto';

export const COVER_QUALITY_VERSION = '1.0.0';

const clamp = (value) =>
    Math.max(0, Math.min(100, Math.round(value)));

export async function analyzeCoverQuality(buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new Error('Buffer immagine non valido');
    }

    const image = sharp(buffer, {
        failOn: 'warning',
        limitInputPixels: 20_000_000
    });

    const metadata = await image.metadata();

    const rotated = [5, 6, 7, 8].includes(metadata.orientation);
    const width = rotated ? metadata.height : metadata.width;
    const height = rotated ? metadata.width : metadata.height;

    if (!width || !height) {
        throw new Error('Dimensioni immagine non valide');
    }

    const targetRatio = 480 / 640;
    const ratio = width / height;

    const resolutionScore = clamp(
        Math.min(width / 480, height / 640) * 100
    );

    const cropRetention = Math.min(
        ratio / targetRatio,
        targetRatio / ratio
    );

    const cropScore = clamp(cropRetention * 100);

    const normalized = await image
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(256, 256, { fit: 'inside' })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const { data, info } = normalized;
    const channels = info.channels;
    const stride = info.width * channels;

    let sum = 0;
    let sumSquared = 0;
    let count = 0;

    for (let y = 1; y < info.height - 1; y++) {
        for (let x = 1; x < info.width - 1; x++) {
            const i = y * stride + x * channels;

            const laplacian =
                4 * data[i] -
                data[i - channels] -
                data[i + channels] -
                data[i - stride] -
                data[i + stride];

            sum += laplacian;
            sumSquared += laplacian * laplacian;
            count++;
        }
    }

    const variance = count
        ? Math.max(0,
            sumSquared / count -
            Math.pow(sum / count, 2))
        : 0;

    const sharpnessScore = clamp(
        100 * (1 - Math.exp(-variance / 500))
    );

    const technicalScore = clamp(
        (
            resolutionScore * 15 +
            cropScore * 15 +
            sharpnessScore * 10
        ) / 40
    );
const perceptualHash =
    await calculatePerceptualHash(buffer);
    return {
        version: COVER_QUALITY_VERSION,
        status: 'technical_complete',
        originalSha256: createHash('sha256')
            .update(buffer)
            .digest('hex'),

        technicalScore,
        qualityScore: null,
        aestheticScore: null,
        relevanceScore: null,

        coverage: 40,

        metrics: {
perceptualHash,
perceptualHashVersion: PERCEPTUAL_HASH_VERSION,
            width,
            height,
            ratio,
            bytes: buffer.length,
            format: metadata.format,
            resolutionScore,
            cropScore,
            sharpnessScore,
            laplacianVariance: variance,
            cropRetention,
            watermarkScore: null,
            graphicBalanceScore: null
        },

        analyzedAt: new Date().toISOString()
    };
}
