/**
 * The OpenUI component library for part controls.
 *
 * Defined once here; the browser passes real React renderers, the server
 * passes null renderers to generate the model's system prompt and to parse /
 * validate generated OpenUI Lang. Component names, prop order and
 * descriptions are therefore identical on both sides.
 */
import { action, createLibrary, defineAction, defineComponent, type ComponentRenderer } from "@openuidev/react-lang";
import { z } from "zod/v4";

export type RendererMap = Record<
  "Panel" | "Section" | "Drawn" | "Slider" | "Angle" | "Stepper" | "Toggle" | "Paint" | "Swatch" | "Finish" | "Chips" | "Chip" | "Note",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ComponentRenderer<any>
>;

export const FINISH_IDS = ["matte", "satin", "glossy", "ceramic", "metal", "chrome", "glass", "wood", "rubber", "fabric", "glow"] as const;

export const remixAction = defineAction({
  name: "Remix",
  description:
    "Asks the 3D modeler to change the object, e.g. add or reshape a part. Use for ideas that need new geometry. instruction: a short imperative sentence.",
  params: z.object({ instruction: z.string() }),
});

export const setParamsAction = defineAction({
  name: "SetParams",
  description: "Sets several of the listed parameters at once (a preset). values: {param_id: number}. Only use listed parameter ids and values inside their ranges.",
  params: z.object({ values: z.record(z.string(), z.number()) }),
});

export const selectAction = defineAction({
  name: "Select",
  description: "Selects another part of the same object so the person can edit it next. part: a listed part id.",
  params: z.object({ part: z.string() }),
});

export function buildLibrary(r: RendererMap) {
  const Drawn = defineComponent({
    name: "Drawn",
    description: "Highlights a distinctive feature the person drew that this part carries. text: the feature, e.g. \"Two tail fins\".",
    props: z.object({ text: z.string() }),
    component: r.Drawn,
  });
  const Slider = defineComponent({
    name: "Slider",
    description:
      "Drag control bound to a listed size/length/factor parameter. param: parameter id. label: what the person is changing. hint: optional few words on what it does.",
    props: z.object({ param: z.string(), label: z.string(), hint: z.string().optional() }),
    component: r.Slider,
  });
  const Angle = defineComponent({
    name: "Angle",
    description: "Dial bound to a listed angle parameter (degrees). param: parameter id. label. hint optional.",
    props: z.object({ param: z.string(), label: z.string(), hint: z.string().optional() }),
    component: r.Angle,
  });
  const Stepper = defineComponent({
    name: "Stepper",
    description: "Plus/minus control bound to a listed count parameter. param: parameter id. label.",
    props: z.object({ param: z.string(), label: z.string() }),
    component: r.Stepper,
  });
  const Toggle = defineComponent({
    name: "Toggle",
    description: "On/off switch bound to a listed toggle parameter. param: parameter id. label.",
    props: z.object({ param: z.string(), label: z.string() }),
    component: r.Toggle,
  });
  const Swatch = defineComponent({
    name: "Swatch",
    description: "One paint colour. color: #rrggbb. name: evocative colour name.",
    props: z.object({ color: z.string(), name: z.string() }),
    component: r.Swatch,
  });
  const Paint = defineComponent({
    name: "Paint",
    description: "Colour picker that repaints the selected part(s). label. swatches: 4 to 6 colours that suit this kind of part.",
    props: z.object({ label: z.string(), swatches: z.array(Swatch.ref) }),
    component: r.Paint,
  });
  const Finish = defineComponent({
    name: "Finish",
    description: `Material chips for the selected part(s). label. options: 2 to 4 of ${FINISH_IDS.join(", ")} that make sense for this part.`,
    props: z.object({ label: z.string(), options: z.array(z.string()) }),
    component: r.Finish,
  });
  const Chip = defineComponent({
    name: "Chip",
    description: "A one-tap button. label: 1-4 words. action: @SetParams(...) for presets, @Remix(...) for new geometry, @Select(...) to jump to a related part.",
    props: z.object({ label: z.string(), action: action() }),
    component: r.Chip,
  });
  const Chips = defineComponent({
    name: "Chips",
    description: "A row of one-tap Chip buttons under a short label.",
    props: z.object({ label: z.string(), chips: z.array(Chip.ref) }),
    component: r.Chips,
  });
  const Note = defineComponent({
    name: "Note",
    description: "One short helpful sentence. Use sparingly.",
    props: z.object({ text: z.string() }),
    component: r.Note,
  });
  const block = z.union([Drawn.ref, Slider.ref, Angle.ref, Stepper.ref, Toggle.ref, Paint.ref, Finish.ref, Chips.ref, Note.ref]);
  const Section = defineComponent({
    name: "Section",
    description: "A titled group of controls, e.g. \"Shape\", \"Look\", \"Try\".",
    props: z.object({ title: z.string(), children: z.array(block) }),
    component: r.Section,
  });
  const Panel = defineComponent({
    name: "Panel",
    description: "The whole control panel for the selection. title: the part's name. subtitle: one short line about it. children: Sections and blocks.",
    props: z.object({ title: z.string(), subtitle: z.string(), children: z.array(z.union([Section.ref, block])) }),
    component: r.Panel,
  });

  return createLibrary({
    root: "Panel",
    components: [Panel, Section, Drawn, Slider, Angle, Stepper, Toggle, Paint, Swatch, Finish, Chips, Chip, Note],
    actions: [remixAction, setParamsAction, selectAction],
    componentGroups: [
      { name: "Layout", components: ["Panel", "Section", "Note"] },
      {
        name: "Shape controls",
        components: ["Slider", "Angle", "Stepper", "Toggle"],
        notes: [
          "- Bind every control to a parameter id from the provided list. Never invent ids.",
          "- Slider for factor/length parameters, Angle for angle parameters, Stepper for counts, Toggle for toggles.",
        ],
      },
      { name: "Look", components: ["Paint", "Swatch", "Finish"] },
      { name: "One-tap", components: ["Chips", "Chip", "Drawn"] },
    ],
  });
}

