function validScore(value) {
    return typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 100;
}

function weightedScore(components) {
    let total = 0;
    let coverage = 0;

    const maximum = components.reduce(
        (sum, [, weight]) => sum + weight, 0
    );

    for (const [value, weight] of components) {
        if (!validScore(value)) continue;

        total += value * weight;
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

export function classifyVisualScore(value) {
    if (!validScore(value)) return null;

    if (value >= 85) return 'eccellente';
    if (value >= 65) return 'buona';
    if (value >= 50) return 'discreta';
    if (value >= 40) return 'mediocre';

    return 'scarsa';
}

export function calculateCoverQualityScore(m) {

    const technicalComponents = [
        [m.resolutionScore, 10],
        [m.cropScore, 5],
        [m.sharpnessScore, 5]
    ];

    const technical =
        weightedScore(technicalComponents);

    // Pesi del collaudo locale V3.

    const localComponents = [
        [m.compositionScore, 20],
        [m.visualDensityScore, 20],
        [m.thumbnailClarityScore, 15],
        [m.colorBalanceScore, 15],
        [m.contrastScore, 10],
        [m.borderScore, 5],
        [m.resolutionScore, 5],
        [m.sharpnessScore, 5],
        [m.cropScore, 5]
    ];

    const local =
        weightedScore(localComponents);

    const aiComponents = [
        ...technicalComponents,
        [m.aestheticScore, 35],
        [m.watermarkScore, 5],
        [m.graphicBalanceScore, 15],
        [m.thumbnailReadabilityScore, 5]
    ];

    const aiVisual =
        weightedScore(aiComponents);

    // Preferenza per il valutatore locale.
    // L'AI rimane una valutazione separata.

    const visualScore =
        local.score ?? aiVisual.score;

    const visualSource =
        local.score !== null
            ? 'local'
            : aiVisual.score !== null
                ? 'ai'
                : null;

    const relevanceScore =
        validScore(m.relevanceScore)
            ? m.relevanceScore
            : null;

    // 80% visivo e 20% pertinenza.
    // Non inventare la pertinenza mancante.

    const overall = weightedScore([
        [visualScore, 80],
        [relevanceScore, 20]
    ]);

    const coverage =
        visualScore !== null
            ? overall.coverage
            : Math.max(
                technical.coverage === 100
                    ? 20 : 0,
                overall.coverage
            );

    return {
        technicalScore: technical.score,

        localVisualScore: local.score,
        localVisualCoverage: local.coverage,

        aiVisualScore: aiVisual.score,
        aiVisualCoverage: aiVisual.coverage,

        visualScore,
        visualSource,

        visualProvisionalScore:
            visualScore ??
            local.provisional ??
            aiVisual.provisional,

        visualCoverage:
            visualScore !== null
                ? 100
                : Math.max(
                    local.coverage,
                    aiVisual.coverage
                ),

        visualClassification:
            classifyVisualScore(visualScore),

        relevanceScore,

        qualityScore: overall.score,

        provisionalScore:
            overall.provisional ??
            technical.provisional,

        coverage,

        status:
            coverage === 100
                ? 'complete'
                : coverage > 0
                    ? 'partial'
                    : 'pending'
    };
}
