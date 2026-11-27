
import {
    env,
    createExecutionContext,
    waitOnExecutionContext,
    SELF,
} from "cloudflare:test";

import { describe, it, expect } from "vitest";
import worker from "../src";

describe("Multimodal RAG Backend", () => {

    it("returns API health information (unit test)", async () => {
        const request = new Request(
            "http://example.com/"
        );

        const ctx = createExecutionContext();

        const response = await worker.fetch(
            request,
            env,
            ctx
        );

        await waitOnExecutionContext(ctx);

        expect(response.status).toBe(200);

        expect(await response.json()).toEqual({
            success: true,
            message: "RAG API is running",
        });
    });

    it("returns API health information (integration test)", async () => {
        const response = await SELF.fetch(
            "http://example.com/"
        );

        expect(response.status).toBe(200);

        const data = await response.json() as {
            success: boolean;
            message: string;
        };

        expect(data.success).toBe(true);
        expect(data.message).toBe("RAG API is running");
    });

    it("returns 404 for unknown routes", async () => {
        const response = await SELF.fetch(
            "http://example.com/nonexistent"
        );

        expect(response.status).toBe(404);
    });

});
