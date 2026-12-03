
import { Chunk } from "../types/chunk";
import {
    GeminiService,
    GeminiOperationError,
} from "../services/GeminiService";

import type { ProgressReporter } from "../services/ProgressReporter";

const BATCH_SIZE = 20;

// Keep a safety margin below the observed 30K TPM limit.
const TOKEN_BUDGET_PER_MINUTE = 20_000;

// Conservative estimate for mixed prose, CSV and technical text.
const CHARS_PER_TOKEN_ESTIMATE = 3;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function estimateTokens(chunks: Chunk[]): number {
    return chunks.reduce(
        (total, chunk) =>
            total + Math.ceil(
                chunk.text.length / CHARS_PER_TOKEN_ESTIMATE
            ),
        0
    );
}

export async function embedChunks(
    gemini: GeminiService,
    chunks: Chunk[],
    reporter?: ProgressReporter
): Promise<Chunk[]> {
    const embedded: Chunk[] = [];

    const total = chunks.length;

    let windowStartedAt = Date.now();
    let estimatedTokensUsed = 0;

    for (
        let start = 0;
        start < total;
        start += BATCH_SIZE
    ) {
        const batch = chunks.slice(
            start,
            start + BATCH_SIZE
        );

        const batchTokens = estimateTokens(batch);

        // Pause before approaching the configured soft budget.
        if (
            estimatedTokensUsed + batchTokens >
            TOKEN_BUDGET_PER_MINUTE
        ) {
            const elapsed = Date.now() - windowStartedAt;

            const waitTime = Math.max(
                1000,
                60_000 - elapsed + 1000
            );

            const processed = embedded.length;

            await reporter?.update({
                stage: "embedding",
                progress:
                    30 + Math.round((processed / total) * 60),
                message:
                    "Pausing briefly to stay within Gemini embedding limits.",
                totalChunks: total,
                processedChunks: processed,
            });

            await sleep(waitTime);

            windowStartedAt = Date.now();
            estimatedTokensUsed = 0;
        }

        let embeddings: number[][];

        try {
            embeddings = await gemini.createEmbeddings(
                batch.map((chunk) => chunk.text)
            );

        } catch (error) {
            // Wait for the rolling quota window before one retry.
            if (
                error instanceof GeminiOperationError &&
                error.httpStatus === 429
            ) {
                await reporter?.update({
                    stage: "embedding",
                    progress:
                        30 + Math.round(
                            (embedded.length / total) * 60
                        ),
                    message:
                        "Gemini embedding quota reached. Retrying after the quota window resets.",
                    totalChunks: total,
                    processedChunks: embedded.length,
                });

                await sleep(60_000);

                windowStartedAt = Date.now();
                estimatedTokensUsed = 0;

                embeddings = await gemini.createEmbeddings(
                    batch.map((chunk) => chunk.text)
                );
            } else {
                throw error;
            }
        }

        embedded.push(
            ...batch.map((chunk, index) => ({
                ...chunk,
                embedding: embeddings[index],
            }))
        );

        estimatedTokensUsed += batchTokens;

        const processed = embedded.length;

        const progress =
            30 + Math.round((processed / total) * 60);

        await reporter?.update({
            stage: "embedding",
            progress,
            message: `Embedding ${processed}/${total}`,
            totalChunks: total,
            processedChunks: processed,
        });
    }

    return embedded;
}