export type SketchLibrary = ReturnType<typeof buildLibrary>;

export const PANEL_PROMPT_OPTIONS = {
  preamble:
    "You design the control panel that appears when a person taps one part of a 3D model they made from their own drawing. " +
    "Answer with OpenUI Lang only. The panel must feel made for THIS part of THIS object: pick the right control for each parameter, " +
    "name things the way a person would, choose paint colours that suit the part, and offer a few one-tap ideas.",
  additionalRules: [
    "Start with root = Panel(...). Put shape controls first, then look, then one-tap ideas.",
    "Only bind controls to parameter ids from the list you are given. If the list is empty, skip shape controls.",
    "Include a Drawn(...) block when one of the drawn features belongs to this part.",
    "Paint: 4 to 6 swatches suited to the part; include the part's current colour first.",
    "One-tap ideas go in a final Section \"Try\" with two Chips rows. Row \"Presets\": 1 to 3 @SetParams presets using only listed ids within their ranges (and @Select to a closely related part only when useful). Row \"Add to it\": 3 or 4 @Remix ideas that ADD something new that suits THIS object and part, the way its owner would want: a plane gets \"Landing wheels\", \"Propeller\", \"Wingtip lights\"; tree leaves get \"Apples\", \"Bird's nest\", \"Blossoms\"; a table gets \"Drawer\", \"Tablecloth\". Each instruction says what to add and where, e.g. @Remix(\"Add two small landing wheels under the body\").",
    "Labels: 1-3 words, sentence case. Hints: at most 6 words.",
    "Chip takes exactly two arguments: Chip(label, action). A @Select chip only jumps to another part, so label it \"Edit <part>\"; never promise a change it does not make.",
    "Close every bracket: each Chip(...) ends with ) before the list's ].",
    "Keep it compact: at most 4 Sections.",
  ],
  examples: [
    `root = Panel("Lamp shade", "Revolved from your outline", [drawn, shape, look, try])
drawn = Drawn("Wide flared shade")
shape = Section("Shape", [width, height])
width = Slider("shade__width", "Shade width", "Flares the rim")
height = Slider("shade__height", "Shade height")
look = Section("Look", [paint, finish])
paint = Paint("Fabric", [Swatch("#f2e8d5", "Linen"), Swatch("#e9a23b", "Saffron"), Swatch("#3c6e71", "Teal"), Swatch("#d1495b", "Coral")])
finish = Finish("Material", ["fabric", "glass", "matte"])
try = Section("Try", [presets, adds])
presets = Chips("Presets", [Chip("Tall & narrow", @SetParams({shade__width: 0.7, shade__height: 1.5})), Chip("Edit the stem", @Select("stem"))])
adds = Chips("Add to it", [Chip("Tassel fringe", @Remix("Add a short tassel fringe around the shade rim")), Chip("Pull chain", @Remix("Add a thin pull chain hanging from the shade")), Chip("Finial", @Remix("Add a small round finial on top of the shade"))])`,
  ],
};
