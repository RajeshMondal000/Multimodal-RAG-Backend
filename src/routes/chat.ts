import { Hono } from "hono";

import {
    CHAT_LIMITS,
    COLLECTION_NAME,
    QDRANT_URL,
    VECTOR_SIZE,
} from "../config";

import {
    GeminiService,
    GeminiOperationError,
    GeminiFallbackError,
} from "../services/GeminiService";

import { ChunkService } from "../services/ChunkService";
import {
    QdrantService,
    QdrantOperationError,
    type SearchResult,
} from "../services/QdrantService";

import { RAGService } from "../services/RAGService";
import { DocumentStore } from "../services/DocumentStore";

import { retrieveChunks } from "../rag/retrieval";
import { buildPrompt } from "../rag/prompt";
import { RateLimiter } from "../services/RateLimiter";


type Bindings = {
    GEMINI_API_KEY: string;
    GROQ_API_KEY: string;
    QDRANT_API_KEY: string;
    RATE_LIMITS: KVNamespace;
    DOCUMENTS: KVNamespace;
};


const chat = new Hono<{ Bindings: Bindings }>();


function statusDescription(
    error: GeminiOperationError
): string {
    const parts: string[] = [];

    if (error.httpStatus) {
        parts.push(`HTTP ${error.httpStatus}`);
    }

    if (error.providerStatus) {
        parts.push(error.providerStatus);
    }

    return parts.length
        ? ` (${parts.join(" / ")})`
        : "";
}


function geminiFailureDetails(error: unknown) {
    if (error instanceof GeminiFallbackError) {
        const primary = error.primaryFailure;
        const fallback = error.fallbackFailure;

        return {
            code: "AI_BOTH_PROVIDERS_FAILED",
            stage: "answer_generation",

            message:
                `Gemini model "${primary.model}" failed. ` +
                `Groq backup model "${fallback.model}" also failed: ` +
                fallback.message,

            attempts: [
                {
                    provider: "Gemini",
                    model: primary.model,
                    httpStatus: primary.httpStatus,
                    providerStatus: primary.providerStatus,
                    message: primary.message,
                },
                {
                    provider: fallback.provider,
                    model: fallback.model,
                    httpStatus: fallback.httpStatus,
                    providerStatus: fallback.providerStatus,
                    message: fallback.message,
                },
            ],
        };
    }

    if (error instanceof GeminiOperationError) {
        return {
            code: `GEMINI_${error.operation.toUpperCase()}_FAILED`,
            provider: "Gemini",
            stage: error.operation,
            model: error.model,
            httpStatus: error.httpStatus,
            providerStatus: error.providerStatus,

            message:
                `Gemini operation "${error.operation}" failed ` +
                `using model "${error.model}"` +
                `${statusDescription(error)}: ${error.message}`,
        };
    }

    return {
        code: "GEMINI_UNKNOWN_ERROR",
        provider: "Gemini",
        stage: "unknown",
        message:
            error instanceof Error
                ? error.message
                : String(error),
    };
}


function qdrantFailureDetails(
    error: QdrantOperationError
) {
    const status = error.httpStatus
        ? ` (HTTP ${error.httpStatus})`
        : "";

    return {
        code: "QDRANT_OPERATION_FAILED",
        provider: "Qdrant",
        stage: error.operation,
        httpStatus: error.httpStatus,

        message:
            `Qdrant operation "${error.operation}" failed` +
            `${status}: ${error.message}`,
    };
}


function logFailure(
    stage: string,
    error: unknown,
    rayId?: string
) {
    console.error(
        `[Chat] ${stage} failed`,
        {
            rayId,
            errorName:
                error instanceof Error
                    ? error.name
                    : "UnknownError",
            message:
                error instanceof Error
                    ? error.message
                    : String(error),
        }
    );
}


