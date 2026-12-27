import { describe, expect, test } from "bun:test"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Stream } from "effect"
import plugin from "../src/index.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"
import { expectAcpHalt } from "./fixtures/expect-acp-halt.js"

type FakeEvent =
  | { kind: "spawn"; pid: number; argv: string[] }
  | { kind: "resume"; pid: number; sessionId: string }
  | { kind: "prompt"; pid: number; description: string; cardModel?: string; tools: string[]; modelId?: string }

const sessionID = "test-seat"
const modelID = "gemini-4-neon"
const normalFinish = { unified: "stop", raw: "end_turn" }

async function withFakeAgy(check: (fixture: {
  bridge: SessionBridgeManager
  store: Map<string, unknown>
  reopen: () => Promise<SessionBridgeManager>
  directory: string
  events: () => FakeEvent[]
}) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "agy-seat-test-"))
  const launcher = join(directory, "agy")
  const script = fileURLToPath(new URL("./fixtures/fake-agy.mjs", import.meta.url))
  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const env = {
    AGY_BIN: launcher,
    ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
  }
  const previousEnv = Object.keys(env).map((key) => [key, process.env[key]] as const)
  const store = new Map<string, unknown>()
  resetSharedCatalogForTests()
  const open = () => new SessionBridgeManager({
    location: { directory },
    session: { get: () => Effect.succeed({ location: { directory } }) },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => void store.delete(key)),
    },
  } as never, directory, undefined, { readPreamble: () => undefined })
  let bridge = open()
  try {
    writeFileSync(launcher, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o755 })
    Object.assign(process.env, env)
    // Use Pure ACP so the fixture needs only the child's stdio, without an MCP listener.
    await bridge.setCodeMode(sessionID, false)
    const log = join(directory, "fake-agy.jsonl")
    await check({
      bridge,
      store,
      reopen: async () => {
        await bridge.disposeAll()
        bridge = open()
        return bridge
      },
      directory,
      events: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [],
    })
  } finally {
    try {
      await bridge.disposeAll()
    } finally {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      resetSharedCatalogForTests()
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

function writeCard(directory: string, agent: string, tools: string, folder = ".agents") {
  const cards = join(directory, folder, "agents")
  mkdirSync(cards, { recursive: true })
  writeFileSync(join(cards, `${agent}.md`), `---
description: ${agent} seat
model: gemini-4-neon
tools: [${tools}]
---
Test seat card.
`)
}

function call(text: string, agent?: string, id = sessionID): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text }] }],
    headers: {
      "x-opencode-session-id": id,
      "x-opencode-variant": "low",
      ...(agent === undefined ? {} : { "x-opencode-agent": agent }),
    },
  }
}

