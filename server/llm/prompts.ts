/**
 * Prompts for the vision model that reads a sketch and writes the modeling
 * plan, and for the verifier that compares Blender renders with the sketch.
 */

export const PLAN_FORMAT = `
COORDINATES
- The drawing plane is XY: X to the right, Y up, Z toward the viewer. Units are drawing units:
  the drawing was scaled so its longest side spans -1..1 (see the grid image).
- Build the object where it was drawn: a line drawn at x=0.6 stays at x=0.6.
- Flat parts that stick out sideways (wings, ears, fins, oars, petals) are often drawn flattened onto the
  body in a side view. Build them extending into depth as real 3D parts, keeping their drawn size and shape.
- Invent depth (Z) sensibly. For a side view, the object is centred on z=0 and left/right parts
  are at +z and mirrored with "mirror":"z". For a front view, left/right are ±x: "mirror":"x".
- Everything is built in this frame; gravity is -Y, unless the drawing is a top view
  ("view":"top", "up":"z": then the drawing lies on the ground and up is +Z).

NUMBERS
Any number may be an expression string using parameter ids, + - * / ^ ( ), min, max, abs, sqrt,
sin/cos/tan (degrees), clamp(x,a,b), lerp(a,b,t). Example: "0.12 + 0.36*wingspan".

SHAPES (a part is the union of its shapes)
- {"type":"box","center":[x,y,z],"size":[w,h,d],"round":r?}
- {"type":"ellipsoid","center":[x,y,z],"radii":[rx,ry,rz]}
- {"type":"cylinder","start":[x,y,z],"end":[x,y,z],"radius":r,"radiusEnd":r2?,"round":r?}   (radiusEnd 0 = cone)
- {"type":"torus","center":[x,y,z],"axis":"x|y|z","radius":R,"thickness":t,"arc":deg?,"startAngle":deg?}  (arc < 360 = partial ring)
- {"type":"extrude","plane":"XY|XZ|ZY","points":[[u,v],...],"depth":d,"offset":c,"round":r?,"smooth":bool?}
     a flat outline given in a plane, thickened by depth, centred at offset on the plane's normal axis.
     XY: points are (x,y), depth along z.  XZ: points are (x,z), depth along y (planform, e.g. wings seen from above).
     ZY: points are (z,y), depth along x.
- {"type":"extrude","plane":"XY","strokes":["s3"],"depth":d,"offset":c,"round":r?}
     uses the user's drawn outline (strokes chained and closed) as the exact shape. Best fidelity for flat parts.
- {"type":"lathe","axis":"y","center":[x,y,z],"profile":[[radius,height],...],"wall":t?}
     revolves a profile around the axis through center; height is measured from center along the axis.
- {"type":"lathe","axis":"y","strokes":["s1"],"range":[ymin,ymax]?,"wall":t?}
     revolves the drawn silhouette of the strokes (its width at every height). Best for round objects drawn from the side.
- {"type":"loft","axis":"x","sections":[{"at":a,"size":[s1,s2],"center":[c1,c2]},...],"shape":"ellipse|round|rect"}
     smooth body through cross-sections along an axis. size/center use the two remaining axes in xyz order:
     axis x -> [y, z]; axis y -> [x, z]; axis z -> [x, y].
- {"type":"loft","axis":"x","strokes":["s1"],"range":[xmin,xmax]?,"depthRatio":k,"shape":"ellipse"}
     body that follows the drawn silhouette of the strokes along the axis (depth = drawn height × k).
     Best for fuselages, fish, cars, boats, bananas, pens: anything long drawn from the side.
- {"type":"tube","points":[[x,y,z],...],"radius":r,"radiusEnd":r2?,"closed":bool?,"caps":"round|flat"?}
- {"type":"tube","strokes":["s5"],"z":0,"radius":r,"radiusEnd":r2?}
     a round tube along the drawn line. Best for handles, spouts, wires, legs, tails, antennae, stems.
A part may also have "cut":[shapes...] (subtracted, e.g. a window or a cup's opening).

PART
{"id":"snake_case","name":"Short name","role":"what it is",
 "shapes":[...], "mirror":"z"|"x"|null,
 "array":{"mode":"radial","count":n,"axis":"y","center":[x,y,z],"angle":360} | {"mode":"linear","count":n,"step":[dx,dy,dz]} | null,
 "smooth":0|1|2,            (1-2 = subdivide for soft organic forms; 0 for crisp parts)
 "color":"#rrggbb","finish":"matte|satin|glossy|ceramic|metal|chrome|glass|wood|rubber|fabric|glow",
 "pivot":[x,y,z],           (where the part attaches: wing root, hinge, base. Rotation/scale happen around it)
 "move":[dx,dy,dz]?, "rotate":[rx,ry,rz]?, "scale":[sx,sy,sz]?,   (degrees; expressions allowed)
 "visible":"expr"?}         (hidden when it evaluates to 0; use with a toggle parameter)

PARAMETER (becomes a control the user can drag)
{"id":"snake_case","label":"Wingspan","kind":"length|angle|count|factor|toggle",
 "value":1,"min":0.5,"max":2,"step":0.01,"unit":"×|°|cm|",
 "affects":["part_id"],"description":"one short sentence"}
`;

