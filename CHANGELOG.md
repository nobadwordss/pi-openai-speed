# Changelog

## [0.1.3]

- Document the difference between the selected speed, request tier, and server-reported tier.
- Verify HTTP retries preserve the complete Responses payload and tier rejections do not trigger downgrades or auth fallback. No runtime behavior changes.

## [0.1.2]

- Restore payload-hook and reported-tier status observations, branch-scoped `/reload` state, and idle waiting.
- Preserve observations across unrelated provider requests, hide the check option when unauthenticated, and report safe failure reasons (HTTP status / timeout).

## [0.1.1]

- Rename the npm package to `@nobadwords/pi-openai-fast`. The command is still `/speed`.
- Simplify `/speed status` to show the current selection and availability. Change speeds while the session is idle.

## [0.1.0]

- Add `/speed` for Standard, Fast, and Ultrafast on Pi's native OpenAI Responses provider. ChatGPT OAuth speeds come from an explicit account-catalog check.
- Keep the verified selection across `/reload` in the same session without another catalog lookup. Rechecking returns to Standard until you explicitly select a speed again.
- Preserve an existing request tier. `/speed status` distinguishes the selection, the latest payload-hook decision, and the latest tier reported by the server, including `default`.
