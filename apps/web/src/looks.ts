/** A ready-made look and feel for a film. Clicking its badge writes `text` into the direction. */
export interface Look {
  name: string;
  /** Its three main colors, dark to light, shown on the badge. */
  colors: [string, string, string];
  text: string;
}

/**
 * The text goes word for word into the Director's, the asset builder's and the shot prompt
 * writer's instructions, so each one:
 * - opens with the medium in plain words, because that decides photo or drawing in the builder;
 * - covers light, color, camera and mood, and never a place, the weather or a person, which would
 *   turn up in every shot;
 * - says what is there, never "no ...", because H3 brings in what a "no" names.
 */
export const LOOKS: Look[] = [
  {
    name: 'Cinematic realism',
    colors: ['#1f3a44', '#8a7a66', '#e6c9a0'],
    text: 'Photoreal live-action film. Soft, motivated light from windows and lamps, gentle contrast, natural skin tones, muted teal shadows and warm highlights. Shallow depth of field, fine film grain, slow and steady camera moves. Grounded, intimate and emotional.',
  },
  {
    name: 'Neon noir',
    colors: ['#15122e', '#c0357f', '#39c6d6'],
    text: 'Photoreal live-action film with a neon noir look. Deep shadows cut by colored light in magenta, cyan and amber, glossy reflections, faint haze in the air, strong silhouettes. Low angles and slow, gliding camera moves. Moody, tense and lonely.',
  },
  {
    name: 'Gritty handheld',
    colors: ['#2b2e2b', '#6f7466', '#b9b09a'],
    text: 'Photoreal live-action film, raw and gritty. Hard available light, desaturated greens and greys, visible grain, worn and lived-in textures. Handheld camera close to the action with a slight shake, at eye level. Urgent, tense and immediate.',
  },
  {
    name: 'Slow-burn horror',
    colors: ['#0d1214', '#3d4f4c', '#a8a878'],
    text: 'Photoreal live-action horror film. Low-key light from one weak source, large areas of darkness, cold desaturated greens with sickly yellow light. Wide, still frames with space behind the characters, very slow push-ins. Quiet, uneasy and full of dread.',
  },
  {
    name: 'Epic fantasy',
    colors: ['#2a3550', '#a8763a', '#f0d59a'],
    text: 'Photoreal live-action fantasy epic. Golden low sun and soft shafts of light, rich earth tones with deep blue shadows, detailed handmade costumes and materials. Wide, sweeping frames that show scale, smooth rising and tracking camera moves. Grand, mythic and hopeful.',
  },
  {
    name: '1970s film',
    colors: ['#4a2f20', '#b8692e', '#e8cf9c'],
    text: 'Photoreal live-action film shot on 1970s color film stock. Warm browns, oranges and faded yellows, soft lens with glowing highlights, visible grain, slightly lifted blacks. Slow zooms and patient, observational framing. Nostalgic, tender and a little melancholy.',
  },
  {
    name: 'Black and white',
    colors: ['#111111', '#777777', '#eeeeee'],
    text: 'Photoreal live-action film in black and white. Hard key light with crisp shadow shapes, deep blacks, silver mid-tones and bright highlights, fine film grain. Bold angles and carefully composed, mostly still frames. Stark, dramatic and timeless.',
  },
  {
    name: 'Donghua 2D',
    colors: ['#1b2a52', '#3f86c4', '#f2c04e'],
    text: 'Donghua-style 2D animation. Clean, confident line art, cel shading with soft painted gradients, detailed painterly backgrounds, elegant flowing cloth and hair. Cold blues against warm gold, glowing accents. Dynamic angles, sweeping camera moves and clear, strong poses. Heroic, stylish and dramatic.',
  },
  {
    name: 'Hand-drawn anime',
    colors: ['#3b6ea5', '#7fb069', '#fbe8b8'],
    text: 'Hand-drawn 2D anime film. Soft, even line art, simple cel shading, lush painted backgrounds in gouache, bright natural colors and gentle daylight. Calm, wide frames with small everyday movements and slow pans. Warm, gentle and full of wonder.',
  },
  {
    name: '3D animated family film',
    colors: ['#3a2f6b', '#f0785a', '#ffd36e'],
    text: '3D animated family feature film. Rounded, appealing shapes with expressive faces, soft skin and richly detailed cloth and materials, bright saturated colors, warm bounced light with a glowing rim light. Smooth, playful camera moves and clear, readable poses. Funny, warm and adventurous.',
  },
  {
    name: 'Storybook watercolor',
    colors: ['#6b8fa3', '#d99a8b', '#f6ead2'],
    text: 'Animated watercolor storybook illustration. Loose ink outlines, soft washes of color that bleed at the edges, visible paper texture, pale pastel palette with a few strong accents. Simple, flat compositions and slow, gentle camera moves. Quiet, dreamy and tender.',
  },
  {
    name: 'Stop motion',
    colors: ['#3d2c23', '#9c5b3b', '#d9b872'],
    text: 'Handmade stop-motion animation. Clay and felt puppets with visible fingerprints and stitching, small-scale sets built from wood, card and fabric, slightly stepped movement. Warm practical light from tiny lamps, shallow miniature depth of field, autumn colors. Quirky, cozy and a little strange.',
  },
];
