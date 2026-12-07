function validScore(value) {
    return typeof value === 'number'
        && Number.isFinite(value)
        && value >= 0
        && value <= 100;
}

export function effectiveCandidateScore(candidate) {
    if (
        candidate.quality_status === 'complete' &&
        validScore(candidate.quality_score)
    ) {
        return candidate.quality_score;
    }

    if (
        candidate.quality_status === 'partial' &&
        validScore(candidate.provisional_score) &&
        validScore(candidate.quality_coverage) &&
        candidate.quality_coverage > 0
    ) {
        return Math.round(
            50 +
            (candidate.provisional_score - 50) *
            (candidate.quality_coverage / 100)
        );
    }

    return null;
}

export function rankCoverCandidates(candidates) {
    return [...candidates].sort((a, b) => {
const blocked =
    Number(Boolean(a.duplicate_blocked)) -
    Number(Boolean(b.duplicate_blocked));

if (blocked) return blocked;
        const authorized =
            Number(Boolean(b.fonte_autorizzata)) -
            Number(Boolean(a.fonte_autorizzata));

        if (authorized) return authorized;

        const artist =
            Number(Boolean(a.foto_artista)) -
            Number(Boolean(b.foto_artista));

        if (artist) return artist;

        const scoreA = effectiveCandidateScore(a);
        const scoreB = effectiveCandidateScore(b);

        if (scoreA !== null && scoreB !== null) {
            if (scoreA !== scoreB) {
                return scoreB - scoreA;
            }
        }

        if (scoreA !== null && scoreB === null) return -1;
        if (scoreA === null && scoreB !== null) return 1;

        return 0;
    });
}

export function recommendCoverCandidate(candidates) {
    return rankCoverCandidates(candidates).find(
        candidate =>
            candidate.fonte_autorizzata &&
            !candidate.foto_artista &&
            !candidate.duplicate_blocked
    ) ?? null;
}