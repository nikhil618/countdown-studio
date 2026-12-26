import Fastify, { type FastifyInstance } from 'fastify';
import fastifyMultipart from '@fastify/multipart';

export const SAMPLE_GRAPH = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
  '2': {
    class_type: 'CLIPTextEncode',
    inputs: { text: 'a cat', clip: ['1', 1] },
    _meta: { title: 'Positive' },
  },
  '3': {
    class_type: 'CLIPTextEncode',
    inputs: { text: 'blurry', clip: ['1', 1] },
    _meta: { title: 'Negative' },
  },
  '4': {
    class_type: 'EmptyHunyuanLatentVideo',
    inputs: { width: 848, height: 480, length: 73, batch_size: 1 },
  },
  '5': {
    class_type: 'KSampler',
    inputs: {
      seed: 1,
      model: ['1', 0],
      positive: ['2', 0],
      negative: ['3', 0],
      latent_image: ['4', 0],
    },
  },
  '6': { class_type: 'LoadImage', inputs: { image: 'ref.png' }, _meta: { title: 'Start frame' } },
  '7': { class_type: 'StartFrameEncode', inputs: { image: ['6', 0], latent: ['5', 0] } },
  '8': { class_type: 'SaveVideo', inputs: { video: ['7', 0], filename_prefix: 'studio' } },
};

/** The shape of an H3 workflow: one sampler that starts from H3's own empty latent. */
export const H3_GRAPH = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'h3.safetensors' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['1', 1] } },
  '4': {
    class_type: 'MiniMaxH3ReferenceToVideo',
    inputs: {
      ...{ positive: ['2', 0], width: 1280, height: 720, length: 124 },
      ...{ vae: ['1', 2], audio_vae: ['1', 3] },
    },
  },
  '5': {
    class_type: 'KSampler',
    inputs: { seed: 1, model: ['1', 0], positive: ['4', 0], latent_image: ['4', 1] },
  },
  '7': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
  '8': { class_type: 'SaveVideo', inputs: { video: ['7', 0], filename_prefix: 'studio' } },
};

export type FakeComfy = {
  url: string;
  close: () => Promise<void>;
  prompts: {
    id: string;
    graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  }[];
  uploads: string[];
  /** The pod no longer has the take data it saved. */
  lostTakes?: boolean;
  /** Polls of /history, while a prompt is the one running, before it finishes. */
  pollsToFinish: number;
  /** The pod stops answering (every request gets a 502, like a stopped RunPod pod). */
  down: boolean;
  /** Forget every prompt, as a restarted pod does. */
  restart: () => void;
  /** Make the next prompt fail on the pod. */
  failNext: boolean;
  interrupted: number;
  classes: string[];
  models: string[];
  /** Each node's inputs, by class, where a test needs more than its name. */
  nodeInputs: Record<string, Record<string, unknown[]>>;
  /** What the pod sends back: clips, or pictures (each one different). */
  ext: 'mp4' | 'png' | 'mp3';
  /** Picks the output per prompt, when set. */
  extFor?: (graph: Record<string, { inputs: Record<string, unknown> }>) => 'mp4' | 'png' | 'mp3';
  /** Bytes for a picture, when set; else a stand-in. */
  pngFor?: (filename: string) => Buffer;
  /** ComfyUI's command line, as /system_stats reports it. */
  argv: string[];
  ramGb: number;
  /** Every path the studio requested, in order. */
  requests: string[];
};

export const CLIP = Buffer.from('fake mp4 bytes');

