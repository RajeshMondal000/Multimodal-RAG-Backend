import { QdrantClient } from "@qdrant/js-client-rest";
import { Chunk } from "../types/chunk";


export interface SearchResult {
  score: number;
  text: string;
  page: number;
  index: number;
  documentId: string;
  fileName?: string;
}

export interface DocumentInfo {
  documentId: string;
  fileName: string;
  uploadedAt: string;
  chunks: number;
}


export class QdrantOperationError extends Error {
  readonly operation: string;
  readonly httpStatus?: number;

  constructor(operation: string, originalError: unknown) {
    const message =
      originalError instanceof Error
        ? originalError.message
        : String(originalError);

    super(message);

    this.name = "QdrantOperationError";
    this.operation = operation;

    const errorObject =
      typeof originalError === "object" &&
        originalError !== null
        ? originalError as Record<string, unknown>
        : {};

    this.httpStatus =
      typeof errorObject.status === "number"
        ? errorObject.status
        : undefined;

    Object.setPrototypeOf(
      this,
      QdrantOperationError.prototype
    );
  }
}


export class QdrantService {
  private client: QdrantClient;
  private collection: string;

  constructor(
    url: string,
    collection: string,
    apiKey: string
  ) {
    this.client = new QdrantClient({
      url,
      apiKey,
      https: true,
      port: 443,
    });

    this.collection = collection;
  }


  private async execute<T>(
    operation: string,
    request: () => Promise<T>
  ): Promise<T> {
    try {
      return await request();

    } catch (error) {
      if (error instanceof QdrantOperationError) {
        throw error;
      }

      const wrapped = new QdrantOperationError(
        operation,
        error
      );

      console.error(
        "[Qdrant] Operation failed",
        {
          operation,
          httpStatus: wrapped.httpStatus,
          message: wrapped.message,
        }
      );

      throw wrapped;
    }
  }


  async isAvailable(): Promise<boolean> {
    try {
      await this.client.getCollections();
      return true;

    } catch (error) {
      console.error(
        "[Qdrant] Connection check failed",
        {
          message: error instanceof Error
            ? error.message
            : String(error),
        }
      );

      return false;
    }
  }


  async ensureCollection(vectorSize: number): Promise<void> {
    return this.execute(
      "ensure_collection",
      async () => {
        const collections =
          await this.client.getCollections();

        const exists = collections.collections.some(
          (collection) =>
            collection.name === this.collection
        );

        if (!exists) {
          await this.client.createCollection(
            this.collection,
            {
              vectors: {
                size: vectorSize,
                distance: "Cosine",
              },
            }
          );
        }

        try {
          await this.client.createPayloadIndex(
            this.collection,
            {
              field_name: "documentId",
              field_schema: "keyword",
            }
          );

        } catch (error) {
          const message =
            error instanceof Error
              ? error.message.toLowerCase()
              : String(error).toLowerCase();

          const status =
            typeof error === "object" &&
              error !== null &&
              "status" in error
              ? (error as { status?: number }).status
              : undefined;

          // Only ignore an existing-index error.
          if (
            status !== 409 &&
            !message.includes("already exists")
          ) {
            throw error;
          }
        }
      }
    );
  }


  async upsertChunks(chunks: Chunk[]): Promise<void> {
    return this.execute(
      "upsert_chunks",
      async () => {
        const points = chunks.map((chunk) => ({
          id: chunk.id,
          vector: chunk.embedding!,
          payload: {
            documentId: chunk.documentId,
            fileName: chunk.fileName,
            uploadedAt: chunk.uploadedAt,
            page: chunk.page,
            title: chunk.title,
            index: chunk.index,
            text: chunk.text,
          },
        }));

        await this.client.upsert(this.collection, {
          wait: true,
          points,
        });
      }
    );
  }


  async search(
    documentId: string,
    vector: number[],
    limit = 5
  ): Promise<SearchResult[]> {
    return this.execute(
      "search",
      async () => {
        const response = await this.client.query(
          this.collection,
          {
            query: vector,
            limit,
            with_payload: true,
            with_vector: false,
            filter: {
              must: [
                {
                  key: "documentId",
                  match: {
                    value: documentId,
                  },
                },
              ],
            },
          }
        );

        return response.points.map((point) => ({
          score: point.score ?? 0,
          text: String(point.payload?.text ?? ""),
          page: Number(point.payload?.page ?? 0),
          index: Number(point.payload?.index ?? 0),
          documentId: String(
            point.payload?.documentId ?? ""
          ),
          fileName: String(
            point.payload?.fileName ?? ""
          ),
        }));
      }
    );
  }


  async listDocuments(): Promise<DocumentInfo[]> {
    return this.execute(
      "list_documents",
      async () => {
        const response = await this.client.scroll(
          this.collection,
          {
            limit: 10000,
            with_payload: true,
            with_vector: false,
          }
        );

        const map = new Map<string, DocumentInfo>();

        for (const point of response.points) {
          const payload = point.payload ?? {};

          const documentId = String(
            payload.documentId ?? ""
          );

          const fileName = String(
            payload.fileName ?? ""
          );

          if (!documentId) continue;

          if (!map.has(documentId)) {
            map.set(documentId, {
              documentId,
              fileName,
              uploadedAt: String(
                payload.uploadedAt ?? ""
              ),
              chunks: 0,
            });
          }

          map.get(documentId)!.chunks++;
        }

        return [...map.values()];
      }
    );
  }


  async deleteDocument(documentId: string): Promise<void> {
    return this.execute(
      "delete_document",
      async () => {
        await this.client.delete(this.collection, {
          wait: true,
          filter: {
            must: [
              {
                key: "documentId",
                match: {
                  value: documentId,
                },
              },
            ],
          },
        });
      }
    );
  }


  async deleteAllDocuments(): Promise<void> {
    return this.execute(
      "delete_all_documents",
      async () => {
        await this.client.delete(this.collection, {
          wait: true,
          filter: {},
        });
      }
    );
  }


  async collectionExists(): Promise<boolean> {
    return this.execute(
      "collection_exists",
      async () => {
        const response =
          await this.client.getCollections();

        return response.collections.some(
          (collection) =>
            collection.name === this.collection
        );
      }
    );
  }
}