chat.post("/", async (c) => {
    try {
        // --------------------------------------------
        // 1. RATE LIMITING
        // --------------------------------------------

        const ip =
            c.req.header("CF-Connecting-IP") ?? "unknown";

        const limiter = new RateLimiter(
            c.env.RATE_LIMITS
        );

        const rateLimit = await limiter.check(
            `chat:${ip}`,
            CHAT_LIMITS
        );

        if (!rateLimit.allowed) {
            return c.json(
                {
                    success: false,
                    error: {
                        code: "CHAT_RATE_LIMIT",
                        stage: "rate_limiting",
                        message:
                            "You've reached the query limit. Please wait before asking more questions.",
                    },
                },
                429
            );
        }


        // --------------------------------------------
        // 2. VALIDATE REQUEST
        // --------------------------------------------

        const body = await c.req.json();

        const question =
            typeof body.question === "string"
                ? body.question.trim()
                : "";

        const documentId =
            typeof body.documentId === "string"
                ? body.documentId.trim()
                : "";

        const useGeneralKnowledge =
            body.useGeneralKnowledge === true;

        if (!documentId) {
            return c.json(
                {
                    success: false,
                    error: {
                        code: "DOCUMENT_ID_REQUIRED",
                        message: "documentId is required.",
                    },
                },
                400
            );
        }

        if (!question) {
            return c.json(
                {
                    success: false,
                    error: {
                        code: "QUESTION_REQUIRED",
                        message: "Question is required.",
                    },
                },
                400
            );
        }


        // --------------------------------------------
        // 3. VERIFY DOCUMENT EXISTS
        // --------------------------------------------

        const doc = await c.env.DOCUMENTS.get(documentId);

        if (!doc) {
            return c.json(
                {
                    success: false,
                    error: {
                        code: "DOCUMENT_NOT_FOUND",
                        stage: "document_lookup",
                        message: "Document not found.",
                    },
                },
                404
            );
        }

        const metadata = JSON.parse(doc) as {
            indexed?: boolean;
        };


        // --------------------------------------------
        // 4. INITIALIZE SERVICES
        // --------------------------------------------

        const gemini = new GeminiService(
            c.env.GEMINI_API_KEY,
            c.env.GROQ_API_KEY
        );

        const qdrant = new QdrantService(
            QDRANT_URL,
            COLLECTION_NAME,
            c.env.QDRANT_API_KEY
        );


        // --------------------------------------------
        // 5. CHECK QDRANT CONNECTION
        // --------------------------------------------

        if (!(await qdrant.isAvailable())) {
            return c.json(
                {
                    success: false,
                    error: {
                        code: "QDRANT_UNAVAILABLE",
                        provider: "Qdrant",
                        stage: "connection_check",
                        message:
                            "Qdrant is unavailable. The vector database connection failed before retrieval could begin. Check the Qdrant Worker secret, cluster availability, and connection settings.",
                    },
                },
                503
            );
        }


        // --------------------------------------------
        // 6. ENSURE COLLECTION EXISTS
        // --------------------------------------------

        try {
            await qdrant.ensureCollection(VECTOR_SIZE);

        } catch (error) {
            logFailure("Qdrant collection setup", error);

            const details =
                error instanceof QdrantOperationError
                    ? qdrantFailureDetails(error)
                    : {
                        code: "QDRANT_COLLECTION_SETUP_FAILED",
                        provider: "Qdrant",
                        stage: "ensure_collection",
                        message:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    };

            return c.json(
                {
                    success: false,
                    error: details,
                },
                502
            );
        }


        // --------------------------------------------
        // 7. INITIALIZE RAG SERVICE
        // --------------------------------------------

        const documentStore = new DocumentStore(
            c.env.DOCUMENTS
        );

        const rag = new RAGService(
            new ChunkService(),
            gemini,
            qdrant,
            documentStore
        );


        // --------------------------------------------
        // 8. INDEX DOCUMENT IF REQUIRED
        // --------------------------------------------

        if (!metadata.indexed) {
            try {
                await rag.indexDocument(documentId);

            } catch (error) {
                logFailure("Document indexing", error);

                if (error instanceof GeminiOperationError) {
                    return c.json(
                        {
                            success: false,
                            error: geminiFailureDetails(error),
                        },
                        502
                    );
                }

                if (error instanceof QdrantOperationError) {
                    return c.json(
                        {
                            success: false,
                            error: qdrantFailureDetails(error),
                        },
                        502
                    );
                }

                return c.json(
                    {
                        success: false,
                        error: {
                            code: "DOCUMENT_INDEXING_FAILED",
                            stage: "document_indexing",
                            message:
                                error instanceof Error
                                    ? error.message
                                    : String(error),
                        },
                    },
                    500
                );
            }
        }


        // --------------------------------------------
        // 9. EMBED QUESTION AND RETRIEVE CHUNKS
        // --------------------------------------------

        let chunks: SearchResult[];

        try {
            chunks = await retrieveChunks(
                gemini,
                qdrant,
                documentId,
                question
            );

        } catch (error) {
            logFailure("Context retrieval", error);

            if (error instanceof GeminiOperationError) {
                return c.json(
                    {
                        success: false,
                        error: geminiFailureDetails(error),
                    },
                    502
                );
            }

            if (error instanceof QdrantOperationError) {
                return c.json(
                    {
                        success: false,
                        error: qdrantFailureDetails(error),
                    },
                    502
                );
            }

            return c.json(
                {
                    success: false,
                    error: {
                        code: "CONTEXT_RETRIEVAL_FAILED",
                        stage: "context_retrieval",
                        message:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    },
                },
                500
            );
        }


        // Log only counts. Never log document content or prompts.
        console.info(
            "[Chat] Context retrieval completed",
            {
                chunksRetrieved: chunks.length,
            }
        );


        // --------------------------------------------
        // 10. BUILD PROMPT
        // --------------------------------------------

        const prompt = buildPrompt(
            question,
            chunks,
            useGeneralKnowledge
        );


        // --------------------------------------------
        // 11. GENERATE ANSWER
        // --------------------------------------------

        let generated;

        try {
            generated = await gemini.generateAnswer(prompt);

        } catch (error) {
            logFailure("Gemini answer generation", error);

            if (
                error instanceof GeminiOperationError ||
                error instanceof GeminiFallbackError
            ) {
                return c.json(
                    {
                        success: false,
                        error: geminiFailureDetails(error),
                    },
                    502
                );
            }

            return c.json(
                {
                    success: false,
                    error: {
                        code: "GEMINI_GENERATION_UNKNOWN_ERROR",
                        provider: "Gemini",
                        stage: "answer_generation",
                        message:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    },
                },
                502
            );
        }


        // --------------------------------------------
        // 12. SUCCESS
        // --------------------------------------------

        return c.json({
            success: true,

            documentId,
            question,

            answer: generated.answer,

            generation: generated.generation,

            sources: chunks.map((chunk) => ({
                page: chunk.page,
                score: chunk.score,
                index: chunk.index,
            })),
        });


    } catch (error) {
        const rayId = c.req.header("cf-ray");

        logFailure(
            "Unhandled chat request",
            error,
            rayId
        );

        return c.json(
            {
                success: false,
                error: {
                    code: "CHAT_INTERNAL_ERROR",
                    stage: "request",
                    rayId,
                    message:
                        "An unexpected backend error occurred. Check the Worker logs using the Ray ID for details.",
                },
            },
            500
        );
    }
});


export default chat;