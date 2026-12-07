
import https from 'node:https';

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT = 15000;

export async function downloadPublishedCover(value) {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;

    if (!cloudName) {
        throw new Error('Cloudinary non configurato');
    }

    const url = new URL(value);

    if (
        url.protocol !== 'https:' ||
        url.hostname !== 'res.cloudinary.com' ||
        url.username ||
        url.password ||
        url.port ||
        !url.pathname.startsWith(
            `/${cloudName}/image/upload/`
        )
    ) {
        throw new Error('URL copertina non autorizzato');
    }

    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            agent: false,
            headers: {
                Accept: 'image/*',
                'Accept-Encoding': 'identity'
            }
        }, res => {
            if (res.statusCode !== 200) {
                res.destroy();
                reject(new Error(
                    `Cloudinary HTTP ${res.statusCode}`
                ));
                return;
            }

            const type = String(
                res.headers['content-type'] || ''
            ).split(';')[0].trim().toLowerCase();

            if (![
                'image/jpeg',
                'image/png',
                'image/webp',
                'image/avif',
                'image/gif'
            ].includes(type)) {
                res.destroy();
                reject(new Error('Formato non consentito'));
                return;
            }

            const chunks = [];
            let size = 0;

            res.on('data', chunk => {
                size += chunk.length;

                if (size > MAX_BYTES) {
                    req.destroy(
                        new Error('Copertina troppo grande')
                    );
                    return;
                }

                chunks.push(chunk);
            });

            res.on('end', () => {
                resolve(Buffer.concat(chunks));
            });

            res.on('error', reject);

            res.on('aborted', () => {
                reject(new Error('Download interrotto'));
            });
        });

        const timer = setTimeout(() => {
            req.destroy(new Error('Timeout Cloudinary'));
        }, TIMEOUT);

        req.on('error', reject);
        req.on('close', () => clearTimeout(timer));
    });
}
