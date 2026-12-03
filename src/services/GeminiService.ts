import { uint8ArrayToBase64 } from "../utils/base64";
import { GoogleGenAI } from "@google/genai";

import {
  CHAT_MODEL,
  CHAT_FALLBACK_MODEL,
  EMBEDDING_MODEL,
} from "../config";

const GROQ_MAX_COMPLETION_TOKENS = 768;

export interface GeminiGenerationInfo {
  primaryProvider: "Gemini";
  primaryModel: string;

  modelProvider: "Gemini" | "Groq";
  modelUsed: string;

  fallbackUsed: boolean;

  fallbackReason?: {
    httpStatus?: number;
    providerStatus?: string;
    message: string;
  };
}



export interface GeneratedAnswer {
  answer: string;
  generation: GeminiGenerationInfo;
}


export class GeminiOperationError extends Error {
  readonly operation: string;
  readonly model: string;
  readonly httpStatus?: number;
  readonly providerStatus?: string;

  constructor(
    operation: string,
    model: string,
    details: {
      httpStatus?: number;
      providerStatus?: string;
      message: string;
    }
  ) {
    super(details.message);

    this.name = "GeminiOperationError";
    this.operation = operation;
    this.model = model;
    this.httpStatus = details.httpStatus;
    this.providerStatus = details.providerStatus;

    Object.setPrototypeOf(
      this,
      GeminiOperationError.prototype
    );
  }
}


export interface FallbackProviderFailure {
  provider: string;
  model: string;
  httpStatus?: number;
  providerStatus?: string;
  message: string;
}

export class GeminiFallbackError extends Error {
  readonly operation: string;
  readonly primaryFailure: GeminiOperationError;
  readonly fallbackFailure: FallbackProviderFailure;

  constructor(
    operation: string,
    primaryFailure: GeminiOperationError,
    fallbackFailure: FallbackProviderFailure
  ) {
    const primaryStatus = primaryFailure.httpStatus
      ? `HTTP ${primaryFailure.httpStatus}`
      : "No HTTP status";

    const fallbackStatus = fallbackFailure.httpStatus
      ? `HTTP ${fallbackFailure.httpStatus}`
      : "No HTTP status";

    super(
      `${operation} failed on both providers. ` +
      `Gemini (${primaryFailure.model}, ${primaryStatus}): ` +
      `${primaryFailure.message}. ` +
      `Groq (${fallbackFailure.model}, ${fallbackStatus}): ` +
      `${fallbackFailure.message}`
    );

    this.name = "GeminiFallbackError";
    this.operation = operation;
    this.primaryFailure = primaryFailure;
    this.fallbackFailure = fallbackFailure;

    Object.setPrototypeOf(
      this,
      GeminiFallbackError.prototype
    );
  }
}


function isRecord(
  value: unknown
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null
  );
}


function extractProviderError(error: unknown): {
  httpStatus?: number;
  providerStatus?: string;
  message: string;
} {
  const errorObject = isRecord(error) ? error : {};

  const rawMessage =
    error instanceof Error
      ? error.message
      : String(error);

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    parsed = null;
  }

  const root = isRecord(parsed) ? parsed : {};

  const providerError = isRecord(root.error)
    ? root.error
    : root;

  const statusValue =
    errorObject.status ??
    providerError.code ??
    root.code;

  const httpStatus =
    typeof statusValue === "number"
      ? statusValue
      : undefined;

  const providerStatus =
    typeof providerError.status === "string"
      ? providerError.status
      : undefined;

  const message =
    typeof providerError.message === "string"
      ? providerError.message
      : rawMessage;

  return {
    httpStatus,
    providerStatus,
    message,
  };
}

function resolveImageMimeType(file: File): string {
  const supported = [
    "image/png",
    "image/jpeg",
    "image/webp",
  ];

  const browserType = file.type.toLowerCase();

  if (supported.includes(browserType)) {
    return browserType;
  }

  const extension = file.name
    .split(".")
    .pop()
    ?.toLowerCase();

  const mimeByExtension: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };

  const resolved = mimeByExtension[extension ?? ""];

  if (!resolved) {
    throw new Error(
      `Unsupported image MIME type: ${file.type || "unknown"}`
    );
  }

  return resolved;
}

