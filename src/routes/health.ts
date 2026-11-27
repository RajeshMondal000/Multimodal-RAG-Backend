
import { Hono } from "hono";

import {
    QDRANT_URL,
    CHAT_MODEL,
    EMBEDDING_MODEL,
} from "../config";

type Bindings = {
    GEMINI_API_KEY: string;
    QDRANT_API_KEY: string;
};

const health = new Hono<{ Bindings: Bindings }>();

const TIMEOUT_MS = 8000;

async function checkQdrant(apiKey: string): Promise<boolean> {
    try {
        const response = await fetch(
            `${QDRANT_URL}/collections`,
            {
                method: "GET",
                headers: {
                    "api-key": apiKey,
                    "Accept": "application/json",
                },
                signal: AbortSignal.timeout(TIMEOUT_MS),
            }
        );

        return response.ok;
    } catch (error) {
        console.error("[Health] Qdrant check failed:", error);
        return false;
    }
}

async function checkGeminiModel(
    apiKey: string,
    model: string
): Promise<boolean> {
    try {
        const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`,
            {
                method: "GET",
                headers: {
                    "x-goog-api-key": apiKey,
                },
                signal: AbortSignal.timeout(TIMEOUT_MS),
            }
        );

        return response.ok;
    } catch (error) {
        console.error(
            `[Health] Gemini model check failed: ${model}`,
            error
        );

        return false;
    }
}

health.get("/", async (c) => {
    const start = Date.now();

    const [
        qdrantAvailable,
        chatModelAvailable,
        embeddingModelAvailable,
    ] = await Promise.all([
        checkQdrant(c.env.QDRANT_API_KEY),

        checkGeminiModel(
            c.env.GEMINI_API_KEY,
            CHAT_MODEL
        ),

        checkGeminiModel(
            c.env.GEMINI_API_KEY,
            EMBEDDING_MODEL
        ),
    ]);

    const geminiAvailable =
        chatModelAvailable && embeddingModelAvailable;

    const geminiStatus =
        geminiAvailable
            ? "connected"
            : chatModelAvailable || embeddingModelAvailable
                ? "degraded"
                : "unavailable";

    const allHealthy =
        qdrantAvailable && geminiAvailable;

    c.header("Cache-Control", "no-store");

    return c.json({
        success: true,

        status: allHealthy ? "healthy" : "degraded",

        checkedAt: new Date().toISOString(),

        responseTime: Date.now() - start,

        services: {
            qdrant: {
                status: qdrantAvailable
                    ? "connected"
                    : "unavailable",
            },

            gemini: {
                status: geminiStatus,

                chatModel: CHAT_MODEL,
                chatModelAvailable,

                embeddingModel: EMBEDDING_MODEL,
                embeddingModelAvailable,
            },
        },
    });
});

export default health;
