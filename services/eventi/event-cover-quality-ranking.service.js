import {
    COVER_QUALITY_VERSION
} from './event-cover-quality.service.js';

function validScore(value) {
    return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 100
    );
}

export function getCandidateQuality(candidate) {

    const metrics =
        candidate.quality_metrics ?? {};

    const currentVersion =
        candidate.quality_version ===
            COVER_QUALITY_VERSION &&
        metrics.scoringVersion ===
            COVER_QUALITY_VERSION;

    if (!currentVersion) {
        return {
            visualScore: null,
            relevanceScore: null,
            evaluated: false
        };
    }

    const visualScore =
        metrics.visualCoverage === 100 &&
        validScore(metrics.visualScore)
            ? metrics.visualScore
            : null;

    const relevanceScore =
        validScore(candidate.relevance_score)
            ? candidate.relevance_score
            : null;

    return {
        visualScore,
        relevanceScore,

        evaluated: visualScore !== null
    };
}

export function effectiveCandidateScore(candidate) {

    const quality =
        getCandidateQuality(candidate);

    if (!quality.evaluated) {
        return null;
    }

    const {
        visualScore,
        relevanceScore
    } = quality;

    // La pertinenza non valutata non equivale
    // a pertinenza insufficiente.

    if (relevanceScore === null) {
        return visualScore;
    }

    // Immagine estranea o contraddittoria.

    if (relevanceScore < 40) {
        return 0;
    }

    // Immagine genericamente pertinente.

    if (relevanceScore < 70) {
        return Math.min(
            49,
            visualScore
        );
    }

    // Immagine pertinente con penalizzazione.

    if (relevanceScore < 85) {
        return Math.round(
            visualScore * 0.85
        );
    }

    // Immagine pienamente pertinente.

    return visualScore;
}

export function rankCoverCandidates(candidates) {

    return [...candidates].sort((a, b) => {

        // Esclusione prioritaria duplicati.

        const blocked =
            Number(Boolean(a.duplicate_blocked)) -
            Number(Boolean(b.duplicate_blocked));

        if (blocked) return blocked;

        // Priorita fonti autorizzate.

        const authorized =
            Number(Boolean(b.fonte_autorizzata)) -
            Number(Boolean(a.fonte_autorizzata));

        if (authorized) return authorized;

        const qualityA =
            getCandidateQuality(a);

        const qualityB =
            getCandidateQuality(b);

        // Penalizza immagini con pertinenza
        // insufficiente verificata dall'AI.

        const irrelevant =
            Number(
                qualityA.relevanceScore !== null &&
                qualityA.relevanceScore < 70
            ) -
            Number(
                qualityB.relevanceScore !== null &&
                qualityB.relevanceScore < 70
            );

        if (irrelevant) return irrelevant;

        // Mantiene la preferenza per locandine
        // rispetto alle fotografie generiche.

        const artist =
            Number(Boolean(a.foto_artista)) -
            Number(Boolean(b.foto_artista));

        if (artist) return artist;

        // Qualita visiva con trattamento
        // neutrale delle immagini non valutate.

        const scoreA =
            effectiveCandidateScore(a) ?? 50;

        const scoreB =
            effectiveCandidateScore(b) ?? 50;

        if (scoreA !== scoreB) {
            return scoreB - scoreA;
        }

        // Pertinenza come criterio secondario.

        const relevanceA =
            qualityA.relevanceScore ?? 70;

        const relevanceB =
            qualityB.relevanceScore ?? 70;

        if (relevanceA !== relevanceB) {
            return relevanceB - relevanceA;
        }

        // Confidenza estrattore come fallback.

        return (
            Number(b.confidenza ?? 0) -
            Number(a.confidenza ?? 0)
        );
    });
}

export function recommendCoverCandidate(candidates) {

    return rankCoverCandidates(candidates).find(
        candidate => {

            if (
                !candidate.fonte_autorizzata ||
                candidate.foto_artista ||
                candidate.duplicate_blocked
            ) {
                return false;
            }

            const quality =
                getCandidateQuality(candidate);

            // Non raccomandare immagini
            // con pertinenza insufficiente.

            if (
                quality.relevanceScore !== null &&
                quality.relevanceScore < 70
            ) {
                return false;
            }

            return true;
        }
    ) ?? null;
}