export class GeminiService {
  private client: GoogleGenAI;
  private groqApiKey: string;

  constructor(
    apiKey: string,
    groqApiKey = ""
  ) {
    this.client = new GoogleGenAI({
      apiKey,
    });

    this.groqApiKey = groqApiKey;
  }


  // ------------------------------------------------
  // COMMON GEMINI REQUEST HANDLER
  // ------------------------------------------------

  private async execute<T>(
    operation: string,
    model: string,
    request: () => Promise<T>
  ): Promise<T> {
    try {
      return await request();

    } catch (error) {
      if (error instanceof GeminiOperationError) {
        throw error;
      }

      const details = extractProviderError(error);

      const wrappedError = new GeminiOperationError(
        operation,
        model,
        details
      );

      // Never log document contents or prompts here.
      console.error(
        "[Gemini] API request failed",
        {
          operation,
          model,
          httpStatus: details.httpStatus,
          providerStatus: details.providerStatus,
          message: details.message,
        }
      );

      throw wrappedError;
    }
  }


  // ------------------------------------------------
  // EMBEDDING: SINGLE INPUT
  // ------------------------------------------------

  async createEmbedding(text: string): Promise<number[]> {
    return this.execute(
      "query_embedding",
      EMBEDDING_MODEL,
      async () => {
        const response =
          await this.client.models.embedContent({
            model: EMBEDDING_MODEL,
            contents: text,
          });

        const embedding =
          response.embeddings?.[0]?.values;

        if (!embedding) {
          throw new Error(
            "Gemini returned an empty query embedding."
          );
        }

        return embedding;
      }
    );
  }


  // ------------------------------------------------
  // EMBEDDING: BATCH INPUT
  // ------------------------------------------------

  async createEmbeddings(
    texts: string[]
  ): Promise<number[][]> {
    return this.execute(
      "document_embedding",
      EMBEDDING_MODEL,
      async () => {
        const response =
          await this.client.models.embedContent({
            model: EMBEDDING_MODEL,
            contents: texts.map((text) => ({
              parts: [{ text }],
            })) as any,
          });

        const rawEmbeddings = response.embeddings;

        if (!rawEmbeddings?.length) {
          throw new Error(
            "Gemini returned empty document embeddings."
          );
        }

        const embeddings: number[][] =
          rawEmbeddings.map((embedding, index) => {
            const values = embedding.values;

            if (!values || values.length === 0) {
              throw new Error(
                `Missing embedding for input ${index}.`
              );
            }

            return values;
          });

        if (embeddings.length !== texts.length) {
          throw new Error(
            `Embedding count mismatch: expected ${texts.length}, received ${embeddings.length}.`
          );
        }

        return embeddings;
      }
    );
  }


  // ------------------------------------------------
  // ANSWER GENERATION WITH AUTOMATIC FALLBACK
  // ------------------------------------------------

  private shouldFallback(
    error: GeminiOperationError
  ): boolean {
    const retryableStatuses = [
      404, // Model unavailable or not accessible
      408, // Request timeout
      429, // Rate limit / quota
      500,
      502,
      503, // Temporary overload
      504,
    ];

    if (
      error.httpStatus !== undefined &&
      retryableStatuses.includes(error.httpStatus)
    ) {
      return true;
    }

    const message = error.message.toLowerCase();

    return (
      message.includes("timeout") ||
      message.includes("timed out") ||
      message.includes("temporarily unavailable") ||
      message.includes("fetch failed") ||
      message.includes("network") ||
      message.includes("empty answer")
    );
  }


  private async generateWithModel(
    prompt: string,
    model: string
  ): Promise<string> {
    return this.execute(
      "answer_generation",
      model,
      async () => {
        const response =
          await this.client.models.generateContent({
            model,
            contents: prompt,
          });

        const answer = response.text?.trim();

        if (!answer) {
          throw new Error(
            "Gemini returned an empty answer."
          );
        }

        return answer;
      }
    );
  }


