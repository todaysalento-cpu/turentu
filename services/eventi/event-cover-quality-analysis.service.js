import {
    analyzeCoverQuality
} from './event-cover-quality.service.js';

import {
    analyzeCoverAesthetics
} from './event-cover-quality-ai.service.js';

import {
    calculateCoverQualityScore
} from './event-cover-quality-score.service.js';

import {
    reserveCoverQualityAIRequest
} from './event-cover-quality-queue.service.js';

export async function analyzeEventCover(
    db,
    buffer,
    event,
    cachedTechnical = null
) {
    const technical =
        cachedTechnical ?? await analyzeCoverQuality(buffer);

    let ai = null;
    let aiDeferred = false;

   if (
    allowAI &&
    process.env.EVENT_COVER_QUALITY_AI_ENABLED
        === 'true'
) {
        const reserved =
            await reserveCoverQualityAIRequest(db);

        if (reserved) {
            ai = await analyzeCoverAesthetics(
                buffer,
                event
            );
        } else {
            aiDeferred = true;
        }
    }

    const metrics = {
        ...technical.metrics,

        aestheticScore:
            ai?.aestheticScore ?? null,

        watermarkScore:
            ai?.watermarkScore ?? null,

        graphicBalanceScore:
            ai?.graphicBalanceScore ?? null,

        relevanceScore:
            ai?.relevanceScore ?? null,

        aestheticReason:
            ai?.reason ?? null,

        relevanceReason:
            ai?.relevanceReason ?? null,

        aiModel:
            ai?.model ?? null,

        aiUsage:
            ai?.usage ?? null
    };

    const score =
        calculateCoverQualityScore(metrics);

    return {
        technicalScore: technical.technicalScore,
        originalSha256: technical.originalSha256,

        aestheticScore: ai?.aestheticScore ?? null,
        relevanceScore: ai?.relevanceScore ?? null,

        qualityScore: score.qualityScore,
        provisionalScore: score.provisionalScore,
        coverage: score.coverage,
        status: score.status,

        metrics,
        aiDeferred,

        analyzedAt: new Date().toISOString()
    };
}