
import sharp from 'sharp';

export const LOCAL_VISUAL_VERSION = '1.2.0';

const clamp = (v, min = 0, max = 100) =>
    Math.max(min, Math.min(max, v));

const score = v => Math.round(clamp(v));

function mean(values) {
    return values.length
        ? values.reduce((a, b) => a + b, 0) / values.length
        : 0;
}

function deviation(values) {
    const avg = mean(values);

    return Math.sqrt(
        mean(values.map(v => (v - avg) ** 2))
    );
}

function percentile(values, p) {
    const sorted = [...values].sort((a, b) => a - b);

    return sorted[
        Math.floor((sorted.length - 1) * p)
    ] ?? 0;
}

function imagePipeline(buffer) {
    return sharp(buffer, {
        failOn: 'warning',
        limitInputPixels: 20_000_000
    });
}

async function normalize(buffer, width, height) {
    return imagePipeline(buffer)
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(width, height, {
            fit: 'contain',
            background: '#ffffff'
        })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({
            resolveWithObject: true
        });
}

function extractFeatures(image) {
    const { data, info } = image;

    const width = info.width;
    const height = info.height;
    const channels = info.channels;
    const total = width * height;

    const luminance = new Float32Array(total);
    const saturation = [];
    const colorBins = new Array(12).fill(0);

    let whitePixels = 0;
    let darkPixels = 0;
    let saturatedPixels = 0;

    for (let i = 0; i < total; i++) {
        const r = data[i * channels] / 255;
        const g = data[i * channels + 1] / 255;
        const b = data[i * channels + 2] / 255;

        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const delta = max - min;

        const lum =
            0.2126 * r +
            0.7152 * g +
            0.0722 * b;

        luminance[i] = lum * 255;

        const sat = max ? delta / max : 0;

        saturation.push(sat);

        if (min > 0.94) whitePixels++;
        if (max < 0.08) darkPixels++;

        if (sat > 0.45 && max > 0.2) {
            saturatedPixels++;
        }

        if (delta > 0.08 && max > 0.15) {
            let hue;

            if (max === r) {
                hue = ((g - b) / delta) % 6;
            } else if (max === g) {
                hue = (b - r) / delta + 2;
            } else {
                hue = (r - g) / delta + 4;
            }

            hue = (hue * 60 + 360) % 360;

            colorBins[Math.floor(hue / 30)]++;
        }
    }

    const gridSize = 6;

    const grid = new Array(
        gridSize ** 2
    ).fill(0);

    const gridCount = new Array(
        gridSize ** 2
    ).fill(0);

    const rowEdges = new Array(height).fill(0);

    let edges = 0;
    let horizontalEdges = 0;
    let verticalEdges = 0;
    let samples = 0;

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const i = y * width + x;

            const gx =
                luminance[i + 1] -
                luminance[i - 1];

            const gy =
                luminance[i + width] -
                luminance[i - width];

            const magnitude = Math.hypot(gx, gy);

            const cellX = Math.min(
                gridSize - 1,
                Math.floor(x / width * gridSize)
            );

            const cellY = Math.min(
                gridSize - 1,
                Math.floor(y / height * gridSize)
            );

            const cell =
                cellY * gridSize + cellX;

            gridCount[cell]++;
            samples++;

            if (magnitude > 35) {
                edges++;
                grid[cell]++;
                rowEdges[y]++;

                if (
                    Math.abs(gy) >
                    Math.abs(gx) * 1.5
                ) {
                    horizontalEdges++;
                }

                if (
                    Math.abs(gx) >
                    Math.abs(gy) * 1.5
                ) {
                    verticalEdges++;
                }
            }
        }
    }

    const edgeDensity =
        edges / Math.max(1, samples);

    const cellDensity = grid.map(
        (value, i) =>
            value / Math.max(1, gridCount[i])
    );

    const occupiedCells = cellDensity.filter(
        value => value > 0.12
    ).length / cellDensity.length;

    const activeRows = rowEdges.filter(
        value => value / width > 0.15
    ).length / height;

    const colorsTotal = colorBins.reduce(
        (a, b) => a + b,
        0
    );

    const significantColors = colorBins.filter(
        value =>
            colorsTotal > 0 &&
            value / colorsTotal > 0.07
    ).length;

    const sortedCells = [...cellDensity].sort(
        (a, b) => b - a
    );

    const concentration =
        mean(sortedCells.slice(0, 6)) /
        Math.max(0.01, mean(cellDensity));

    return {
        width,
        height,

        brightness: mean(luminance),

        contrast: deviation(luminance),

        dynamicRange:
            percentile(luminance, 0.95) -
            percentile(luminance, 0.05),

        averageSaturation:
            mean(saturation),

        saturatedRatio:
            saturatedPixels / total,

        whiteRatio:
            whitePixels / total,

        darkRatio:
            darkPixels / total,

        significantColors,
        edgeDensity,
        occupiedCells,
        activeRows,
        concentration,

        horizontalEdgeRatio:
            horizontalEdges / Math.max(1, edges),

        verticalEdgeRatio:
            verticalEdges / Math.max(1, edges)
    };
}