  private async generateWithGroq(
    prompt: string
  ): Promise<string> {
    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this.groqApiKey}`,
        },

        body: JSON.stringify({
          model: CHAT_FALLBACK_MODEL,

          messages: [
            {
              role: "user",
              content: prompt,
            },
          ],

          reasoning_effort: "none",
          temperature: 0.6,
          top_p: 0.8,

          max_completion_tokens: GROQ_MAX_COMPLETION_TOKENS,

          stream: false,
        }),

        signal: AbortSignal.timeout(120000),
      }
    );

    const data: unknown = await response.json();

    if (!response.ok) {
      const root =
        typeof data === "object" && data !== null
          ? data as Record<string, unknown>
          : {};

      const providerError =
        typeof root.error === "object" && root.error !== null
          ? root.error as Record<string, unknown>
          : {};

      const message =
        typeof providerError.message === "string"
          ? providerError.message
          : `Groq API returned HTTP ${response.status}`;

      throw {
        provider: "Groq",
        model: CHAT_FALLBACK_MODEL,
        httpStatus: response.status,
        providerStatus:
          typeof providerError.code === "string"
            ? providerError.code
            : undefined,
        message,
      } satisfies FallbackProviderFailure;
    }

    const result = data as {
      choices?: Array<{
        message?: {
          content?: string | null;
        };
      }>;
    };

    const answer =
      result.choices?.[0]?.message?.content?.trim();

    if (!answer) {
      throw {
        provider: "Groq",
        model: CHAT_FALLBACK_MODEL,
        message: "Groq returned an empty answer.",
      } satisfies FallbackProviderFailure;
    }

    return answer;
  }

  private async analyzeImageWithGroq(file: File): Promise<string> {
    if (!this.groqApiKey) {
      throw new Error("GROQ_API_KEY is not configured.");
    }

    const mimeType = resolveImageMimeType(file);

    const bytes = new Uint8Array(
      await file.arrayBuffer()
    );

    const imageBase64 = uint8ArrayToBase64(bytes);

    const prompt = `
                  You are preparing an image for a Retrieval-Augmented Generation system.

                  Extract all useful information from the image.

                  Include:
- Visible text and OCR
- Tables, charts, and graphs
- Diagrams and flowcharts
- UI components
- Important numbers and labels
- Captions and relationships

