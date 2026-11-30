# Changelog

## [0.1.1]

- Rename the npm package to `@nobadwords/pi-openai-fast`. The command is still `/speed`.
- Simplify speed state. Reload starts at Standard, and `/speed status` shows the current selection and availability. Change speeds while the session is idle.

## [0.1.0]

- Add `/speed` for Standard, Fast, and Ultrafast on Pi's native OpenAI Responses provider. ChatGPT OAuth speeds come from an explicit account-catalog check.
- Keep the verified selection across `/reload` in the same session without another catalog lookup. Rechecking returns to Standard until you explicitly select a speed again.
- Preserve an existing request tier. `/speed status` distinguishes the selection, the latest payload-hook decision, and the latest tier reported by the server, including `default`.