function measureBorders(image) {
    const { data, info } = image;

    const {
        width,
        height,
        channels
    } = info;

    function whiteAt(x, y) {
        const i =
            (y * width + x) * channels;

        return (
            data[i] > 240 &&
            data[i + 1] > 240 &&
            data[i + 2] > 240
        );
    }

    function whiteRow(y) {
        let count = 0;

        for (let x = 0; x < width; x++) {
            if (whiteAt(x, y)) count++;
        }

        return count / width > 0.96;
    }

    function whiteColumn(x) {
        let count = 0;

        for (let y = 0; y < height; y++) {
            if (whiteAt(x, y)) count++;
        }

        return count / height > 0.96;
    }

    let top = 0;
    let bottom = 0;
    let left = 0;
    let right = 0;

    while (
        top < height * 0.25 &&
        whiteRow(top)
    ) {
        top++;
    }

    while (
        bottom < height * 0.25 &&
        whiteRow(height - 1 - bottom)
    ) {
        bottom++;
    }

    while (
        left < width * 0.25 &&
        whiteColumn(left)
    ) {
        left++;
    }

    while (
        right < width * 0.25 &&
        whiteColumn(width - 1 - right)
    ) {
        right++;
    }

    const remainingWidth =
        width - left - right;

    const remainingHeight =
        height - top - bottom;

    return clamp(
        1 - (
            remainingWidth * remainingHeight /
            (width * height)
        ),
        0,
        1
    );
}

async function prepareContent(buffer) {
    // Normalizzazione preventiva dell'orientamento
    // e delle eventuali trasparenze.

    const original = await imagePipeline(buffer)
        .rotate()
        .flatten({
            background: '#ffffff'
        })
        .toColourspace('srgb')
        .removeAlpha()
        .png()
        .toBuffer({
            resolveWithObject: true
        });

    let contentBuffer = original.data;

    let trimApplied = false;
    let trimError = null;
    let trimmedAreaRatio = 0;

    try {
        const trimmed = await imagePipeline(
            original.data
        )
            .trim({
                background: '#ffffff',
                threshold: 15
            })
            .png()
            .toBuffer({
                resolveWithObject: true
            });

        if (
            trimmed.info.width >= 64 &&
            trimmed.info.height >= 64 &&
            (trimmed.info.width * trimmed.info.height) / (original.info.width * original.info.height) >= 0.40
        ) {
            contentBuffer = trimmed.data;

            trimApplied =
                trimmed.info.width <
                    original.info.width ||
                trimmed.info.height <
                    original.info.height;

            trimmedAreaRatio = clamp(
                1 - (
                    trimmed.info.width *
                    trimmed.info.height
                ) / (
                    original.info.width *
                    original.info.height
                ),
                0,
                1
            );
        }

    } catch (error) {
        contentBuffer = original.data;

        trimError = error.message;
    }

    const content = await imagePipeline(
        contentBuffer
    )
        .resize(240, 320, {
            fit: 'inside'
        })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer({
            resolveWithObject: true
        });

    return {
        content,
        trimApplied,
        trimError,
        trimmedAreaRatio
    };
}

