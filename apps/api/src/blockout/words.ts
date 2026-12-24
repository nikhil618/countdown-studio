import { dot, len, sub } from './math.js';
import { cast, type Stage } from './stage.js';

const s1 = (t: number) => (Math.round(t * 10) / 10).toString();

const STYLE = {
  smooth: '',
  handheld: 'Handheld Shot. ',
  drone: 'Drone Shot. ',
  fpv: 'FPV Drone Shot, banking into its turns. ',
};

/** The camera, move by move, in the words H3 knows, measured from the path that was drawn. */
export function cameraWords(st: Stage): string[] {
  const { scene } = st;
  return scene.camera.moves.map((m, i) => {
    const a = st.moment(m.from).view;
    const b = st.moment(m.to).view;
    const at = m.aim.at === 'point' ? '' : m.aim.at;
    const way = sub(b.eye, a.eye);
    const gone = len(way);
    const ahead = dot(way, a.fwd);
    const right = dot(way, a.right);
    const up = way[1];
    let words: string;
    if (m.move === 'orbit' && Math.abs(m.around) >= 5) {
      const rise = up > 0.5 ? ' while rising' : up < -0.5 ? ' while coming down' : '';
      words = `Arc Shot ${Math.round(Math.abs(m.around))} degrees to the ${m.around > 0 ? 'right' : 'left'} around ${at || 'the scene'}${rise}`;
    } else if (m.move === 'follow') {
      words = `Tracking Shot with ${at || 'the subject'}`;
    } else if (gone < 0.15) {
      const [yaw, tilt] = [dot(b.fwd, a.right), b.fwd[1] - a.fwd[1]];
      if (Math.max(Math.abs(yaw), Math.abs(tilt)) < 0.08) words = 'Static Shot';
      else if (Math.abs(yaw) > Math.abs(tilt)) words = yaw > 0 ? 'Pan Right' : 'Pan Left';
      else words = tilt > 0 ? 'Tilt Up' : 'Tilt Down';
    } else {
      const parts: [number, string][] = [
        [Math.abs(ahead), ahead > 0 ? 'Push In' : 'Pull Out'],
        [Math.abs(right), right > 0 ? 'Truck Right' : 'Truck Left'],
        [Math.abs(up), up > 0 ? 'Pedestal Up' : 'Pedestal Down'],
      ];
      words = parts
        .filter(([d]) => d > gone * 0.4)
        .sort((x, y) => y[0] - x[0])
        .map(([, w]) => w)
        .join(' with ');
    }
    const aim = at && m.move !== 'orbit' && m.move !== 'follow' ? `, keeping ${at} in frame` : '';
    const zoom = b.lens / a.lens;
    const lens = zoom > 1.15 ? ', Zoom In' : zoom < 0.87 ? ', Zoom Out' : '';
    return `${s1(m.from)}-${s1(m.to)} s: ${i === 0 ? STYLE[scene.camera.style] : ''}${words}${aim}${lens}`;
  });
}

/** What the prompt writer is told about the blockout it goes with. */
export function blockoutBrief(st: Stage, summary: string): string {
  const who = cast(st.scene).map((c) => `${c.name} is the ${c.color} figure`);
  return [
    'BLOCKOUT. This shot is rendered with a blockout video as its guide: plain colored figures on a gray set that show where everyone is and how the camera moves. The user approved it, so the description follows it: the same camera moves in the same order, the same positions, entrances and directions. Describe the real people, place and light, never the blockout, its colors or its gray shapes.',
    `Staging: ${summary}`,
    who.length ? `In the blockout, ${who.join('; ')}.` : '',
    'Camera, in seconds of the shot:',
    ...cameraWords(st).map((w) => `- ${w}`),
    'Write the camera into detailed_description as one continuous take, with these moves in these words, told in order and without the seconds.',
    'The studio itself adds the line that names the guide video; leave the video out of what you write.',
  ]
    .filter(Boolean)
    .join('\n');
}
