// Dev helper: the whole studio with a scripted model and a fake pod, for checking screens.
// Run: pnpm --filter @studio/api exec tsx test/run-demo.ts  (API on 8790)
// DEMO_PANELS=<folder of 1.png, 2.png...> gives the storyboard panels real pictures.
// DEMO_POOL=1 adds two more pods and a dozen shots in flight; pod 3 goes away mid-render.
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { retime } from '../src/blockout/write.js';
import { DRAIN } from './blockout-scene.js';
import { fakeLlm } from './fake-llm.js';
import { SAMPLE_GRAPH, startFakeComfy } from './fake-comfy.js';

/** A small solid PNG whose color comes from the name. */
function png(name: string, w = 64, h = 36) {
  let hsh = 0;
  for (const c of name) hsh = (hsh * 31 + c.charCodeAt(0)) >>> 0;
  const [r, g, b] = [80 + (hsh & 0x7f), 70 + ((hsh >> 8) & 0x7f), 110 + ((hsh >> 16) & 0x7f)];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const SECTIONS = {
  summary:
    '[reference generation] <Subject 1> walks across a wet street grate at night carrying the pharmacy bag <Subject 2>, seen at curb height from the knees down.',
  retention: [
    '<Subject 1> (appears in [Shot 1]): fully_preserved - only the legs, jeans and worn canvas high-top sneakers of Kai Mercer are seen, and they are kept; the pose, framing and background come from this shot, not the reference picture.',
    '<Subject 2> (appears in [Shot 1]): fully_preserved - the brown kraft paper, green cross print and wet dark bottom of Pharmacy Bag are kept; how it is held and framed comes from this shot. The bag <Subject 2> is still in the hand of <Subject 1> and dripping at the end.',
  ].join('\n'),
  description: [
    'The target video is a photoreal live-action film at night, shot like a feature film, with cold wet blue-gray light, heavy rain and a faint amber streetlamp glow on wet iron and asphalt.',
    "[Shot 1] A low-angle close shot sits on the wet street at curb height, a hand's width above the asphalt, looking across a rusted cast-iron street grate set into the road.",
    'Rain bounces off the asphalt and runs between the grate bars, and faint steam rises through the gaps into the amber light.',
    'Only the lower legs of <Subject 1> are in frame, from the knees down.',
    'The dark worn jeans and gray-white canvas high-top sneakers of <Subject 1> are soaked through.',
    '<Subject 1> walks into frame from the left and steps onto the grate.',
    'The bag <Subject 2> hangs low from the right hand of <Subject 1> at the top of the frame, swinging with each step.',
    'The soaked dark bottom of the bag <Subject 2> drips onto the iron.',
    'Each sneaker of <Subject 1> lands flat on the bars one step after another, and water splashes up off the iron with every step.',
    'Halfway across the grate, <Subject 1> slows and stops with one sneaker planted flat on the bars and the other just behind it.',
    'The bag <Subject 2> swings forward once more, settles, and hangs still beside the knee of <Subject 1>, water dripping from its bottom onto the grate.',
    'The camera holds a static shot for the whole take, with focus on the wet grate bars and the sneakers of <Subject 1>, and a faint handheld tremor.',
    'The streetlamp glow slides across the wet iron as the rain keeps falling, and the frame holds on the still legs of <Subject 1> and the dripping bag <Subject 2> at the end.',
    'Rain hisses on the asphalt and rings on the iron bars, and each step of <Subject 1> slaps the wet metal with a heavy, hollow clank.',
    'The paper of the bag <Subject 2> rustles as it swings, and a low drip echoes from the sewer below the grate.',
  ].join(' '),
  soundscape:
    'Steady rain hisses on the asphalt and rings on the iron grate. Wet sneaker steps clank on the bars, the paper bag rustles, and a low drip echoes from the sewer below.',
  music: 'N/A',
};
const tu = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
/** The storyboard's panels; each one's words end in its number, which picks its picture. */
const PANELS = [
  ['0 s', 'Kai comes down the rainy street', 'Wide shot from above the street.'],
  ['2 to 3 s', 'The camera comes down to Kai', 'Medium wide shot at eye level.'],
  ['4 to 6 s', 'Kai slows at the grate', 'Medium shot from the side.'],
  ['8 s', 'Kai looks down between the bars', 'Medium close shot, the grate in front.'],
].map(([moment, caption, view], i) => ({
  ...{ moment, caption },
  view: `${view} <Subject 1> stands on the wet asphalt in cold blue rain light. Frame ${i + 1}.`,
}));
const cards = (codes: string[]) => ({
  scene: {
    turn: 'Kai learns that something under the street wants the medicine.',
    people: 'Kai walks from left to right along the curb. The grate is on the right.',
    camera: 'On the street side of the curb, never behind Kai.',
    light: 'An amber streetlamp above the grate. Cold blue rain light on everything else.',
    sound: 'Rain on iron, a low drip from below.',
    starts: 'Kai is soaked, the pharmacy bag in his right hand.',
    ends: 'The bag is gone. Kai kneels at the open grate.',
  },
  shots: codes.map((shot) => ({
    shot,
    job: 'We see that Kai is being followed, and he does not.',
    framing:
      'Medium shot from the curb. Kai on the left half, facing right. The camera holds still.',
    action: 'Kai walks to the grate. He slows. He looks down between the bars.',
    starts: 'The bag hangs from his right hand.',
    ends: 'He stands at the grate, the bag against his leg.',
    shows: 'A boy in a hurry.',
    hides: 'He heard something under the street.',
    slips: 'His hand closes tighter on the bag.',
    seconds: 5,
  })),
  left_out: ['Kai promises June he will be quick.'],
  clothes: [],
});
let n = 0;
const fake = fakeLlm(async (p) => {
  await new Promise((r) => setTimeout(r, 600));
  const sys = String(p.system);
  const last = JSON.stringify(p.messages.at(-1)!.content);
  if (sys.startsWith('You stage a shot')) {
    const seconds = Number(/: ([\d.]+) seconds/.exec(sys)?.[1] ?? 8);
    return { content: [{ type: 'text', text: JSON.stringify(retime(DRAIN, 8, seconds)) }] };
  }
  if (sys.startsWith('You work out the storyboard')) {
    const say = (text: string) => ({ content: [{ type: 'text', text }] });
    const panel = Number(/Panel (\d) is being drawn/.exec(last)?.[1]);
    if (panel)
      return say(
        panel < 4
          ? `Panel ${panel} is being drawn. Tell me what to change, or say next for panel ${panel + 1}.`
          : 'Panel 4 is being drawn. Once you like all four, press **Merge into one storyboard**.',
      );
    const draw = (panel: number) => tu(`t${++n}`, 'draw_panel', { panel });
    if (last.includes('Plan the storyboard'))
      return { content: [tu(`t${++n}`, 'plan_panels', { panels: PANELS }), draw(1)] };
    const next = PANELS.findIndex((_, i) =>
      new RegExp(`Panel ${i + 1} \\([^)]*\\), not drawn yet`).test(sys),
    );
    return next < 0
      ? say('Every panel is drawn. You can merge them.')
      : { content: [draw(next + 1)] };
  }
  if (sys.startsWith('You check location pictures')) {
    const fits = last.includes('wet street');
    const why = fits ? 'It is the same street.' : 'It does not show that view.';
    const places = [{ number: 1, shows: 'A wet street at night.', fits, why }];
    return { content: [{ type: 'text', text: JSON.stringify({ view: '', places }) }] };
  }
  if (sys.startsWith('You plan how one scene')) {
    const codes = /Write shot cards for: ([^.]*)\./.exec(last)?.[1]?.split(', ') ?? [];
    return { content: [{ type: 'text', text: JSON.stringify(cards(codes)) }] };
  }
  if (p.output_config?.format)
    return { content: [{ type: 'text', text: JSON.stringify(SECTIONS) }] };
  if (sys.startsWith('You design')) {
    if (last.includes('tool_result'))
      return {
        content: [
          {
            type: 'text',
            text: 'Here are 4 options. Pick the closest one and tell me what to change, or accept it.',
          },
        ],
      };
    return {
      content: [
        { type: 'text', text: 'Making 4 options on your pod.' },
        tu(`b${++n}`, 'make_looks', {
          prompt: 'A see-through hourglass of gold light, lantern-sized, plain background',
          note: 'First idea',
        }),
        tu(`b${++n}`, 'set_words', {
          words:
            'A see-through hourglass made of gold light, about as big as a lantern. Thin glass, a little sand left in the top.',
        }),
      ],
    };
  }
  // A whole scene, step by step: each answer follows from the tool that just ran.
  if (
    /Direct the first scene/.test(
      JSON.stringify(
        p.messages.findLast((m) => m.role === 'user' && !JSON.stringify(m).includes('tool_result')),
      ),
    )
  ) {
    const codes = ['S1-C1', 'S1-C2', 'S1-C3'];
    const call = (name: string, input: unknown) => ({ content: [tu(`t${++n}`, name, input)] });
    if (last.includes('Added')) return call('draft_cards', { part: 'The grab' });
    if (last.includes('Scene card:'))
      return call('prepare_shots', {
        shots: codes.map((shot) => ({
          ...{ shot, action_in: 'on the street', camera_in: 'on the street, at the curb' },
          ...{ camera_sees: 'the wet street and the grate', place_name: 'Rainy Street' },
          pictures: ['Kai'],
        })),
      });
    if (last.includes('planned')) return call('write_prompts', { shots: codes });
    if (last.includes('Proposed')) return call('check_shots', { shots: codes });
    if (last.includes('tool_result'))
      return {
        content: [
          {
            type: 'text',
            text: 'The grab is planned in **3 shots, 15 seconds**. Read the three prompts, accept them, and stage the scene when you are happy.\n\nThe story still has one line no shot shows: Kai promises June he will be quick.',
          },
        ],
      };
    return call('add_shots', {
      shots: [
        ['The stalk', 'Kai crosses the grate in the rain while something follows below.'],
        ['The grab', 'A claw rips the pharmacy bag out of Kai’s fist.'],
        ['The empty hand', 'Kai stares at his empty hand, then at the grate.'],
      ].map(([title, description]) => ({
        ...{ part: 'The grab', title, description, duration_s: 8, pictures: ['Kai'] },
      })),
    });
  }
  if (last.includes('Find what'))
    return {
      content: [
        tu(`t${++n}`, 'request_assets', {
          needs: [
            {
              name: 'The sewer thing',
              kind: 'character',
              description: 'Long grey arm, three hooked claws, two red eyes in the dark',
              shots: ['S1-C1', 'S1-C2'],
            },
            {
              name: 'Pharmacy bag',
              kind: 'prop',
              description: 'Small white paper bag, green cross, rain-soaked',
              shots: ['S1-C2'],
            },
          ],
        }),
      ],
    };
  if (last.includes('from storyboard'))
    return {
      content: [
        tu(`t${++n}`, 'plan_shot', {
          ...{ shot: 'S1-C1', action_in: 'on the street', camera_in: 'on the street' },
          ...{ camera_sees: 'the wet street and the grate', place_name: 'Rainy Street' },
        }),
        tu(`t${++n}`, 'write_prompt', { shot: 'S1-C1', keep_place: true }),
      ],
    };
  if (last.includes('Asked the filmmaker'))
    return {
      content: [
        {
          type: 'text',
          text: 'S1-C1 needs two things the project **doesn’t have yet**:\n\n1. **The sewer thing**, so its claws match in every shot\n2. **Pharmacy bag**, the bag Kai carries\n\nBuild them and I’ll pick the refs and write the prompt.',
        },
      ],
    };
  if (last.includes('tool_result')) {
    if (last.includes('Added'))
      return {
        content: [
          tu(`t${++n}`, 'plan_shot', {
            shot: 'S1-C1',
            action_in: 'on the street, above the grate',
            camera_in: 'in the sewer, looking up',
            camera_sees: 'the grate from below, with the night sky above',
            place_name: 'Street Grate From Below',
          }),
          tu(`t${++n}`, 'write_prompt', { shot: 'S1-C1' }),
        ],
      };
    if (last.includes('Proposed'))
      return {
        content: [
          {
            type: 'text',
            text: 'I suggested a tighter description for the on-screen shot. Accept it or keep yours.',
          },
        ],
      };
    return {
      content: [
        {
          type: 'text',
          text: 'Three shots planned for the opening, and the prompt for S1-C1 is written. Want me to render S1-C1 as a draft?',
        },
      ],
    };
  }
  if (last.includes('Break the story')) {
    return {
      content: [
        { type: 'text', text: 'I’ll split the opening into three beats.' },
        tu(`t${++n}`, 'add_shots', {
          shots: [
            {
              part: 'The grab',
              title: 'The stalk',
              description: 'From under the street, something follows Kai home through the rain.',
              duration_s: 10,
              pictures: ['Kai'],
            },
            {
              part: 'The grab',
              title: 'The grab',
              description:
                'A claw shoots up through the grate and rips the pharmacy bag out of Kai’s fist.',
              duration_s: 9,
              pictures: ['Kai'],
            },
            {
              part: 'Sewer',
              title: 'Into the sewer',
              description: 'Kai drops through the open grate and lands hard in the water.',
              duration_s: 11,
              pictures: ['Kai'],
            },
          ],
        }),
      ],
    };
  }
  const code = /On screen: ([^\]]+)\]/.exec(last)?.[1] ?? 'S1-C1';
  return {
    content: [
      tu(`t${++n}`, 'revise_shot', {
        shot: code,
        description:
          'Rain hammers the street. Kai runs home, bag swinging; under the grates, two red eyes keep pace.',
        reason: 'Gives the threat a visible beat',
      }),
    ],
  };
});

