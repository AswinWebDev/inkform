# Inkform — draw it, Blender builds it, tap to tweak

Draw anything with a mouse, finger or pen. Inkform reads the drawing, Blender builds it in 3D from
**your own lines**, and when you tap any part you get controls composed for that exact part with
[OpenUI](https://www.openui.com). Widen a plane's wings, thicken a teapot's handle, repaint a lamp shade,
or tap an idea like "Add a wingtip tank" and watch new geometry appear. No typing, no Blender install.

Built by **Aswin Vinod** for the [Burn The Chat — OpenUI Buildathon](https://www.burnthechat.com/), Application track.

## What happens when you press "Make it 3D"

1. **Read.** DeepSeek V4.1 Flash (via Venice) sees the drawing, a copy with a coordinate grid and coloured
   stroke ids, and the simplified stroke data. It answers with a *recipe* per part: which strokes the part
   is made of and how to build it (`body`, `round`, `flat`, `puff`, `fold`, `tube`, `disc`, `ball`, `box`,
   or `custom` for parts that weren't drawn). It also names the distinctive things you drew
   ("Two tail fins", "Loop handle").
2. **Build from your lines, cleaned up.** First the hand wobble goes (`shared/cleanup.ts`): nearly straight
   strokes become straight (and level when they are within a few degrees), near-closed loops close,
   near-circles and boxes snap to perfect ones, curves are smoothed and nearly symmetric outlines become
   symmetric, while deliberate shapes (a raked windscreen, a rounded cushion) stay as drawn. Then the
   server turns recipes into exact geometry from those strokes: a fuselage is lofted along the drawn
   silhouette, a teapot body is the drawn outline revolved, a canopy is the outline *inflated* like a
   balloon, two parallel lines become one tapered spout, a wing drawn on a side view folds out of the page
   and is mirrored. Details drawn on a body (windows, eyes, doors) are placed on that body's surface.
   Repeated parts are laid out together (`server/plan/layout.ts`): four legs drawn in a row become four
   equal, straight legs at the corners of the table top (the outer pair in front, the inner pair behind),
   two drawn legs or wheels are mirrored to the far side, legs meet the underside of what they hold up,
   and a car body is as wide as a car. Headless Blender workers build each part **while the model is still
   writing**, so parts pop in one by one, right on top of your floating ink lines.
3. **Double-check.** A second model (MiniMax M4) reviews the reading in the background. If it disagrees
   ("Is the shape under the body a wing or a pod?") you get a one-tap choice that rebuilds with that reading.
4. **Edit through OpenUI.** Tap a part and the model composes an OpenUI Lang panel from Inkform's
   component library (`Slider`, `Angle`, `Stepper`, `Toggle`, `Paint`, `Finish`, `Chips`, `Drawn`, …),
   bound to that part's real parameters, with paint names and presets that suit the part and custom actions
   `@SetParams` (presets), `@Remix` (new geometry, including an "Add to it" row of ideas) and `@Select`
   (jump to a related part). The official OpenUI `Renderer` streams it in.

Every control is real: parameters are wired by the compiler, not by the model, and each generated program
is validated with OpenUI's parser **and** against the selection's actual capabilities. A control bound to
a parameter that doesn't exist renders nothing; an unusable program is replaced by a deterministic panel.

## Edits that feel instant

- **Transform parameters** (length, span, sweep, tilt, size) preview immediately in three.js using the
  same transform math Blender uses (`shared/transform.ts`). Attached parts follow their parent: make a
  teapot taller and its lid, spout and handle ride along.
- **Geometry parameters** (thickness, puffiness) rebuild the part in Blender. A part rebuild takes
  3–11 ms in Blender; the browser keeps the old mesh until the new GLB arrives, so nothing flickers.
  Requests are strictly sequential, so a slow response can never overwrite a newer edit.
- Part GLBs are content-hashed, so **undo** of a geometry edit is a cache hit.
- Everything is undoable (`⌘Z` / `⇧⌘Z`): parameters, paint, finish, placement, add/delete/duplicate.

## Make it real

Every object has a **Look**: Sketch (as built from the lines), **Real**, Clay, Toon or Low-poly.
"Make it real" asks a text model to art-direct each part from fixed menus (`shared/look.ts`): a surface
treatment, a realistic material and colour, and a motion. Blender applies the treatment with fixed
operations: a tree crown becomes a lush cluster of leaf puffs, a trunk gets uneven bark, furniture and
wings get bevels, Low-poly decimates. The browser adds physically based materials with procedural bark,
stone, wood, leaf and fabric textures (no image files) and soft ambient occlusion; Toon adds ink outlines
and cel shading. **Animate** plays the chosen motions: wheels and propellers spin, leaves sway, wings flap,
tails wag, and the whole object can fly, float, swim or hop.

## Draw with shapes, or start from a photo

- **Paint-style tools.** The pad's tool rail has Pen, Eraser, Move and shape tools: Line, Rectangle, Rounded
  rectangle, Ellipse, Triangle, Polygon (click the corners), Diamond, Star and Heart. Shift draws squares,
  circles and 45° lines; Alt draws from the centre. Shapes are exact point lists (`src/draw/shapes.ts`,
  outlines from `shared/outlines.ts`), so the server reads them as ordinary, perfectly clean strokes.
- **Photo to 3D.** Load a photo, drag a box around one thing in it, and Inkform outlines it
  (`src/draw/photo/segment.ts`: colour models of the box's surroundings vs its middle, cleaned mask,
  traced outline). It splits the silhouette into its body and thin attachments (a mug's handle) and keeps
  see-through holes, so each becomes its own part. The outlines become editable strokes, and a crop of the
  photo goes to the vision model as a third image for what it is, its colours and depth
  (`server/photo.ts` checks it: JPEG/PNG only, size and pixel limits). The photo is never kept in
  localStorage.
- **People and characters from a photo.** Colour patches don't line up with body parts (a hat, a face and
  a shirt merge into one outline), so when you pick a person, toy or character, a pose detector runs in the
  browser (MediaPipe Pose Landmarker, loaded only on the first pick, served by the app itself:
  `src/draw/photo/pose.ts`). Its 33 joints become one named stroke per body part (`src/draw/photo/figure.ts`):
  head, torso, neck, arms and legs along their bones with thicknesses measured across the silhouette (from
  the free side, since neighbouring limbs merge), hands, feet reaching up to the ankles, tall boots where
  the shin changes colour, and a brimmed hat as a flat brim and a head-wide crown. "Build as a figure" in
  the pick card turns it off. The names and thicknesses travel with the strokes (`strokeLabel` keeps only
  plain words), the planner builds one part per named stroke and dresses the figure from the photo (vest,
  belt, face, badge), and the compiler fits clothes on the torso to its real depth
  (`server/plan/figure.ts`). Every body part keeps its own controls in the OpenUI panel.

## Add to it

- **Decorations sit on the surface.** Confetti, spots, eyes, buttons, highlights and logos are moved onto
  the part they decorate by a fixed Blender op (`stick_to_parent`): each piece is ray-cast onto the parent's
  real mesh in world space and turned to lie along it. They follow when the parent changes
  (`server/plan/stick.ts`).
- **Add-ons don't float.** Pieces the model invents (a balloon's neck, knot and string, a brace between
  table legs) that hang in the air next to the part they belong to are moved, as one group, until they
  meet it: a straight move when they are apart along one axis, else toward the nearest point. Only the
  pieces' own numbers shift; drawn parts, decorations and things that float on purpose (sparks, steam,
  a shadow) stay put, and so do pieces attached to nothing (`server/plan/touch.ts`, run after every
  full compile, "Add to it" and Real shape).
- **Fills stay inside.** "Fill it with hot coffee", "add soil": whatever the model writes for a liquid or a
  filling, the compiler replaces with the solid inside the container's real inner wall (the cup's own lathe
  profile, a wall's thickness plus a hair in), from its floor up to a surface below the rim
  (`server/plan/fill.ts`). Its one control is **Fill level** (5–100%), which raises or lowers the surface and
  never makes it wider; the fill moves, turns and sizes with its container. A solid cup, box or invented glass
  is made hollow first so the fill shows.
- **Soft things are puffy.** Balloons, hearts, pillows and clouds that a model writes are inflated outlines,
  never deep slabs; models can ask for exact named outlines (heart, star, cloud, teardrop…).
- **Draw on it.** Your original drawing appears faintly under the pad; draw wheels under a plane or apples
  on a tree and only the new lines are read and built, attached to the parts they touch.
- **Type it.** "Add a propeller", "add a hat": the remix model adds or reshapes parts.
- **Say what it is.** "It's a fan", "this is a ceiling fan", "not a propeller, a fan" reads the drawing
  again as that thing (undoable); with one part selected it rebuilds that part as the real thing
  (`src/state/identity.ts`).
- **Paint works in every look.** With "Real" on, a new colour (or finish) repaints the look too.
- **Add to it ideas.** Each generated panel offers 3–4 one-tap add-ons that suit the object.
- **Repeated parts move together.** Four legs drawn separately share their controls, so one leg's length
  slider lengthens every leg (`shared/links.ts`).

## Clean or hand-drawn

Every object remembers whether it is built **Clean** (the default: cleaned-up strokes, equal legs on one
floor line) or **Hand-drawn** (your exact lines, wobble and all; depth layout still applies). The flag is
`plan.clean`, exposed as `clean` in the object manifest; `setClean` in `server/edit.ts` recompiles an
object either way as one undoable step. Your original strokes are always kept, so "Compare with drawing"
shows exactly what you drew.

## Part tools and undo

Tap a part and its toolbar acts on that part: hide, duplicate, mirror to the other side, **Match** (copy the
shape of another part, e.g. straighten a wobbly leg by copying a straight one) and delete. `⌫` deletes the
selected part.

**Real shape** is for a part that came out wrong (a keyboard built as a standing wall with keys stuck on its
face). The model first recalls a reference for the real thing (its real size, whether it lies flat or stands,
where it sits, what it is made of: "a keyboard is about 44 × 3 × 14 cm and lies flat on the desk in front of the
monitor, with five or six rows of keys"), then describes it as a few pieces (box, cylinder, ball, cone, ring,
with grids for keys and buttons) in fractions of the part's own box. The server places that box where you drew
the part (your width, real proportions, on the same ground, in front of the monitor) and builds it from fixed
primitives (`server/llm/real.ts`, `server/plan/real.ts`); pieces drawn on it (the keys) are folded in and keep
their colours. You can say what it really is ("It's a… mechanical keyboard"). One undoable step. Every structural edit (part edits, remix, Draw on it, looks) is undoable: the server keeps
snapshots per object (`server/edit.ts`) and `⌘Z` restores them. A failed Redraw brings the previous version
back. Generated panels are repaired before use (`server/llm/panel-repair.ts`): unbalanced brackets are closed,
buttons without an action are dropped and jump-to-part buttons are always labelled "Edit <part>".

## Move, turn, size and animate

Drag an object to slide it across the floor: the point you grabbed stays under the pointer. Select a part
and press **Move / Turn / Size** (or `G` / `R` / `S`) for a handle on the part. With Move on, drag the part
itself and it follows the pointer (in the plane facing you; drag either wing of a mirrored pair); drag one of
the arrows, which sit in the middle of the part, to move it one way only; or nudge it with the arrow keys
(Shift for bigger steps, Alt+↑/↓ toward or away from you). Move stays on as you pick other parts. Drags
preview instantly, attached parts follow, the object settles on the floor once you let go, and each drag or
nudge is one undo step. The drag math lives in `src/viewport/drag.ts` and is tested with a real camera
(`tests/move.test.ts`, `tests/move-store.test.ts`). The object
view lists every part (select, hide, delete). **Motion** lets you choose how things move instead of the AI:
the whole object (Turntable, Fly, Float, Hop, Swim, Drive, Breathe) with a speed, and each part (Spin, Sway,
Flap, Wag, Bob, Pulse) around X, Y or Z. Exported GLB files carry the animation, sampled from the same
motion functions the viewer plays. Spinning parts that touch or hang together (a fan's hub and its
blades) turn as one rotor about the hub, about the rotor's thinnest side unless you picked an axis
(`shared/rotor.ts`, used by the viewer and the export alike). Rows that don't fit (motion chips, look
tabs, the phone top bar and tool rail) get arrow buttons at the side with more to see
(`src/ui/ScrollRow.tsx`).