async function readParts(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

function finishReasons(parts: LanguageModelV3StreamPart[]) {
  return parts.filter((part) => part.type === "finish").map((part) => part.finishReason)
}

function responseText(parts: LanguageModelV3StreamPart[]) {
  return parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
}

function expectAgentArgv(argv: string[], agent: string) {
  expect(argv[0]).toBe("acp")
  expect(argv.filter((arg) => arg === "--agent")).toHaveLength(1)
  expect(argv[argv.indexOf("--agent") + 1]).toBe(agent)
}

describe.skipIf(process.platform === "win32")("named Antigravity seats and ACP halts", () => {
  test("model.request requires a build card and keeps the selected seat through compaction", async () => {
    await withFakeAgy(async ({ bridge, directory, events, store }) => {
      // Avoid background model discovery: every recorded process belongs to this test.
      store.set("antigravity-acp:model-catalog:v1", { updatedAt: Date.now(), models: bridge.getModels() })
      const hooks = new Map<string, (input: any) => Effect.Effect<void>>()
      const hook = (name: string, fn: any, options?: { providerID?: string }) => {
        if (options?.providerID === ACP_PROVIDER_ID) hooks.set(name, fn)
        return Effect.void
      }
      const ctx = {
        location: { directory },
        session: { hook, get: () => Effect.succeed({ location: { directory } }) },
        aisdk: { hook },
        provider: { transform: () => Effect.void, reload: () => Effect.void },
        event: { subscribe: () => Stream.empty },
        rpc: { register: (_: unknown, handlers: any) => {
          hooks.set("setCodeMode", handlers.setCodeMode)
          return Effect.void
        } },
        storage: {
          get: (key: string) => Effect.succeed(store.get(key)),
          set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
          remove: (key: string) => Effect.sync(() => void store.delete(key)),
        },
      }
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        yield* (plugin as any).effect(ctx)
        yield* hooks.get("setCodeMode")!({ sessionID, codeModeEnabled: false })
        const model = { providerID: ACP_PROVIDER_ID, modelID, variant: "low" }
        const sdk: { model: typeof model; language?: LanguageModelV3 } = { model }
        yield* hooks.get("language")!(sdk)
        const request = async (agent: string, kind: "primary" | "compaction") => {
          const headers = {}
          await Effect.runPromise(hooks.get("model.request")!({ sessionID, model, agent, kind, headers }))
          expect(headers).toMatchObject({ "x-opencode-agent": agent, "x-opencode-request-kind": kind })
          return sdk.language!.doGenerate({ prompt: call(kind).prompt, headers })
        }
        yield* Effect.promise(async () => {
          await expect(request("build", "primary")).rejects.toThrow(".agents/agents/build.md")
          expect(events()).toEqual([])
          writeCard(directory, "build", "run_command")
          writeCard(directory, "planner", "read_file")
          await request("build", "primary")
          await request("planner", "primary")
          await request("planner", "compaction")
          const spawns = events().filter((event) => event.kind === "spawn")
          expect(spawns).toHaveLength(2)
          expectAgentArgv(spawns[0].argv, "build")
          expectAgentArgv(spawns[1].argv, "planner")
          expect(events().filter((event) => event.kind === "prompt").map(({ pid, description }) => [pid, description]))
            .toEqual([[spawns[0].pid, "build seat"], [spawns[1].pid, "planner seat"], [spawns[1].pid, "planner seat"]])
        })
      })))
    })
  })

  test("passes the header as argv, loads the workspace card, and respawns on a name change", async () => {
    await withFakeAgy(async ({ bridge, directory, events }) => {
      writeCard(directory, "planner", "read_file")
      writeCard(directory, "reviewer", "read_file, run_command")
      const model = bridge.createLanguageModel(modelID)

      const first = await readParts((await model.doStream(call("Plan the change", "planner"))).stream)
      expect(finishReasons(first)).toEqual([normalFinish])
      expect(first.some((part) => part.type === "error")).toBe(false)
      expect(responseText(first)).toBe("Reply from planner seat")
      const followup = await readParts((await model.doStream(call("Refine the plan", "planner"))).stream)
      expect(finishReasons(followup)).toEqual([normalFinish])
      const switched = await readParts((await model.doStream(call("Review the change", "reviewer"))).stream)
      expect(finishReasons(switched)).toEqual([normalFinish])
      expect(responseText(switched)).toBe("Reply from reviewer seat")

      const spawns = events().filter((event) => event.kind === "spawn")
      expect(spawns).toHaveLength(2)
      expectAgentArgv(spawns[0].argv, "planner")
      expectAgentArgv(spawns[1].argv, "reviewer")
      expect(spawns[0].pid).not.toBe(spawns[1].pid)
      const prompts = events().filter((event) => event.kind === "prompt")
      expect(prompts.map(({ pid }) => pid)).toEqual([spawns[0].pid, spawns[0].pid, spawns[1].pid])
      expect(prompts[0]).toMatchObject({
        cardModel: "gemini-4-neon", modelId: "gemini-4-neon-low", tools: ["read_file"],
      })
      expect(prompts[2]).toMatchObject({
        cardModel: "gemini-4-neon", modelId: "gemini-4-neon-low", tools: ["read_file", "run_command"],
      })
    })
  })

  test("resumes only the same role after reload and drops it for an unnamed turn", async () => {
    await withFakeAgy(async ({ bridge, directory, events, reopen }) => {
      writeCard(directory, "planner", "read_file")
      writeCard(directory, "reviewer", "run_command")
      await bridge.createLanguageModel(modelID).doGenerate(call("Plan", "planner"))
      const first = events().find((event) => event.kind === "spawn")!
      const reopened = await reopen()
      await reopened.createLanguageModel(modelID).doGenerate(call("Continue", "planner"))
      const changed = (await reopen()).createLanguageModel(modelID)
      await changed.doGenerate(call("Review", "reviewer"))
      await changed.doGenerate(call("No role"))
      const spawns = events().filter((event) => event.kind === "spawn")
      expect(spawns).toHaveLength(4)
      expectAgentArgv(spawns[1].argv, "planner")
      expectAgentArgv(spawns[2].argv, "reviewer")
      expect(spawns[3].argv).not.toContain("--agent")
      expect(events().filter((event) => event.kind === "resume")).toEqual([
        { kind: "resume", pid: spawns[1].pid, sessionId: `fake-agy-${first.pid}` },
      ])
    })
  })

  test("leaves an initialized agentless warm spare available for an unnamed session", async () => {
    await withFakeAgy(async ({ bridge, directory, events }) => {
      writeCard(directory, "planner", "read_file")
      const unnamedSession = "test-unnamed-seat"
      await bridge.setCodeMode(unnamedSession, false)
      await bridge.warmSession()
      // warmSession returns before initialize/authenticate complete.
      await (bridge as unknown as { warmSpareLock?: Promise<void> }).warmSpareLock
      const warmed = events().filter((event) => event.kind === "spawn")
      expect(warmed).toHaveLength(1)
      expect(warmed[0].argv).not.toContain("--agent")

      const model = bridge.createLanguageModel(modelID)
      const named = await model.doGenerate(call("Plan the change", "planner"))
      expect(named.finishReason).toEqual(normalFinish)
      expect(named.content).toEqual([{ type: "text", text: "Reply from planner seat" }])
      const unnamed = await model.doGenerate(call("Explain the change", undefined, unnamedSession))
      expect(unnamed.finishReason).toEqual(normalFinish)
      expect(unnamed.content).toEqual([{ type: "text", text: "Reply from default assistant" }])

      const spawns = events().filter((event) => event.kind === "spawn")
      expect(spawns).toHaveLength(2)
      expectAgentArgv(spawns[1].argv, "planner")
      expect(events().filter((event) => event.kind === "prompt").map(({ pid }) => pid))
        .toEqual([spawns[1].pid, warmed[0].pid])
    })
  })

  test("refuses a name without a matching .agents/agents card before sending a prompt", async () => {
    await withFakeAgy(async ({ bridge, directory, events }) => {
      const agent = "missing-ldv-443-seat"
      writeCard(directory, "planner", "read_file")
      writeCard(directory, agent, "read_file", ".opencode")
      const model = bridge.createLanguageModel(modelID)
      await expect(model.doStream(call("Do the work", agent))).rejects.toThrow(agent)
      await expect(model.doStream(call("Wrong directory", "../agents/planner"))).rejects.toThrow("../agents/planner")
      expect(events()).toEqual([])
    })
  })

  const halts = [
    ["streamed quota", "quota_cooldown"],
    ["streamed forbidden", "api_error_halted"],
    ["rpc quota status", "quota_cooldown"],
    ["rpc forbidden status", "api_error_halted"],
    ["rpc quota code", "quota_cooldown"],
    ["rpc forbidden code", "api_error_halted"],
  ] as const

  test.each(halts)("%s and the following circuit block report error finishes", async (prompt, raw) => {
    await withFakeAgy(async ({ bridge, events }) => {
      const model = bridge.createLanguageModel(modelID)
      const first = await readParts((await model.doStream(call(prompt))).stream)
      expectAcpHalt(first, raw)
      const blocked = await readParts((await model.doStream(call("Retry the work"))).stream)
      expectAcpHalt(blocked, "circuit_open")
      await expect(model.doGenerate(call("Retry the work"))).rejects.toThrow("circuit_open")
      expect(events().map(({ kind }) => kind)).toEqual(["spawn", "prompt"])
    })
  })

  test.each(["quota_cooldown", "api_error_halted", "circuit_open"])(
    "reports an error when ACP returns the %s stop reason directly",
    async (raw) => {
      await withFakeAgy(async ({ bridge, events }) => {
        const model = bridge.createLanguageModel(modelID)
        const parts = await readParts((await model.doStream(call(raw))).stream)
        expectAcpHalt(parts, raw)
        await expect(model.doGenerate(call(raw))).rejects.toThrow(raw)
        expect(events().map(({ kind }) => kind)).toEqual(["spawn", "prompt", "prompt"])
      })
    },
  )
})