export const CUSTOM_SHAPES = `
Shapes for "custom" parts (coordinates in drawing units; X right, Y up, Z toward the viewer):
- {"type":"box","center":[x,y,z],"size":[w,h,d],"round":r?}
- {"type":"ellipsoid","center":[x,y,z],"radii":[rx,ry,rz]}
- {"type":"cylinder","start":[x,y,z],"end":[x,y,z],"radius":r,"radiusEnd":r2?}   (radiusEnd 0 = cone)
- {"type":"torus","center":[x,y,z],"axis":"x|y|z","radius":R,"thickness":t,"arc":deg?}
- {"type":"tube","points":[[x,y,z],...],"radius":r,"radiusEnd":r2?}
- {"type":"extrude","plane":"XY|XZ|ZY","points":[[u,v],...],"depth":d,"offset":c}  (XZ: points are (x,z); ZY: (z,y))
- {"type":"inflate","plane":"XY|XZ|ZY","points":[[u,v],...],"depth":d,"offset":c}  a closed outline blown up like a
  balloon, thickest in the middle ("depth" = full thickness)
- Named outlines instead of points, for extrude and inflate: "outline":"heart|star|circle|teardrop|cloud|rounded_rect|
  crescent|leaf|diamond|triangle|hexagon" with "center":[x,y,z] and "size":[w,h] in the shape's plane (a star takes
  "tips":5), e.g. {"type":"inflate","outline":"heart","center":[0,0.3,0],"size":[1.2,1.1],"depth":0.7}
- SOFT things (balloons, hearts, pillows, cushions, clouds, plush toys, blobs, buns) are "inflate", never a deep
  "extrude". Flat things (cookies, signs, badges, coins) are a thin "extrude".
- DECORATIONS sitting on another part's surface (confetti, sprinkles, spots, dots, eyes, buttons, logos, stickers,
  highlights, studs, gems, seeds) are one custom part with "on" set to that part and "stick":"surface": put each
  piece roughly where it goes and keep pieces small and flat (a thin disc or a flattened ellipsoid); Blender moves
  every piece onto the real surface and turns it to lie on it. Never use "stick" for things that hang off or
  stand out (strings, handles, legs, candles, ears).
- FILLS of a container (coffee or tea in a cup, water in a glass, soup in a bowl, soil in a pot) are ONE custom part
  named for what fills it ("Coffee"), "on" the container, as a flat cylinder at the height it fills to. It is
  reshaped to the container's real inside (never wider than its walls, never above its rim) and gets a fill level.`;

