import { createHash } from 'node:crypto';
import { LOCAL_VISUAL_VERSION } from './event-cover-visual.service.js';
import { analyzeLocalVisualQuality } from './event-cover-visual.service.js';

import {
    analyzeCoverQuality,
    COVER_QUALITY_VERSION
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

const visualCache = new Map();
const VISUAL_CACHE_LIMIT = 512;

async function getCachedLocalVisual(buffer) {
    const key = LOCAL_VISUAL_VERSION + ':' + createHash('sha256').update(buffer).digest('hex');
    if (visualCache.has(key)) {
        const cached = visualCache.get(key);
        visualCache.delete(key);
        visualCache.set(key, cached);
        return { ...structuredClone(cached), localVisualCacheHit: true };
    }
    const result = await analyzeLocalVisualQuality(buffer);
    visualCache.set(key, structuredClone(result));
    while (visualCache.size > VISUAL_CACHE_LIMIT) {
        visualCache.delete(visualCache.keys().next().value);
    }
    return { ...result, localVisualCacheHit: false };
}

export async function analyzeEventCover(
    db,
    buffer,
    event,
    cachedTechnical = null,
    { allowAI = false } = {}
) {
    const technical =
        cachedTechnical ??
        await analyzeCoverQuality(buffer);

    let localVisual = null;

    if (
        process.env.EVENT_COVER_QUALITY_LOCAL_VISUAL_ENABLED
            === 'true'
    ) {
        localVisual = await getCachedLocalVisual(buffer);
    }

    let ai = null;
    let aiDeferred = false;

    if (
        allowAI === true &&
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

        ...(localVisual ?? {}),

        localVisualCompleted:
            localVisual !== null,

        aestheticScore:
            ai?.aestheticScore ?? null,

        watermarkScore:
            ai?.watermarkScore ?? null,

        graphicBalanceScore:
            ai?.graphicBalanceScore ?? null,

        thumbnailReadabilityScore:
            ai?.thumbnailReadabilityScore ?? null,

        relevanceScore:
            ai?.relevanceScore ?? null,

        aestheticReason:
            ai?.reason ?? null,

        graphicBalanceReason:
            ai?.graphicBalanceReason ?? null,

        thumbnailReason:
            ai?.thumbnailReason ?? null,

        relevanceReason:
            ai?.relevanceReason ?? null,

        aiModel:
            ai?.model ?? null,

        aiUsage:
            ai?.usage ?? null,

        aiAnalyzedAt:
            ai?.analyzedAt ?? null
    };

    const score =
        calculateCoverQualityScore(metrics);

    Object.assign(metrics, {
        scoringVersion: COVER_QUALITY_VERSION,

        localVisualScore:
            score.localVisualScore,

        localVisualCoverage:
            score.localVisualCoverage,

        aiVisualScore:
            score.aiVisualScore,

        aiVisualCoverage:
            score.aiVisualCoverage,

        visualSource:
            score.visualSource,

        visualClassification:
            score.visualClassification,

        technicalScore:
            score.technicalScore,

        visualScore:
            score.visualScore,

        visualProvisionalScore:
            score.visualProvisionalScore,

        visualCoverage:
            score.visualCoverage,

        qualityScore:
            score.qualityScore,

        provisionalScore:
            score.provisionalScore,

        coverage:
            score.coverage,

        qualityStatus:
            score.status,

        aiDeferred,

        aiAuthorized:
            allowAI === true,

        aiCompleted:
            ai !== null
    });

    return {
        technicalScore:
            score.technicalScore,

        originalSha256:
            technical.originalSha256 ?? null,

        aestheticScore:
            ai?.aestheticScore ?? null,

        relevanceScore:
            score.relevanceScore,

        visualScore:
            score.visualScore,

        visualProvisionalScore:
            score.visualProvisionalScore,

        visualCoverage:
            score.visualCoverage,

        qualityScore:
            score.qualityScore,

        provisionalScore:
            score.provisionalScore,

        coverage:
            score.coverage,

        status:
            score.status,

        metrics,

        aiDeferred,

        analyzedAt:
            new Date().toISOString()
    };
}