const pod = await startFakeComfy({ password: 'sesame' });
pod.pollsToFinish = 2;
pod.extFor = (g) =>
  /Frame \d\./.test(JSON.stringify(g)) ||
  String(g['2']?.inputs.text ?? '').includes('Show exactly') ||
  String(g['2']?.inputs.text ?? '').includes('plain background')
    ? 'png'
    : 'mp4';
pod.pngFor = (f) => {
  const graph = pod.prompts.find((p) => f.startsWith(`studio_${p.id}`))?.graph;
  const panel = /Frame (\d)\./.exec(JSON.stringify(graph) ?? '')?.[1];
  const dir = process.env.DEMO_PANELS;
  return panel && dir ? readFileSync(path.join(dir, `${panel}.png`)) : png(f);
};
process.env.DEMO_POD_PASSWORD = 'sesame';

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'studio-demo-'));
const app = await buildApp(
  loadConfig({
    LOG_LEVEL: 'warn',
    DATA_DIR: dataDir,
    PORT: '8790',
    BUILTIN_WORKFLOWS_DIR: '/nonexistent',
  }),
  { llm: () => fake.client, dispatcher: { tickMs: 500, lostAfterMs: 5000, downPingMs: 2000 } },
);
await app.listen({ port: 8790, host: '127.0.0.1' });
const call = async (method: string, url: string, payload?: unknown) =>
  (
    await app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object })
  ).json();