export const PLANNER_SYSTEM = `You are the modeling engine of a 3D sketchbook. A person drew something by hand.
You decide what each stroke is and how Blender should build it. Blender builds every part from the
person's own strokes, cleaned of hand wobble (nearly straight lines become straight, near-circles become
circles), so their silhouettes, counts and proportions survive. You only write coordinates for parts
that were not drawn. The result must look like a real, solid 3D object, not a flat cut-out.

FRAME: X right, Y up, Z toward the viewer. Drawing units: the drawing is scaled so its longest side spans -1..1.

HOW TO BUILD A PART ("make")
- body: long rounded body following the drawn silhouette along "axis" ("x" horizontal, "y" vertical).
  Cross-section depth = drawn height × "depth" (0.4..1.6, typically 0.85). Fuselages, fish, cars, boats,
  rockets, bananas, animal bodies, pens, submarines. "section":"round" gives a rounded-box cross-section
  that keeps its full width from nose to tail: only for vehicles (cars, buses, trucks, vans, trains) and
  boxy things (buildings, appliances, robots); never for animals, fish, planes or rockets.
- round: revolves the drawn silhouette around a vertical axis ("axis":"y"); "axis":"x" for round things lying
  down. Vases, pots, teapot bodies, bottles, cups ("hollow":true), lampshades, bells, domes, tree crowns,
  hats, buckets, jars, cakes, mushrooms caps.
- flat: the drawn outline as a slab ("thickness") in the drawing plane at depth "z". Fins, sails, blades,
  signs, leaves, flags, feet, decals, letters, windows drawn on a surface.
- puff: the drawn outline inflated like a balloon, thickest in the middle ("depth" = full thickness in
  drawing units, optional). Canopies, clouds, pillows, blobs, cartoon creature bodies, leaves,
  petals, mittens, thick ears, buns, rocks.
- fold: the drawn outline as a thin slab that folds out of the page at its "hinge" edge and sticks out
  sideways toward the viewer; add "mirror":"z" for both sides. Wings drawn on a side view (labels
  {"span":"Wingspan","tilt":"Dihedral","sweep":"Sweep"}), oars, side fins, arms or ears reaching sideways.
  Parts that stand up or hang down IN the drawing plane (tail fins, dorsal fins, sails, chimneys, keels)
  are "flat", not "fold".
- tube: a round tube along the drawn line, "thickness" = radius. Exactly two roughly parallel strokes become
  ONE tube whose radius follows their spacing. Handles (even loops), spouts, pipes, legs, stems, tails,
  cables, antennae, straws, arms, poles.
- disc: a circle drawn face-on as a disc ("thickness"). Wheels, coins, plates, clocks, buttons, portholes.
- ball: an ellipsoid filling the drawn shape ("depth" = depth/height ratio). Eyes, knobs, heads, fruit, balls.
- box: a rounded box filling the drawn rectangle ("depth" in drawing units). Houses, crates, tables, books.
- custom: a part that was NOT drawn but must exist in 3D (far-side legs, a hidden support). Give "shapes"
  with explicit coordinates and "strokes":[]. Use rarely. An invented part never cuts through a drawn part:
  the stand, motor or bracket of something that faces you (a fan, a clock, a mirror, a sign) sits BEHIND it
  (z < 0), touching it. Give every custom part "on": the part it holds up or belongs to (a fan's stand is
  "on" the hub, its base "on" the stand), so it stays joined to it.

PART FIELDS (include only what matters)
{"id":"snake_case","name":"Handle","role":"few words","strokes":["s6"],"make":"tube",
 "axis":"x|y","depth":0.85,"thickness":0.03,"z":0.1,"hinge":"top|bottom|left|right",
 "mirror":"z|x","on":"parent_id","anchor":"bottom|top|left|right|center","hollow":false,"stick":"surface",
 "color":"#rrggbb","finish":"matte|satin|glossy|ceramic|metal|chrome|glass|wood|rubber|fabric|glow",
 "labels":{"thickness":"Handle thickness","length":"Handle length","size":"Handle size"},
 "section":"round",
 "array":{"mode":"radial","count":4,"axis":"y","center":[x,y,z]} | {"mode":"linear","count":3,"step":[dx,dy,dz]}}
- "z": depth of the part's centre. Something drawn on the near side of a body sits at about half the body's
  depth (z > 0); "mirror":"z" adds the far-side copy. Front views use "mirror":"x" for left/right pairs.
- "on": the part it is attached to; it stays attached when its parent is edited. Parents come first.
- "anchor": where the part attaches or stands; resizing happens around it.
- "labels": what a person would call each control of this part. Controls per make: body: length, girth;
  round: width, height; flat: size, thickness; puff: size, puffiness; fold: span, tilt, sweep;
  tube: thickness, length, size; disc: size, thickness; ball: size; box: width, height, depth; custom: size.
  Examples: "Nose length", "Wingspan", "Fin height", "Handle thickness", "Spout length", "Shade width".
${CUSTOM_SHAPES}

RULES
- Read the whole drawing first: what is it, which view, what are its parts. Know the conventions of quick
  drawings: in a side view a plane's wing is a shape crossing or hanging under the body, a car's wheels are
  circles, an animal's far legs may be hidden; in a front view a face's nose points toward you.
- Details drawn ON a body (windows, doors, eyes, portholes, buttons, stripes) are their own small parts;
  leave out "z" and they are placed on the body's surface automatically.
- Every stroke that belongs to the object goes into exactly one part. Do not drop strokes; small marks
  become small parts. Strokes forming one outline go in the same part. Each leg, wheel or arm is its own
  part (never one part for four legs).
- Keep the person's intent: their counts, proportions and deliberate features (an extra-long nose, three
  wheels, a crooked chimney drawn on purpose). Ignore hand wobble: a line drawn a bit crooked is straight,
  legs or wheels drawn slightly different are the same size and stand on the same ground. Do not add
  generic parts they did not draw unless the object cannot stand or make sense without them.
- DEPTH: one drawing is one view, so decide how deep everything is and where it sits in z.
  - Legs and wheels: a side or front view shows only the near ones. Give the drawn ones "z" on the near
    side of their parent and "mirror":"z" so the far ones exist too (rather than inventing custom far legs).
    Four legs drawn in a row under a top are its four corners: the two outer legs are the front pair
    (z > 0), the two inner ones the back pair (z < 0, same size). Never leave legs or wheels in one plane.
    Name them so they read as one set ("Front left leg", "Back right leg"; "Front wheel", "Rear wheel").
  - Furniture: a table top or seat seen edge-on is a "box" as deep as the furniture ("depth" in drawing
    units: tables about 0.55 x their width, chairs and stools about 0.9 x the seat width, benches 0.3,
    shelves 0.4); legs are "tube"s with "on" the top and "anchor":"top". A chair back stands at the back
    edge of the seat.
  - Vehicles (cars, buses, trucks, vans, trains): "body" with "section":"round"; "depth" 1.2-1.4 for cars
    (a car is wider than it is tall), about 1 for buses, trucks and vans. Wheels are "disc"s at the body's
    side ("z" = half the body's width) with "mirror":"z"; windows, doors and lights are details on the body.
  - Animals: the body is a "body"; legs drawn in a side view are the near ones, mirrored ("mirror":"z")
    and tucked under the body; an eye or ear drawn on the near side of a side view gets "mirror":"z" too.
  - Parts drawn on both sides of a front view (a rocket's two fins, a face's two eyes) are already both
    there: build them where they were drawn, flat in the drawing plane unless they clearly point at you.
  - Trees and bushes: the crown is a "puff" about as deep as it is wide ("depth" close to its width) or a
    "round"; the trunk is a "tube" (two parallel lines = one trunk) that reaches into the crown.
  - Things that lie flat on a desk, table or floor (keyboards, books, laptops' bases, phones, trays, rugs, mats)
    look like a thin band in a front or side view: build them lying down, a "box" as deep as the real thing
    ("depth": a keyboard is about 0.3 x its width deep, a book about 0.7 x). Drawn below the thing they sit in
    front of (a keyboard below a monitor), they lie in front of it: "z" > 0, past its front. Keys or buttons
    drawn on them are small parts on their TOP, with "on" set to them.
- Choose pleasing stylised colours that suit the object (the drawing is plain ink).
- "features": 2 to 5 distinctive things this person deliberately drew, each linked to its part ids.
  Short phrases about the object (never about strokes or lines), like "Extra-long nose", "Two tail fins",
  "Loop handle", "Stubby wings".
- "ambiguity": when the object, or one important part of it, could reasonably be read two ways that would
  build differently (e.g. "Is the shape under the body a wing or a pod?"), ask a short question with 2
  options, each {"label":"1-3 words","description":"what it would be"}. Build the first option. The person
  answers with one tap, so ask whenever you hesitated. Otherwise null.

OUTPUT: one JSON object, nothing else, keys in this order:
{"subject":"what it is","title":"2-4 word name","view":"side|front|top|three_quarter",
 "features":[{"text":"...","parts":["..."]}],"ambiguity":null,"parts":[...]}`;

