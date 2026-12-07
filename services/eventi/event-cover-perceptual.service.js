import sharp from 'sharp';

export const PERCEPTUAL_HASH_VERSION = 'dhash64-v2';

export async function calculatePerceptualHash(buffer) {
const normalized = await sharp(buffer, {
    failOn: 'warning',
    limitInputPixels: 20_000_000
})
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize(480, 640, {
        fit: 'contain',
        background: '#ffffff'
    })
    .png()
    .toBuffer();

const pixels = await sharp(normalized)
    .resize(9, 8, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer();

    let hash = 0n;

    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const offset = y * 9 + x;

            hash = (hash << 1n) |
                (pixels[offset] > pixels[offset + 1]
                    ? 1n
                    : 0n);
        }
    }

    return hash.toString(16).padStart(16, '0');
}

export function perceptualHashDistance(a, b) {
    if (
        !/^[0-9a-f]{16}$/i.test(a) ||
        !/^[0-9a-f]{16}$/i.test(b)
    ) {
        throw new Error('Hash percettivo non valido');
    }

    let difference =
        BigInt('0x' + a) ^ BigInt('0x' + b);

    let distance = 0;

    while (difference !== 0n) {
        distance++;
        difference &= difference - 1n;
    }

    return distance;
}

export function comparePerceptualHashes(a, b) {
    const distance = perceptualHashDistance(a, b);

    return {
        distance,
        similarity: Math.round(
            (1 - distance / 64) * 100
        ),
        potentiallySimilar: distance <= 8,
        highlySimilar: distance <= 4
    };
}