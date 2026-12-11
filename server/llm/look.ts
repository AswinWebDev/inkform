/**
 * Make it real: a text model looks at the object's parts and picks, for each,
 * how it should look and move in real life, from fixed menus (shared/look.ts).
 * One small call per object; the answer is cached on the object.
 */
import { MOTIONS, OBJECT_MOTIONS, REAL_MATERIALS, sanitizeLook, SURFACES, type ObjectLook, type PartLook } from "../../shared/look.ts";
import { env } from "../env.ts";
import type { StoredObject } from "../store.ts";
import { extractJson } from "./json.ts";
import { chat } from "./venice.ts";

const LOOK_SYSTEM = `You art-direct the "make it real" version of a 3D model that a person built from a quick drawing.
For every part, choose how it would look and move if it were a real, beautifully made object.

surface (geometry treatment): ${SURFACES.join(", ")}
- foliage: tree crowns, leaves, bushes, hedges, hair, fur tufts, clouds (becomes a lush cluster)
- organic: bark, trunks, branches, rocks, roots, bread, creature skin with bumps (uneven surface)
- bevel: anything manufactured with edges: furniture, buildings, machines, plane wings, screens, boxes
- smooth: rounded manufactured or soft things: fuselages, bottles, cups, bodies of animals, balls
- as_drawn: tiny details, eyes, decals, text
material: ${REAL_MATERIALS.join(", ")}
color: a realistic #rrggbb for that material (real bark is dark brown, real leaves are deep green, a jet is white or grey)
motion.kind: ${MOTIONS.join(", ")}
- spin: wheels, propellers, rotors, fans, windmills (axis = the axle in the drawing frame: x right, y up,
  z toward the viewer; wheels drawn as circles on a side view spin about z; a propeller seen from the
  side spins about x)
- sway: tree crowns, leaves, grass, flowers, antennae, flags, lamp shades (axis z)
- flap: bird or insect wings (axis x for wings folding out of the page), fins
- wag: tails, ears (axis y or z)
- bob: floating details; pulse: lights, hearts, glowing things
- none: anything rigid
motion.speed and motion.amount: 0.2..2, 1 is natural.
Object motion (whole object): ${OBJECT_MOTIONS.join(", ")} (fly for planes, birds and rockets; float for boats and
balloons; swim for fish; hop for small animals; drive for cars; breathe for creatures; none for furniture and plants).

Reply with JSON only:
{"motion":"none","parts":{"<part id>":{"surface":"bevel","material":"painted_metal","color":"#e8e8ea","motion":{"kind":"none","axis":"z","speed":1,"amount":1}}}}`;

function partsText(obj: StoredObject): string {
  return obj.plan.parts
    .map((p) => {
      const r = obj.recipes.find((x) => x.id === p.id);
      return `- ${p.id}: "${p.name}"${p.role ? ` (${p.role})` : ""}, built as ${r?.make ?? "custom"}${p.mirror ? ", mirrored pair" : ""}${p.on ? `, attached to ${p.on}` : ""}, colour ${p.color}`;
    })
    .join("\n");
}

const has = (name: string, re: RegExp) => re.test(name.toLowerCase());

/** Used when the model is unavailable: reasonable choices from part names. */
export function heuristicLook(obj: StoredObject): ObjectLook {
  const subject = `${obj.plan.subject} ${obj.plan.title}`.toLowerCase();
  const parts: Record<string, PartLook> = {};
  for (const p of obj.plan.parts) {
    const n = `${p.name} ${p.role ?? ""}`;
    const r = obj.recipes.find((x) => x.id === p.id);
    let look: PartLook = { surface: r?.make === "box" || r?.make === "flat" || r?.make === "fold" ? "bevel" : "smooth", material: "plastic", color: p.color, motion: { kind: "none", axis: "z", speed: 1, amount: 1 } };
    if (has(n, /leaf|leaves|crown|canopy|foliage|bush|hedge|tuft/)) look = { ...look, surface: "foliage", material: "leaves", color: "#3d7a2e", motion: { kind: "sway", axis: "z", speed: 0.8, amount: 1 } };
    else if (has(n, /trunk|branch|bark|root|log|stump/)) look = { ...look, surface: "organic", material: "bark", color: "#5a3f2b" };
    else if (has(n, /rock|stone|boulder/)) look = { ...look, surface: "organic", material: "stone", color: "#8a8580" };
    else if (has(n, /wheel|tyre|tire/)) look = { ...look, surface: "smooth", material: "rubber", color: "#222222", motion: { kind: "spin", axis: "z", speed: 1, amount: 1 } };
    else if (has(n, /propel|rotor|fan|blade/)) look = { ...look, surface: "bevel", material: "painted_metal", motion: { kind: "spin", axis: "x", speed: 2, amount: 1 } };
    else if (has(n, /window|canopy|glass|screen|lens/)) look = { ...look, material: "glass", color: "#9fc4dc" };
    else if (has(n, /tail/) && !has(subject, /plane|jet|rocket|aircraft/)) look = { ...look, motion: { kind: "wag", axis: "y", speed: 1, amount: 1 } };
    else if (has(n, /wing/) && has(subject, /bird|bat|butterfly|bee|dragon|insect/)) look = { ...look, motion: { kind: "flap", axis: "x", speed: 1, amount: 1 } };
    else if (has(n, /leg|table|chair|shelf|desk|frame|handle/)) look = { ...look, material: "wood", color: "#8a5a35" };
    else if (has(subject, /plane|jet|rocket|aircraft|car|truck|robot/)) look = { ...look, material: "painted_metal" };
    else if (has(n, /lamp|bulb|light/)) look = { ...look, material: "emissive", motion: { kind: "pulse", axis: "y", speed: 0.6, amount: 0.6 } };
    parts[p.id] = look;
  }
  const motion = has(subject, /plane|jet|bird|rocket|aircraft|dragon/)
    ? "fly"
    : has(subject, /boat|ship|balloon/)
      ? "float"
      : has(subject, /fish|whale|shark/)
        ? "swim"
        : has(subject, /bunny|rabbit|frog|kangaroo/)
          ? "hop"
          : has(subject, /car|truck|bus|tractor/)
            ? "drive"
            : "none";
  return { motion, parts };
}

export async function chooseLook(obj: StoredObject): Promise<ObjectLook> {
  const fallback = heuristicLook(obj);
  const user = `Object: "${obj.plan.title}" (${obj.plan.subject}), drawn in ${obj.plan.view} view.\nParts:\n${partsText(obj)}`;
  const call = (model: string) =>
    chat({
      model,
      max_tokens: 3000,
      temperature: 0.3,
      venice_parameters: { disable_thinking: true },
      messages: [
        { role: "system", content: LOOK_SYSTEM },
        { role: "user", content: user },
      ],
    });
  try {
    let res;
    try {
      res = await call(env.modelUi);
    } catch (err) {
      console.warn(`[look] ${env.modelUi} failed (${(err as Error).message}); trying ${env.modelFallback}`);
      res = await call(env.modelFallback);
    }
    const raw = extractJson(res.choices[0]?.message?.content ?? "") as { parts?: Record<string, unknown> };
    // parts the model skipped keep the name-based choice
    const merged = { ...raw, parts: { ...Object.fromEntries(Object.entries(fallback.parts)), ...(raw.parts ?? {}) } };
    return sanitizeLook(merged, obj.plan.parts.map((p) => ({ id: p.id, color: p.color })));
  } catch (err) {
    console.warn(`[look ${obj.id}] ${(err as Error).message}; using name-based look`);
    return fallback;
  }
}
