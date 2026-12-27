import { expect } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

export function expectAcpHalt(parts: readonly LanguageModelV3StreamPart[], raw: string) {
  const terminal = parts.filter((part) => part.type === "error" || part.type === "finish")
  expect(terminal.map((part) => part.type)).toEqual(["error", "finish"])
  const [error, finish] = terminal
  const cause = error?.type === "error" ? error.error : undefined
  expect(cause).toBeInstanceOf(Error)
  expect((cause as Error).message).toContain(raw)
  expect(finish).toMatchObject({ finishReason: { unified: "error", raw } })
  expect(parts.at(-1)).toBe(finish)
}