export async function startFakeComfy(opts: { password?: string } = {}): Promise<FakeComfy> {
  const app: FastifyInstance = Fastify();
  await app.register(fastifyMultipart);
  const state: FakeComfy = {
    url: '',
    close: () => app.close(),
    prompts: [],
    uploads: [],
    pollsToFinish: 1,
    down: false,
    restart: () => {
      polls.clear();
      done.clear();
    },
    failNext: false,
    argv: ['main.py', '--listen', '0.0.0.0', '--port', '8188'],
    ramGb: 128,
    requests: [],
    interrupted: 0,
    classes: Object.values(SAMPLE_GRAPH).map((n) => n.class_type),
    models: ['model.safetensors'],
    nodeInputs: {},
    ext: 'mp4',
  };
  // Like ComfyUI, prompts run one at a time in the order sent; the rest wait.
  const polls = new Map<string, number>();
  const done = new Set<string>();
  const head = () => [...polls.keys()].find((id) => !done.has(id));
  const exts = new Map<string, 'mp4' | 'png' | 'mp3'>();
  const failing = new Set<string>();

  app.addHook('onRequest', async (req, reply) => {
    state.requests.push(req.url.split('?')[0]!);
    if (state.down) return reply.status(502).send('pod stopped');
    if (!opts.password) return;
    const want = 'Basic ' + Buffer.from(`studio:${opts.password}`).toString('base64');
    if (req.headers.authorization !== want) return reply.status(401).send('no');
  });

  app.get('/system_stats', async () => ({
    system: { comfyui_version: '0.3.0', argv: state.argv, ram_total: state.ramGb * 1024 ** 3 },
    devices: [{ name: 'cuda:0 NVIDIA H100 80GB HBM3 : cudaMallocAsync', vram_total: 1 }],
  }));
  app.get('/object_info', async () =>
    Object.fromEntries(
      state.classes.map((c) => [
        c,
        {
          input: {
            required:
              state.nodeInputs[c] ??
              (c === 'CheckpointLoaderSimple' ? { ckpt_name: [state.models] } : {}),
          },
        },
      ]),
    ),
  );
  app.post('/upload/image', async (req) => {
    let name = '';
    let subfolder = '';
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        name = part.filename;
        await part.toBuffer();
      } else if (part.fieldname === 'subfolder') subfolder = String(part.value);
    }
    state.uploads.push(`${subfolder}/${name}`);
    return { name, subfolder, type: 'input' };
  });
  app.post('/prompt', async (req) => {
    const body = req.body as { prompt: FakeComfy['prompts'][number]['graph'] };
    const id = `p${state.prompts.length + 1}`;
    state.prompts.push({ id, graph: body.prompt });
    polls.set(id, 0);
    if (state.extFor) exts.set(id, state.extFor(body.prompt));
    if (state.failNext) {
      failing.add(id);
      state.failNext = false;
    }
    return { prompt_id: id, number: state.prompts.length, node_errors: {} };
  });
  app.get('/history/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!polls.has(id)) return {};
    if (!done.has(id)) {
      if (head() !== id) return {};
      const n = polls.get(id)! + 1;
      polls.set(id, n);
      if (n <= state.pollsToFinish) return {};
      done.add(id);
    }
    if (failing.has(id)) {
      return {
        [id]: {
          status: {
            status_str: 'error',
            completed: false,
            messages: [
              [
                'execution_error',
                { node_id: '5', node_type: 'KSampler', exception_message: 'CUDA out of memory' },
              ],
            ],
          },
          outputs: {},
        },
      };
    }
    // Every save node in the graph saves one file; graphs without one save from node 8.
    const graph = state.prompts.find((p) => p.id === id)?.graph ?? {};
    const savers = Object.entries(graph)
      .filter(([, n]) => /^(Save|CountdownSave)/.test(n.class_type))
      .map(([nid]) => nid);
    const ext = exts.get(id) ?? state.ext;
    return {
      [id]: {
        status: { status_str: 'success', completed: true, messages: [] },
        outputs: Object.fromEntries(
          (savers.length ? savers : ['8']).map((nid) => [
            nid,
            graph[nid]?.class_type === 'CountdownSaveTake'
              ? {
                  latents: [
                    { filename: `take_${id}.safetensors`, subfolder: 'studio', type: 'output' },
                  ],
                }
              : {
                  [ext === 'mp3' ? 'audio' : 'images']: [
                    {
                      filename: nid === '8' ? `studio_${id}.${ext}` : `studio_${id}_${nid}.${ext}`,
                      subfolder: '',
                      type: 'output',
                    },
                  ],
                  animated: [true],
                },
          ]),
        ),
      },
    };
  });
  app.get('/queue', async () => {
    const waiting = [...polls.keys()].filter((id) => !done.has(id));
    return {
      queue_running: waiting.slice(0, 1).map((id, i) => [i, id]),
      queue_pending: waiting.slice(1).map((id, i) => [i + 1, id]),
    };
  });
  app.post('/queue', async (req) => {
    for (const id of (req.body as { delete?: string[] }).delete ?? []) polls.delete(id);
    return {};
  });
  app.post('/interrupt', async () => {
    state.interrupted++;
    const h = head();
    if (h) polls.delete(h);
    return {};
  });
  app.get('/view', async (req, reply) => {
    const f = (req.query as { filename?: string }).filename ?? '';
    if (f.endsWith('.safetensors'))
      return state.lostTakes
        ? reply.status(404).send('gone')
        : reply.type('application/octet-stream').send(Buffer.from(`latent ${f}`));
    if (f.endsWith('.mp3')) return reply.type('audio/mpeg').send(Buffer.from(`mp3 ${f}`));
    if (f.endsWith('.png'))
      return reply.type('image/png').send(state.pngFor?.(f) ?? Buffer.from(`png ${f}`));
    return reply.type('video/mp4').send(CLIP);
  });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  state.url = `http://127.0.0.1:${addr.port}`;
  return state;
}