## Export and clean view

**Export** downloads the selected object or the whole scene as GLB, USDZ (iPhone AR), OBJ or STL, written
in the browser from exactly what is on screen, or a `.blend` from Blender. **Hide menus** (or `H`) clears
the screen for screenshots and demos; the object list folds into thumbnails. The zoom buttons in the top bar
(or `+` / `−`) move the camera in and out, alongside the mouse wheel, trackpad pinch and **Show everything**
(`F`).

## Use hands (optional)

**Use hands** in the top bar turns on the webcam and lets your hands do what the mouse does; the mouse, pen
and touch keep working, and hands stay off until you ask. A pinch is the mouse button: pinch to put the pen
down and draw, drag a shape corner to corner, drag a box around something in a photo, slide a slider, move
a part with Move on, or orbit the 3D view; let go to lift it. Hold your index fingertip still on any button
for about a second (a ring fills) to press it, or pinch quickly on it; holding still on a part selects it,
and a quick pinch on empty space in the 3D view lets it go, as a click there does.
A polygon gets a quick pinch per corner and ends with a held pinch or **Done**.

| Hold up (thumb folded in) | On the drawing pad | In the 3D view (a part selected) |
|---|---|---|
| ☝ one finger | Pen | (nothing: pointing chooses parts) |
| ✌ two fingers | Eraser | Move |
| three fingers | Move a line | Turn |
| ✊ a fist | | Handle off |

