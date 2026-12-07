
export function calculateCoverQualityScore({
    resolutionScore,
    cropScore,
    sharpnessScore,
    aestheticScore,
    watermarkScore,
    graphicBalanceScore,
    relevanceScore
}) {
    const components = [
        [resolutionScore, 15],
        [cropScore, 15],
        [sharpnessScore, 10],
        [aestheticScore, 20],
        [watermarkScore, 5],
        [graphicBalanceScore, 5],
        [relevanceScore, 30]
    ];

    let total = 0;
    let coverage = 0;

    for (const [score, weight] of components) {
        if (
            typeof score !== 'number' ||
            !Number.isFinite(score) ||
            score < 0 ||
            score > 100
        ) {
            continue;
        }

        total += score * weight;
        coverage += weight;
    }

    return {
        qualityScore: coverage === 100
            ? Math.round(total / 100)
            : null,

        provisionalScore: coverage
            ? Math.round(total / coverage)
            : null,

        coverage,

        status: coverage === 100
            ? 'complete'
            : coverage > 0
                ? 'partial'
                : 'pending'
    };
}
