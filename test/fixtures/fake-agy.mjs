import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const argv = process.argv.slice(2)
const agentIndex = argv.indexOf("--agent")
const agent = agentIndex === -1 ? undefined : argv[agentIndex + 1]
const cardPath = agent && join(".agents", "agents", `${agent}.md`)
// Like agy, the fake uses the default assistant when the named card is absent.
const card = cardPath && existsSync(cardPath) ? readFileSync(cardPath, "utf8") : ""
const description = /^description: (.+)$/m.exec(card)?.[1] ?? "default assistant"
const cardModel = /^model: (.+)$/m.exec(card)?.[1]
const tools = /^tools: \[(.+)\]$/m.exec(card)?.[1].split(", ") ?? []
const models = new Map()

function record(event) {
  appendFileSync("fake-agy.jsonl", JSON.stringify({ pid: process.pid, ...event }) + "\n")
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
}

function text(sessionId, message) {
  send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } } },
  })
}

const streamedErrors = {
  "streamed quota": "RESOURCE_EXHAUSTED: seat quota reached",
  "streamed forbidden": "PERMISSION_DENIED: access denied",
}
const requestErrors = {
  "rpc quota status": { code: -32603, message: "Request failed", data: { status: "RESOURCE_EXHAUSTED" } },
  "rpc forbidden status": { code: -32603, message: "Request failed", data: { status: "PERMISSION_DENIED" } },
  "rpc quota code": { code: 429, message: "Request failed" },
  "rpc forbidden code": { code: 403, message: "Request failed" },
}
const stopReasons = new Set(["quota_cooldown", "api_error_halted", "circuit_open"])

record({ kind: "spawn", argv })
const input = createInterface({ input: process.stdin })
input.on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return

  switch (method) {
    case "session/new":
      send({ id, result: { sessionId: `fake-agy-${process.pid}` } })
      return
    case "session/resume":
      record({ kind: "resume", sessionId: params.sessionId })
      break
    case "session/set_model":
      models.set(params.sessionId, params.modelId)
      break
    case "session/prompt": {
      const { sessionId, prompt } = params
      record({ kind: "prompt", description, cardModel, tools, modelId: models.get(sessionId) })
      const request = prompt.find((block) => block.type === "text")?.text
      if (Object.hasOwn(requestErrors, request)) {
        send({ id, error: requestErrors[request] })
        return
      }
      if (stopReasons.has(request)) {
        send({ id, result: { stopReason: request } })
        return
      }
      text(sessionId, streamedErrors[request] ?? `Reply from ${description}`)
      send({ id, result: { stopReason: "end_turn" } })
      return
    }
  }
  send({ id, result: {} })
})