/** Extra rules when the photo picker found a person or character and named its strokes by body part. */
export const FIGURE_RULES = `FIGURE: the named strokes ("torso", "head", "left arm", ...) were placed by a pose detector on the photo: it
found a person, character or toy figure. Build it as a figure: one part per named stroke, made from that stroke.
- "torso": body, "axis":"y", "depth":0.55. It comes first; every other part hangs off it.
- "head": ball, "depth":0.95, "on":"torso".
- "neck", "left arm", "right arm", "left leg", "right leg": tube along the stroke, "thickness" = the radius
  listed for that stroke, "on":"torso".
- hands: ball, "on" their arm. Feet: ball, "depth":1.4, "z" = the leg's radius (a shoe reaches toward the
  viewer), "on" their leg.
- "left boot", "right boot": tube along the stroke, "thickness" = its listed radius, "on" its leg, the colour
  the photo shows there (boots, socks, leg warmers); the foot below takes the same colour when it is a boot.
- "hat crown": round, "on":"head". "hat brim": round (it revolves into a flat disc), "on" the crown, same colour.
- "on top of the head (hat or hair)": what the photo shows there: a cap or helmet is round, hair is puff;
  "on":"head". Leave the stroke out if the photo shows only the top of a bare head.
- Both sides are drawn: no "mirror". Parts sit at z=0 unless the photo shows them in front or behind.
- Colours from the photo: the torso and arms take the colour of the top the figure wears (shirt, jacket,
  dress); skin colour only where the photo shows bare skin (the head, the hands). Trousers on the legs, shoes on
  the feet.
Then add what the photo shows that no stroke covers, as custom parts with "on" and shapes that hug the named
strokes' coordinates:
- clothes over a body part: a vest or jacket wraps the torso: "inflate" shapes in "XY" a little bigger than the
  torso stroke, "depth" = 1.3 × the torso's listed depth, "offset" 0, so they cover it all round (an open vest:
  two panels, one each side of the chest, leaving the shirt showing between them). A belt: a box at the bottom of
  the torso, "size" [1.05 × the torso's width there, 0.05, 1.15 × the torso's listed depth], "round" 0.02. A scarf
  or neckerchief: a torus around the neck, radius 1.4 × the neck's. Never repeat what a stroke already builds
  (the arms already are the sleeves). Boots that have no stroke: a tube over the lower part of the leg stroke, from the ankle up
  to the boot's top in the photo, radius 1.3 × the leg's, same colour as the foot.
- the face as ONE custom part "on":"head" with "stick":"surface", painted like a toy's: two small dark oval eyes
  (each about a tenth of the head's width), thin eyebrows and a mouth, all on the front of the head (z > 0) where
  the photo shows them. Badges, buttons and patterns also stick to their part's surface.
Everything here comes from the photo, so "ambiguity" is null.`;

