function validScore(value) {
    return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 100
    );
}

function weightedScore(components) {
    let total = 0;
    let coverage = 0;

    const maximum = components.reduce(
        (sum, [, weight]) => sum + weight,
        0
    );

    for (const [score, weight] of components) {
        if (!validScore(score)) continue;

        total += score * weight;
        coverage += weight;
    }

    return {
        score: coverage === maximum
            ? Math.round(total / maximum)
            : null,

        provisional: coverage
            ? Math.round(total / coverage)
            : null,

        coverage: Math.round(
            coverage / maximum * 100
        )
    };
}

export function calculateCoverQualityScore({
    resolutionScore,
    cropScore,
    sharpnessScore,
    aestheticScore,
    watermarkScore,
    graphicBalanceScore,
    relevanceScore,
    thumbnailReadabilityScore
}) {
    const technicalComponents = [
        [resolutionScore, 10],
        [cropScore, 5],
        [sharpnessScore, 5]
    ];

    const visualComponents = [
        ...technicalComponents,
        [aestheticScore, 35],
        [watermarkScore, 5],
        [graphicBalanceScore, 15],
        [thumbnailReadabilityScore, 5]
    ];

    const technical = weightedScore(
        technicalComponents
    );

    const visual = weightedScore(
        visualComponents
    );

    const overall = weightedScore([
        ...visualComponents,
        [relevanceScore, 20]
    ]);

    return {
        qualityScore: overall.score,

        provisionalScore: overall.provisional,

        technicalScore: technical.score,

        visualScore: visual.score,

        visualProvisionalScore:
            visual.provisional,

        visualCoverage: visual.coverage,

        relevanceScore: validScore(relevanceScore)
            ? relevanceScore
            : null,

        coverage: overall.coverage,

        status: overall.coverage === 100
            ? 'complete'
            : overall.coverage > 0
                ? 'partial'
                : 'pending'
    };
}