export async function analyzeLocalVisualQuality(
    buffer
) {
    if (
        !Buffer.isBuffer(buffer) ||
        !buffer.length
    ) {
        throw new Error(
            'Buffer immagine non valido'
        );
    }

    // Copertina completa come visualizzata
    // nel catalogo e nei caroselli.

    const main = await normalize(
        buffer,
        240,
        320
    );

    const thumbnail = await normalize(
        buffer,
        120,
        160
    );

    const borderRatio = measureBorders(main);

    // Analisi separata del contenuto grafico
    // senza i margini bianchi esterni.

    const prepared = await prepareContent(buffer);

    const f = extractFeatures(
        prepared.content
    );

    const t = extractFeatures(thumbnail);

    const fullFrame = extractFeatures(main);

    // 1. Densita grafica e sovraffollamento.

    const densityPenalty =
        Math.max(
            0,
            f.edgeDensity - 0.14
        ) * 180 +

        Math.max(
            0,
            f.occupiedCells - 0.45
        ) * 55 +

        Math.max(
            0,
            f.activeRows - 0.35
        ) * 55;

    const visualDensityScore = score(
        100 -
        densityPenalty -
        Math.max(
            0,
            0.035 - f.edgeDensity
        ) * 900
    );

    // 2. Penalizzazione contenuti quasi vuoti.

    const emptyContentPenalty =
        Math.max(
            0,
            0.035 - f.edgeDensity
        ) * 1400 +

        Math.max(
            0,
            0.15 - f.occupiedCells
        ) * 120;

    // 3. Composizione e concentrazione visiva.

    const compositionScore = score(
        55 +

        clamp(
            (f.concentration - 1) * 22,
            0,
            40
        ) -

        Math.max(
            0,
            f.occupiedCells - 0.65
        ) * 70 -

        Math.max(
            0,
            f.activeRows - 0.5
        ) * 45 -

        emptyContentPenalty
    );

    // 4. Chiarezza della miniatura effettiva.

    const thumbnailClarityScore = score(
        100 -

        Math.max(
            0,
            t.edgeDensity - 0.16
        ) * 200 -

        Math.max(
            0,
            t.activeRows - 0.30
        ) * 75 -

        Math.max(
            0,
            t.occupiedCells - 0.50
        ) * 50 -

        Math.max(
            0,
            25 - t.contrast
        ) * 1.2 -
        Math.max(0, 0.025 - t.edgeDensity) * 2000
    );

    // 5. Complessita cromatica.

    const colorBalanceScore = score(
        100 -

        Math.max(
            0,
            f.significantColors - 2
        ) * 9 -

        Math.max(
            0,
            f.saturatedRatio - 0.25
        ) * 65
    );

    // 6. Contrasto e luminosita del contenuto.

    const contrastScore = score(
        100 -

        Math.max(
            0,
            65 - f.contrast
        ) * 1.5 -

        Math.max(
            0,
            190 - f.dynamicRange
        ) * 0.25 -

        Math.max(
            0,
            35 - f.brightness
        ) * 1.2 -

        Math.max(
            0,
            f.brightness - 225
        ) * 1.5
    );

    // 7. Incidenza dei margini bianchi.

    const borderScore = score(
        100 - Math.max(0, borderRatio - 0.10) * 110
    );

    return {
        localVisualVersion:
            LOCAL_VISUAL_VERSION,

        compositionScore,
        visualDensityScore,
        thumbnailClarityScore,
        colorBalanceScore,
        contrastScore,
        borderScore,

        localVisualMetrics: {
            ...f,

            fullFrame,

            thumbnail: t,

            borderRatio,

            densityPenalty,

            emptyContentPenalty,

            trimApplied:
                prepared.trimApplied,

            trimmedAreaRatio:
                prepared.trimmedAreaRatio,

            trimError:
                prepared.trimError
        },

        localVisualAnalyzedAt:
            new Date().toISOString()
    };
}