                  Return a detailed structured textual description suitable for semantic search.
                  `;

    let response: Response;

    try {
      response = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.groqApiKey}`,
          },
          body: JSON.stringify({
            model: CHAT_FALLBACK_MODEL,

            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: `
Analyze this image for a document RAG system.

Extract:
- All important visible text (OCR).
- Tables, charts and diagrams.
- Important numbers, labels and captions.
- Relationships and key visual information.

Return a concise, structured description.
Prioritize accurate information over lengthy explanations.
`,
                  },
                  {
                    type: "image_url",
                    image_url: {
                      url: `data:${mimeType};base64,${imageBase64}`,
                    },
                  },
                ],
              },
            ],

            reasoning_effort: "none",
            temperature: 0.6,
            top_p: 0.8,

            max_completion_tokens: GROQ_MAX_COMPLETION_TOKENS,

            stream: false,
          }),
          signal: AbortSignal.timeout(120000),
        }
      );
    } catch (error) {
      throw new Error(
        `Groq image request failed: ${error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const payload: unknown = await response.json().catch(() => null);

    const root =
      typeof payload === "object" && payload !== null
        ? payload as Record<string, unknown>
        : {};

    const providerError =
      typeof root.error === "object" && root.error !== null
        ? root.error as Record<string, unknown>
        : {};

    if (!response.ok) {
      const message =
        typeof providerError.message === "string"
          ? providerError.message
          : `HTTP ${response.status}`;

      throw new Error(
        `Groq image analysis failed (${response.status}): ${message}`
      );
    }

    const result = payload as {
      choices?: Array<{
        message?: {
          content?: string | null;
        };
      }>;
    };

    const answer =
      result.choices?.[0]?.message?.content?.trim();

    if (!answer) {
      throw new Error("Groq returned an empty image description.");
    }

    return answer;
  }



  async generateAnswer(
    prompt: string
  ): Promise<GeneratedAnswer> {

    // Primary provider: Gemini
    try {
      const answer = await this.generateWithModel(
        prompt,
        CHAT_MODEL
      );

      return {
        answer,

        generation: {
          primaryProvider: "Gemini",
          primaryModel: CHAT_MODEL,
          modelProvider: "Gemini",
          modelUsed: CHAT_MODEL,
          fallbackUsed: false,
        },
      };

    } catch (error) {

      if (!(error instanceof GeminiOperationError)) {
        throw error;
      }

      const primaryFailure = error;

      if (!this.shouldFallback(primaryFailure)) {
        throw primaryFailure;
      }

      console.warn(
        "[AI] Gemini primary model failed. Activating Groq fallback.",
        {
          primaryProvider: "Gemini",
          primaryModel: CHAT_MODEL,
          primaryStatus: primaryFailure.httpStatus,
          fallbackProvider: "Groq",
          fallbackModel: CHAT_FALLBACK_MODEL,
        }
      );

      // Backup provider: Groq
      try {
        const answer = await this.generateWithGroq(prompt);

        return {
          answer,

          generation: {
            primaryProvider: "Gemini",
            primaryModel: CHAT_MODEL,
            modelProvider: "Groq",
            modelUsed: CHAT_FALLBACK_MODEL,
            fallbackUsed: true,
            fallbackReason: {
              httpStatus: primaryFailure.httpStatus,
              providerStatus: primaryFailure.providerStatus,
              message: primaryFailure.message,
            },
          },
        };

      } catch (fallbackError) {

        const groqFailure =
          fallbackError as FallbackProviderFailure;

        console.error(
          "[AI] Both answer providers failed.",
          {
            gemini: {
              model: primaryFailure.model,
              status: primaryFailure.httpStatus,
              message: primaryFailure.message,
            },

            groq: groqFailure,
          }
        );

        throw new GeminiFallbackError(
          "answer_generation",
          primaryFailure,
          groqFailure
        );
      }
    }
  }


  // ------------------------------------------------
  // IMAGE ANALYSIS
  // ------------------------------------------------

  async analyzeImage(file: File): Promise<string> {
    const mimeType = resolveImageMimeType(file);

    try {
      return await this.execute(
        "image_analysis",
        CHAT_MODEL,
        async () => {
          const bytes = new Uint8Array(
            await file.arrayBuffer()
          );

          const response =
            await this.client.models.generateContent({
              model: CHAT_MODEL,
              contents: [
                {
                  inlineData: {
                    mimeType,
                    data: uint8ArrayToBase64(bytes),
                  },
                },
                {
                  text: `
                        You are preparing an image for a Retrieval-Augmented Generation system.

                        Extract:
- Visible text and OCR
- Tables, charts and graphs
- Diagrams and flowcharts
- UI components
- Important numbers and labels
- Captions and relationships

                        Return a detailed structured textual description suitable for semantic search.
                        `,
                },
              ],
            });

          const answer = response.text?.trim();

          if (!answer) {
            throw new Error("Gemini returned an empty image description.");
          }

          return answer;
        }
      );

    } catch (error) {
      if (
        !(error instanceof GeminiOperationError) ||
        !this.shouldFallback(error)
      ) {
        throw error;
      }

      console.warn(
        "[AI] Gemini image analysis failed. Activating Groq vision fallback.",
        {
          model: CHAT_MODEL,
          fallbackModel: CHAT_FALLBACK_MODEL,
          status: error.httpStatus,
        }
      );

      try {
        return await this.analyzeImageWithGroq(file);

      } catch (fallbackError) {
        throw new GeminiFallbackError(
          "image_analysis",
          error,
          {
            provider: "Groq",
            model: CHAT_FALLBACK_MODEL,
            httpStatus:
              typeof fallbackError === "object" &&
                fallbackError !== null &&
                "httpStatus" in fallbackError
                ? Number(
                  (fallbackError as { httpStatus: number }).httpStatus
                )
                : undefined,
            message:
              fallbackError instanceof Error
                ? fallbackError.message
                : String(fallbackError),
          }
        );
      }
    }
  }
}