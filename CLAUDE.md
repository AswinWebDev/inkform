# Inkform — instructions for every session

Hackathon entry (Burn The Chat — OpenUI Buildathon, Application track) by **Aswin Vinod**. Read `README.md`
(architecture, commands) and `docs/SUBMISSION.md` (deadline, submission checklist) before changing things.
The original product brief is `02_APP_IDEA.md`; rules/judging are in `01_HACKATHON_BRIEF.md`.
Those three files are private notes: gitignored, present only on the dev Mac. Never commit them.
Repo: https://github.com/AswinWebDev/inkform (public).

## Decisions made by the user (do not change without asking)
- LLM provider is **Venice** (OpenAI-compatible, `server/llm/venice.ts`), key in `.env` as `VENICE_API_KEY`.
- Models: **DeepSeek V4.1 Flash** (`deepseek-v4-1-flash`) is primary. If DeepSeek does not work, use
  **MiniMax M4** (`minimax-m4`). **Do not use GLM** (the user called GLM 5.2 outdated; it also has no vision on Venice).
  MiniMax M4 is currently the reviewer and automatic fallback.

## Invariants
- Never commit, print or copy `.env` or the Venice key. `.env` is gitignored.
- The Blender worker (`blender/worker.py`) only executes its fixed geometry ops on numbers the server has
  evaluated and clamped (`server/plan/resolve.ts`). Never let model output become executable code.
- Parameters are wired by the compiler (`server/plan/compile.ts`), never by the model; generated OpenUI panels
  are validated against real capabilities (`server/llm/panel.ts`) and fall back to a deterministic panel.
- The OpenUI component library is defined once in `shared/openui-library.ts` (server prompt + browser renderers).
  Bump `PANEL_VERSION` in `server/llm/panel.ts` when the panel prompt changes (cached panels are keyed by it).
- "Make it real" looks: the model only picks from the menus in `shared/look.ts`; `sanitizeLook` drops anything
  else. Blender applies surfaces with fixed ops (`foliage_bmesh`, `add_style_modifiers` in `blender/worker.py`).
  Motion math (`partMotionAt`, `objectMotionAt`) is pure and shared, so an animated export can reuse it.
- Repeated parts (same parent + same name without position words) share controls via `shared/links.ts`,
  applied in both the browser store and `setParams` on the server.
- Stroke clean-up (`shared/cleanup.ts`) and repeated-part layout (`server/plan/layout.ts`) run in the compiler.
  Cleaned `paths` in shapes and a recipe's `fit` are compiler-written only (the resolver clamps `paths`). The
  person's original strokes are never modified (Compare with drawing, Hand-drawn mode). `plan.clean` (default
  true) selects Clean / Hand-drawn; recompiles must respect it (`newBBoxCache(view, clean)`).
- "Real shape" (`server/llm/real.ts`): the model only describes pieces in fractions of the part's box;
  `server/plan/real.ts` clamps them and builds fixed primitives. Keep it that way.
- Transform math must stay identical between server/Blender and browser (`shared/transform.ts`; Blender Euler
  "XYZ" == three.js order "ZYX"; plan frame X right, Y up, Z toward viewer; Blender point = (x, -z, y)).
- Commit/push only when the user asks.

## Commands
- `npm run dev` (web :5173 + API :8787; the dev API uses `API_PORT`, not `PORT`)
- `npm test`, `npm run typecheck`, `npm run build`, `npm run eval -- deepseek-v4-1-flash off`
- Blender path defaults to `~/Applications/Blender.app/Contents/MacOS/Blender` (4.5.15 LTS on this Mac).