A chip by your hand fills as you hold a sign (about 0.7 s, longer over the drawing, where pointing is how
you aim), and the tool flashes when it is picked. A sign only counts with the thumb folded in, as when
counting on your fingers: across the curled fingers, against the side of the middle finger or holding the
ring finger down all count; a hand aiming to pinch holds its thumb out beside the index finger and is never
read as a sign. A frame or two misread by the camera does not start the hold over (only a lapse over 0.25 s
does). In the 3D view, a sign held over the selected part is the sign, not a hold-still press on the part.
The pose you pressed a button with is not a sign until you move your hand well away or show another count,
and neither is your hand opening out of a pinch (the same other fingers it pinched with); showing other
fingers straight after a pinch (✌ right after drawing) is. With both hands in view, the hand you are not
drawing with picks tools faster (about 0.45 s).

**Two hands** pinching over the 3D view: spread them apart or together to zoom, turn them like a wheel to
spin the view, move both up or down to tilt it (sideways to orbit). Each starts only once it is clearly
meant, so a zoom does not wobble the view.

Pinches are read in 3D (MediaPipe's world landmarks, in metres), not from the picture: a hand turned to the
camera hides one fingertip behind the other and looks like a pinch in 2D at many angles (a relaxed hand did
at 38 of 285 tried), never in 3D. A fist is never a pinch, however close its thumb is to the index tip. A
pinch must close for 60 ms to count and open for 90 ms to let go, so a glimpse presses nothing and a
flicker never lifts the pen. While pinched, the pen follows the hand (the index knuckle), not the fingers,
so squeezing or letting go does not hook the line, and a pinch lets go where it was while closed (opening
the fingers slides the fingertip away): a quick pinch that barely moved lets go exactly where it pressed, so
the 3D view counts it as a click, and a drag there (an orbit) never does. Open the app with `?handsdebug` to see each hand's
reading beside it (`gap 0.45 3D · open · 2 up`): pinches close below 0.33 and open above 0.5 (`PINCH` in
`src/hands/gestures.ts`), tuned on the author's hands in ECLIPSE. A second line shows the thumb (`thumb 0.55
in`; folded in from -0.10, `SIGN` in `src/hands/signs.ts`) and what the finger sign is doing, or why it is not
read (`thumb out`, `moving`, `on a button`, `spent`, `Eraser 40%`). The sign rules are tested on hands built
from joint angles (`jointedHand` in `src/hands/synthetic.ts`): many ways of folding the fingers and the thumb,
turned and with tracking noise, against hands aiming to pinch.

Your hands are drawn as outlines with a bright fingertip dot on a layer above every menu and control, so
nothing hides them. The camera picture is never shown, uploaded, stored or logged: it stays in a video
element that is never on the page, and only 21 points per hand leave MediaPipe's Hand Landmarker (served
by this app, `npm run hands:model` fetches it). The page's Content-Security-Policy (production and the dev
server) keeps every request on this origin, so the tracking library's usage logger can't reach its endpoint
either. The camera stops when hands are turned off or the tab stays hidden for 30 s.

How it works (`src/hands/`): `camera.ts` runs the tracker on new frames only; `registry.ts` keeps each
hand's identity, confirms new hands over three frames and lets a lost one coast; `tracking.ts` smooths with
a One Euro filter; `gestures.ts` reads pinches and holds; `signs.ts` counts fingers; `router.ts` turns hands
into presses, drags and two-hand view moves; `dom.ts` hands them to the page: the draw pad gets the same
down / move / up calls as the pointer, everything else real pointer events. The tracking approach comes from
the author's own ECLIPSE. Open the app with `?sim` for simulated hands in 3D (`synthetic.ts`: poses such as
`point`, `two`, `fist`, `relaxed`, at any angle), scripted from the console with `window.inkformHands`
(the camera is never opened).

## Measured (Apple M4, Venice API, December 2026)

| What | Result |
|---|---|
| Sketch → ready 3D object (16 varied test drawings) | 16/16 built, median **3.8 s** (2.6–5.3 s) |
| First part on screen | ~3.3–3.7 s |
| Blender part rebuild / full object build + export | 5–16 ms / ~80 ms (after warm-up) |
| Parameter edit round trip (local) | ~30 ms |
| Planner tokens per object | ~2.8k in / ~0.5k out |

Cost per object is a few cents at Venice list prices (planner ≈ $0.002, reviewer ≈ $0.007, panels ≈ $0.007,
estimated from measured planner tokens and typical panel/review sizes). Generation is rate-limited per IP
(`GENERATIONS_PER_HOUR`).

## Run it

Requirements: Node 22+, Blender 4.5 LTS, a [Venice](https://venice.ai) API key.

```bash
cp .env.example .env   # add VENICE_API_KEY
npm install
npm run dev            # web on http://localhost:5173, API on :8787
```

`BLENDER_PATH` defaults to `~/Applications/Blender.app/Contents/MacOS/Blender` on macOS and `blender`
elsewhere. Models are configurable in `.env` (`VENICE_MODEL_PLANNER`, `VENICE_MODEL_UI`,
`VENICE_MODEL_REVIEWER`, `VENICE_MODEL_FALLBACK`); MiniMax M4 is the automatic fallback if DeepSeek fails.

Production (one process serves the app, the API and the assets):

```bash
npm run build && npm start      # PORT / API_PORT, DATA_DIR, BLENDER_WORKERS
```

Docker (bundles Linux Blender; no GPU needed):

```bash
docker build -t inkform .
docker run -p 8080:8080 -e VENICE_API_KEY=... -v inkform-data:/data inkform
```

## Tests and evaluation

```bash
npm test                                         # core logic: expressions, compiler, transforms, panel validation, photo figures, moving and zoom, hands
npm run typecheck
npx tsx scripts/blender-smoke.ts                 # Blender builds two hand-written models and renders previews
npm run eval -- deepseek-v4-1-flash off          # all fixture sketches → plans → Blender renders → contact sheet
npx tsx scripts/rebuild-eval.ts deepseek-v4-1-flash-off rebuilt [--hand]   # same readings, current compiler + Blender (no model calls)
```

The evaluation writes `data/eval/<model>-<thinking>/index.html`: each fixture sketch beside its front and
three-quarter Blender renders, with timings and the parts the model chose. `rebuild-eval.ts` re-renders a
finished evaluation with the current compiler and Blender build, which makes clean-up and layout changes
cheap to compare (`--hand` builds the hand-drawn version).

## Layout

```
src/            React app: drawing pad, three.js viewport, OpenUI renderers, store (undo, persistence)
shared/         Plan types, safe expression evaluator, transforms, stroke geometry, OpenUI library
server/         Express API, Venice client, planner / reviewer / panels / remix, recipe compiler, Blender pool
blender/        worker.py: headless Blender geometry (loft, lathe, inflate, extrude, tube, …) + GLB export
fixtures/       Test sketches (stroke data + rendered PNGs)
scripts/        Smoke tests, evaluation, fixture generator
```

## Design notes

- **Why recipes instead of model-written coordinates?** When the model wrote full 3D coordinates, a plan
  took 48–95 s and only roughly matched the drawing. Classifying strokes and building geometry from them
  is ~10× faster and keeps the person's silhouettes, counts and proportions by construction.
- **Why a dedicated Blender worker instead of a general MCP-for-Blender bridge?** The worker only runs a
  fixed set of geometry operations on numbers the server has evaluated and clamped; it never executes
  model-written code, which matters for a public demo. Each command is stateless, so workers can be pooled,
  restarted on timeout and scaled.
- The model never decides what a control does: the compiler wires every parameter into transforms or
  geometry, so generated panels can only bind to capabilities that exist.

## Known limitations

- One drawing is one view; depth is inferred. Front views of things that point at you (a snowman's nose)
  are sometimes built sideways.
- Remix ("Add a wingtip tank") writes new geometry from coordinates, so placement can be approximate
  (decorations are snapped onto the surface; structural add-ons are moved until they touch their parent,
  which joins them but may not be where a person would put them).
- Photo picking is colour-based: an item whose colour matches its background, or a busy background, may
  need a tighter box or a touch-up with the eraser; lighting can give a round body a slight waist.
- Figures from photos are toy-like: simple parts in the photo's colours, standing as in the photo. The pose
  detector expects a person-like figure standing or walking; it misses some statues and stylised characters,
  and then the pick falls back to colour outlines. Faces are painted dots, not likenesses.
- Animations are exported in GLB only (USDZ, OBJ and STL are static).

## Credits

Made by Aswin Vinod. Built with OpenUI (`@openuidev/react-lang`), Blender 4.5, three.js / React Three
Fiber, perfect-freehand, Venice (DeepSeek V4.1 Flash, MiniMax M4), and Google's MediaPipe Tasks Vision
(`@mediapipe/tasks-vision`, Apache-2.0) with its Pose Landmarker model (`public/models/pose_landmarker_full.task`,
from Google's MediaPipe model storage; see its model card for terms) and Hand Landmarker model (fetched into
`public/models/hand_landmarker.task` by `scripts/fetch-hand-model.mjs`, not committed).