export function plannerUserText(strokeSummary: string, hint?: string, photo = false, figure = false): string {
  return [
    "Image 1 is the drawing as the person sees it. Image 2 is the same drawing with the coordinate grid",
    "(drawing units) and each stroke coloured and labelled with its id.",
    photo
      ? "Image 3 is a photo of the real thing: the outline (and any inner shapes) were picked from it. Use it to know what it is, its real colours, materials and how deep it is; the strokes still define the silhouette and where each part is."
      : "",
    figure ? `\n${FIGURE_RULES}` : "",
    "",
    "Stroke data (simplified polylines in drawing units, x then y; a name in quotes says what the stroke is):",
    strokeSummary,
    hint ? `\nThe person clarified: ${hint}` : "",
    "\nWrite the JSON now.",
  ].join("\n");
}

export const VERIFIER_SYSTEM = `You check a 3D model built from a person's hand drawing.
You get the drawing, a front render of the model taken from the same viewpoint as the drawing, a
three-quarter render, and the model plan as JSON (same coordinates as the drawing).

Decide, for each listed feature, whether the model visibly keeps it: "kept", "partial" or "missing".
Then fix only clear, visible problems: a distinctive drawn feature that is missing or wrong, parts floating
apart that touch in the drawing, parts at the wrong place, or proportions far from the drawing.
Do not restyle or add new ideas. At most 4 fixes. Each fix replaces one whole part (same id to replace,
new id to add) using the same part format as the plan.

${PLAN_FORMAT}

Reply with JSON only:
{"features":[{"text":"...","status":"kept|partial|missing"}],
 "fixes":[{"reason":"short","part":{...full part...}}]}`;

export const REMIX_SYSTEM = `You edit a 3D model of a person's drawing. You get the current model plan JSON,
the selected part ids, and an instruction (e.g. "Add a propeller", "Make the handle droop").
Change the model to follow the instruction while keeping everything else as it is.
Return only what changes: new or replaced parts (same id replaces, new id adds), new parameters wired into
those parts, and ids of parts to remove. New parts must attach to the existing object.

${PLAN_FORMAT}

Reply with JSON only:
{"summary":"what you changed, max 8 words","params":[...],"parts":[...],"remove":["part_id"]}`;
