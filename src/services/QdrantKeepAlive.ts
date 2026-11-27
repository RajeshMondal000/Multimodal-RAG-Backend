
import { QDRANT_URL } from "../config";

const COLLECTION = "rag-keepalive";
const POINT_ID = 1;

const KEEPALIVE_TEXT = `
Multimodal RAG Keep Alive Test Document.

This document verifies that Qdrant can store and retrieve
vector data through the automated Cloudflare Worker cron.

Operation: Upsert and Retrieval
Project: Multimodal RAG Backend
`;

async function qdrantRequest(
  path: string,
  apiKey: string,
  method = "GET",
  body?: unknown
): Promise<Response> {
  return fetch(`${QDRANT_URL}${path}`, {
    method,
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
}

export async function runQdrantKeepAlive(apiKey: string) {
  console.log("[KeepAlive] Starting Qdrant test");

  // 1. Check whether the dedicated collection exists.
  const collectionPath = `/collections/${COLLECTION}`;

  const check = await qdrantRequest(
    collectionPath,
    apiKey
  );

  if (check.status === 404) {
    // 2. Create the collection on first execution.
    const create = await qdrantRequest(
      collectionPath,
      apiKey,
      "PUT",
      {
        vectors: {
          size: 1,
          distance: "Cosine",
        },
      }
    );

    if (!create.ok) {
      throw new Error(
        `Collection creation failed: ${create.status} ${await create.text()}`
      );
    }
  } else if (!check.ok) {
    throw new Error(
      `Collection check failed: ${check.status} ${await check.text()}`
    );
  }

  // A fixed test vector avoids Gemini API calls.
  const vector = [1.0];

  // 3. Upsert one fixed point.
  const upsert = await qdrantRequest(
    `${collectionPath}/points?wait=true`,
    apiKey,
    "PUT",
    {
      points: [
        {
          id: POINT_ID,
          vector,
          payload: {
            text: KEEPALIVE_TEXT,
            type: "keepalive",
            updatedAt: new Date().toISOString(),
          },
        },
      ],
    }
  );

  if (!upsert.ok) {
    throw new Error(
      `Vector insertion failed: ${upsert.status} ${await upsert.text()}`
    );
  }

  console.log("[KeepAlive] Vector inserted successfully");

  // 4. Retrieve the point.
  const retrieval = await qdrantRequest(
    `${collectionPath}/points/query`,
    apiKey,
    "POST",
    {
      query: vector,
      limit: 1,
      with_payload: true,
      with_vector: false,
    }
  );

  if (!retrieval.ok) {
    throw new Error(
      `Vector retrieval failed: ${retrieval.status} ${await retrieval.text()}`
    );
  }

  const data = await retrieval.json() as {
    result?: {
      points?: Array<{
        id: number | string;
        payload?: {
          text?: string;
          type?: string;
        };
      }>;
    };
  };

  const found = data.result?.points?.some(
    (point) =>
      Number(point.id) === POINT_ID &&
      point.payload?.type === "keepalive" &&
      point.payload?.text === KEEPALIVE_TEXT
  );

  if (!found) {
    throw new Error("Keep-alive document was not retrieved");
  }

  console.log("[KeepAlive] Retrieval successful");
  console.log("[KeepAlive] Test completed successfully");

  return {
    success: true,
    inserted: true,
    retrieved: true,
    timestamp: new Date().toISOString(),
  };
}
