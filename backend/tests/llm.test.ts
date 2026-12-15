import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ok = () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }), { status: 200 });
const limited = (retryAfter?: string) => new Response("rate limit", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });
const messages = [{ role: "user" as const, content: "hi" }];

let llm: typeof import("../src/lib/llm");
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetModules(); // fresh breaker state
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.env.GROQ_API_KEY = "test";
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  llm = await import("../src/lib/llm");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Groq rate-limit breaker", () => {
  it("mail sorting out of quota doesn't block the photo model", async () => {
    fetchMock.mockResolvedValueOnce(limited("1800"));
    await expect(llm.invokeLLM({ messages })).rejects.toThrow(/429/);
    expect(llm.isGroqCoolingDown()).toBe(true);
    expect(llm.isGroqCoolingDown(llm.VISION_MODEL)).toBe(false);

    fetchMock.mockResolvedValueOnce(ok());
    await expect(llm.invokeLLM({ messages, model: llm.VISION_MODEL, interactive: true })).resolves.toBeTruthy();
  });

  it("background calls still fail at once while their own model cools down", async () => {
    fetchMock.mockResolvedValueOnce(limited("1800"));
    await expect(llm.invokeLLM({ messages })).rejects.toThrow();
    await expect(llm.invokeLLM({ messages })).rejects.toThrow(/cooldown active/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an interactive call is tried even when the same model is cooling down", async () => {
    fetchMock.mockResolvedValueOnce(limited("1800"));
    await expect(llm.invokeLLM({ messages })).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(ok());
    await expect(llm.invokeLLM({ messages, interactive: true })).resolves.toBeTruthy();
  });

  it("an interactive call waits through a per-minute limit; a background one doesn't", async () => {
    fetchMock.mockResolvedValueOnce(limited("30")).mockResolvedValueOnce(ok());
    const p = llm.invokeLLM({ messages, interactive: true });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(p).resolves.toBeTruthy();

    fetchMock.mockResolvedValueOnce(limited("30"));
    await expect(llm.invokeLLM({ messages })).rejects.toThrow(/429/);
  });

  it("never waits more than 45 seconds in total, and says when to come back", async () => {
    fetchMock.mockResolvedValueOnce(limited("30")).mockResolvedValueOnce(limited("30"));
    const p = llm.invokeLLM({ messages, interactive: true }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const e = await p;
    expect(e).toBeInstanceOf(llm.GroqRateLimitError);
    expect(e.retryAfterMs).toBe(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
