export const QDRANT_URL = "https://0fa66569-e8ec-422f-9548-211ebcc3ef1e.ap-northeast-2-0.aws.cloud.qdrant.io";

export const COLLECTION_NAME = "rag-pdf";

export const VECTOR_SIZE = 3072;

export const CHAT_MODEL: string = "gemini-3.1-flash-lite";

export const CHAT_FALLBACK_PROVIDER = "groq";

export const CHAT_FALLBACK_MODEL: string = "qwen/qwen3.8-27b";

export const EMBEDDING_MODEL = "gemini-embedding-2";

export const TOP_K = 5;

export const CHUNK_SIZE = 1000;

export const CHUNK_OVERLAP = 200;

export const DOCUMENT_TTL_HOURS = 0.5;


// config.ts

export const UPLOAD_LIMITS = [
    {
        limit: 3,
        windowSeconds: 60,
        suffix: "minute",
    },
    {
        limit: 10,
        windowSeconds: 3600,
        suffix: "hour",
    },
];

export const CHAT_LIMITS = [
    {
        limit: 3,
        windowSeconds: 60,
        suffix: "minute",
    },
    {
        limit: 20,
        windowSeconds: 3600,
        suffix: "hour",
    },
];