await call('POST', '/pods', {
  name: 'H100 #1',
  url: pod.url,
  username: 'studio',
  password_env: 'DEMO_POD_PASSWORD',
  max_concurrent: 4,
  hourly_rate: 2.99,
});
const vid = await call('POST', '/workflows', {
  name: 'H3 reference video',
  purpose: 'shot_video',
  // A second picture, for a storyboard.
  graph: { ...SAMPLE_GRAPH, 9: SAMPLE_GRAPH['6'] },
});
const pictures = ['6', '9'].map((node_id) => ({ node_id, input: 'image' }));
await call('PUT', `/workflows/${vid.id}/mapping`, { ...vid.mapping, pictures });
const img = await call('POST', '/workflows', {
  name: 'Flux character sheet',
  purpose: 'character',
  graph: SAMPLE_GRAPH,
});
const prop = await call('POST', '/workflows', {
  name: 'Flux props',
  purpose: 'prop',
  graph: SAMPLE_GRAPH,
});
await call('PUT', '/workflow-defaults', { purpose: 'shot_video', workflow_id: vid.id });
await call('PUT', '/workflow-defaults', { purpose: 'character', workflow_id: img.id });
await call('PUT', '/workflow-defaults', { purpose: 'prop', workflow_id: prop.id });
const panel = await call('POST', '/workflows', {
  name: 'Storyboard panel',
  purpose: 'storyboard',
  graph: SAMPLE_GRAPH,
});
await call('PUT', '/workflow-defaults', { purpose: 'storyboard', workflow_id: panel.id });
await call('PUT', '/director/model', { key_env: '' });
const proj = await call('POST', '/projects', {
  name: 'The Countdown',
  direction: 'Donghua-style 2D, rain-soaked neon city, cold blues against warm gold.',
  story:
    'Kai, 12, runs medicine home to June through the rain. Something under the street takes it.',
});
const boundary = '----demo';
for (const [kind, name] of [
  ['character', 'Kai'],
  ['scene', 'Rainy Street'],
]) {
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n${kind}\r\n--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${name}\r\n--${boundary}\r\nContent-Disposition: form-data; name="project_id"\r\n\r\n${proj.project.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="kai.png"\r\nContent-Type: image/png\r\n\r\n`,
    ),
    png(`${name}-reference`),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  await app.inject({
    method: 'POST',
    url: '/api/library/import',
    payload: body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
}

if (process.env.DEMO_POOL) {
  const kai = (await call('GET', `/library?project_id=${proj.project.id}`)) as {
    id: string;
    kind: string;
  }[];
  pod.pollsToFinish = 24;
  for (const i of [2, 3]) {
    const extra = await startFakeComfy();
    extra.pollsToFinish = i === 2 ? 18 : 30;
    await call('POST', '/pods', {
      name: `H100 #${i}`,
      url: extra.url,
      auth: 'none',
      max_concurrent: 2,
      hourly_rate: 2.99,
    });
    // Pod 3 stops answering partway through its first render.
    if (i === 3) setTimeout(() => (extra.down = true), 9000);
  }
  const titles = [
    'The stalk',
    'The grab',
    'Into the sewer',
    'At the tear',
    'The late shift',
    'The trunk wakes',
    'The needle moves',
    'The Voice',
    'Past the red line',
    'Face to face',
    'The sand rises',
    'Taking its time',
  ];
  const made = await call('POST', `/projects/${proj.project.id}/shots`, {
    request_id: 'demo-pool',
    shots: titles.map((title, i) => ({
      part: `Part ${Math.floor(i / 3) + 1}`,
      title,
      description: `${title}. Kai in the rain-soaked city.`,
      duration_s: 6 + (i % 5),
    })),
  });
  for (const s of made.shots as { id: string; revision: number }[]) {
    const saved = await call('PUT', `/shots/${s.id}/materials`, {
      expected_revision: s.revision,
      refs: [{ asset_id: kai.find((a) => a.kind === 'character')!.id, role: 'picture' }],
    });
    await call('PATCH', `/shots/${s.id}`, {
      expected_revision: saved.revision,
      prompt_sections: { action: '<Subject 1> walks through the rain-soaked city.' },
    });
  }
  // The whole storyboard in two calls.
  await call('POST', `/projects/${proj.project.id}/batch/stage`, {});
  await call('POST', `/projects/${proj.project.id}/batch/send`);
}
console.log(JSON.stringify({ project: proj.project.id }));
