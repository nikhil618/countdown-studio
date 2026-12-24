import type { BlockoutScene } from '@studio/shared';

const point = (x: number, y: number, z: number) => ({ at: 'point', x, y, z });
const at = (name: string, y: number) => ({ at: name, x: 0, y, z: 0 });
const still = { reach: 'none' as const, reach_x: 0, reach_y: 0, reach_z: 0 };
const piece = { turn: 0, tone: 'mid' as const };
const free = { turn: 0, tilt: 0, held_by: '', hand: 'left' as const };

/** An 8 s shot: down from above the street, around Kai, then in close as the claw comes up. */
export const STREET: BlockoutScene = {
  summary:
    'Kai walks to the open drain and stops. The camera cranes down, arcs around and pushes in.',
  ground: true,
  set: [
    { ...piece, name: 'Left building', shape: 'box', x: -9, y: 0, z: -8, w: 6, h: 14, d: 24 },
    {
      ...piece,
      name: 'Right building',
      shape: 'box',
      x: 10,
      y: 0,
      z: -8,
      w: 6,
      h: 10,
      d: 24,
      tone: 'light',
    },
    {
      ...piece,
      name: 'Curb',
      shape: 'box',
      x: 5,
      y: 0,
      z: -6,
      w: 0.3,
      h: 0.15,
      d: 30,
      tone: 'dark',
    },
    { ...piece, name: 'Steps', shape: 'stairs', x: -5, y: 0, z: -4, w: 2, h: 0.9, d: 1.6 },
    {
      ...piece,
      name: 'Grate',
      shape: 'grate',
      x: -1.3,
      y: 0,
      z: -3,
      w: 1,
      h: 0.05,
      d: 1,
      tone: 'dark',
    },
    {
      ...piece,
      name: 'Lamp post',
      shape: 'cylinder',
      x: 4.2,
      y: 0,
      z: -7,
      w: 0.2,
      h: 5,
      d: 0.2,
      tone: 'dark',
    },
  ],
  people: [
    {
      name: 'Kai',
      height: 1.6,
      marks: [
        { ...still, t: 0, x: 0, y: 0, z: -9, facing: 180, pose: 'stand' },
        { ...still, t: 4, x: 0, y: 0, z: -3.6, facing: 180, pose: 'stand' },
        { ...still, t: 5.5, x: 0, y: 0, z: -3.6, facing: 160, pose: 'stand' },
        {
          t: 8,
          x: 0,
          y: 0,
          z: -3.6,
          facing: 160,
          pose: 'stand',
          reach: 'right',
          reach_x: 0.1,
          reach_y: 1.2,
          reach_z: -3.1,
        },
      ],
    },
    {
      name: 'Mara',
      height: 1.7,
      marks: [{ ...still, t: 0, x: -4.4, y: 0, z: -2.4, facing: 90, pose: 'sit' }],
    },
  ],
  things: [
    {
      name: 'Bag',
      shape: 'box',
      w: 0.3,
      h: 0.35,
      d: 0.15,
      marks: [{ ...free, t: 0, x: 0, y: 0, z: 0, held_by: 'Kai' }],
    },
    {
      name: 'Car',
      shape: 'car',
      w: 1.8,
      h: 1.45,
      d: 4.4,
      marks: [{ ...free, t: 0, x: 3, y: 0, z: -11 }],
    },
    {
      name: 'Claw',
      shape: 'claw',
      w: 0.4,
      h: 1.1,
      d: 0.4,
      marks: [
        { ...free, t: 0, x: 0.75, y: -1.3, z: -3 },
        { ...free, t: 5.5, x: 0.75, y: -1.3, z: -3 },
        { ...free, t: 7, x: 0.75, y: -0.2, z: -3 },
      ],
    },
  ],
  camera: {
    style: 'smooth',
    x: 0,
    y: 9,
    z: 5,
    aim: at('Kai', 1),
    lens: 24,
    moves: [
      {
        move: 'travel',
        from: 0,
        to: 3,
        x: -1,
        y: 1.6,
        z: 1.5,
        around: 0,
        distance: 0,
        aim: at('Kai', 1.1),
        lens: 28,
      },
      {
        move: 'orbit',
        from: 3,
        to: 6,
        x: 0,
        y: 1.4,
        z: 0,
        around: 50,
        distance: 3,
        aim: at('Kai', 1.1),
        lens: 35,
      },
      {
        move: 'hold',
        from: 6,
        to: 8,
        x: 0,
        y: 0,
        z: 0,
        around: 0,
        distance: 0,
        aim: point(0.2, 0.9, -3.3),
        lens: 35,
      },
    ],
  },
};

/** The same street with a real opening: the grate is off, and the claw comes up through it. */
export const DRAIN: BlockoutScene = {
  ...STREET,
  summary:
    'Kai walks up to the open drain with the bag and stops. The camera cranes down from above the street, arcs around Kai and holds as the claw comes up.',
  ground: false,
  set: [
    ...STREET.set.filter((s) => s.name !== 'Grate'),
    { ...piece, name: 'Road, left', shape: 'box', x: -9.7, y: -0.3, z: -20, w: 20, h: 0.3, d: 70 },
    { ...piece, name: 'Road, right', shape: 'box', x: 11.3, y: -0.3, z: -20, w: 20, h: 0.3, d: 70 },
    { ...piece, name: 'Road, near', shape: 'box', x: 0.8, y: -0.3, z: 6.2, w: 1, h: 0.3, d: 17.6 },
    { ...piece, name: 'Road, far', shape: 'box', x: 0.8, y: -0.3, z: -29.3, w: 1, h: 0.3, d: 51.4 },
    {
      ...piece,
      name: 'Grate, off',
      shape: 'grate',
      x: 2,
      y: 0,
      z: -2.6,
      w: 1,
      h: 0.05,
      d: 1,
      turn: 20,
      tone: 'dark',
    },
  ],
  things: STREET.things.map((th) =>
    th.name === 'Claw' ? { ...th, marks: th.marks.map((m) => ({ ...m, x: 0.8, z: -3.1 })) } : th,
  ),
};
