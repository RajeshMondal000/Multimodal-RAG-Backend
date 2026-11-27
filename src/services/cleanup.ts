
import { QdrantService } from "./QdrantService";
import { DocumentStore } from "./DocumentStore";
import {
  DOCUMENT_TTL_HOURS,
  COLLECTION_NAME,
  QDRANT_URL,
} from "../config";

type CleanupEnv = {
  DOCUMENTS: KVNamespace;
  QDRANT_API_KEY: string;
};

export async function cleanupExpiredDocuments(
  env: CleanupEnv
) {
  const list = await env.DOCUMENTS.list();

  const qdrant = new QdrantService(
    QDRANT_URL,
    COLLECTION_NAME,
    env.QDRANT_API_KEY
  );

  const documentStore = new DocumentStore(env.DOCUMENTS);

  // Check whether the RAG collection exists.
  let hasCollection: boolean;

  try {
    hasCollection = await qdrant.collectionExists();
  } catch (error) {
    console.error(
      "[Cleanup] Unable to connect to Qdrant. Cleanup postponed.",
      error
    );

    return;
  }

  const cutoff =
    Date.now() - DOCUMENT_TTL_HOURS * 60 * 60 * 1000;

  let deleted = 0;

  for (const key of list.keys) {
    if (key.name.endsWith(":chunks")) {
      continue;
    }

    const value = await env.DOCUMENTS.get(key.name);

    if (!value) continue;

    const doc = JSON.parse(value);

    const uploaded = new Date(doc.uploadedAt).getTime();

    if (!Number.isFinite(uploaded) || uploaded > cutoff) {
      continue;
    }

    // Delete vectors only when the collection exists
    // and this document was actually indexed.
    if (doc.indexed && hasCollection) {
      await qdrant.deleteDocument(doc.documentId);
    } else if (doc.indexed && !hasCollection) {
      console.warn(
        `[Cleanup] Collection missing. No vectors to delete for ${doc.documentId}`
      );
    }

    // Remove metadata and cached chunks.
    await documentStore.deleteDocument(doc.documentId);

    deleted++;
  }

  console.log(
    `[Cleanup] Completed. Deleted ${deleted} expired documents.`
  );
}
