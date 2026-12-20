import { describe, expect, it } from 'vitest';
import { outputFiles } from '../src/comfy/client.js';
import { modelFiles } from '../src/comfy/graph.js';
import {
  Mapping,
  applyMapping,
  checkMapping,
  needsBlank,
  outputsFor,
} from '../src/comfy/mapping.js';
import { SAMPLE_GRAPH } from './fake-comfy.js';

const graph = structuredClone(SAMPLE_GRAPH) as Parameters<typeof applyMapping>[0];
const base = { prompt: 'p', width: 64, height: 64, seed: 1, pictures: [], audios: [] };

describe('workflow mapping', () => {
  it('removes an unfilled picture slot by default', () => {
    const m = Mapping.parse({
      prompt: [{ node_id: '2', input: 'text' }],
      pictures: [{ node_id: '6', input: 'image' }],
      output_node_id: '8',
    });
    expect(m.pictures[0]!.when_empty).toBe('remove');
    const g = applyMapping(graph, m, base);
    expect(g['6']).toBeUndefined();
    expect(g['7']!.inputs.image).toBeUndefined();
    expect(needsBlank(m, 0)).toBe(false);
  });

  it('points a blank slot at the placeholder and keeps the graph whole', () => {
    const m = Mapping.parse({
      prompt: [{ node_id: '2', input: 'text' }],
      pictures: [{ node_id: '6', input: 'image', when_empty: 'blank' }],
      output_node_id: '8',
    });
    expect(needsBlank(m, 0)).toBe(true);
    expect(needsBlank(m, 1)).toBe(false);
    const g = applyMapping(graph, m, { ...base, blank: 'blank.png' });
    expect(g['6']!.inputs.image).toBe('blank.png');
    expect(g['7']!.inputs.image).toEqual(['6', 0]);
    const filled = applyMapping(graph, m, { ...base, pictures: ['me.png'], blank: 'blank.png' });
    expect(filled['6']!.inputs.image).toBe('me.png');
  });

  it('accepts named outputs in place of one output node, and checks them', () => {
    const ok = Mapping.parse({
      prompt: [{ node_id: '2', input: 'text' }],
      outputs: [
        { node_id: '8', name: 'clip' },
        { node_id: '6', name: 'still' },
      ],
    });
    expect(checkMapping(ok, graph, 'image')).toEqual([]);
    const bad = Mapping.parse({
      prompt: [{ node_id: '2', input: 'text' }],
      outputs: [
        { node_id: '8', name: 'a' },
        { node_id: '99', name: 'a' },
      ],
    });
    expect(checkMapping(bad, graph, 'image')).toEqual([
      'Node 99 is not in the workflow',
      'Output names must differ (a)',
    ]);
    expect(() => Mapping.parse({ outputs: [{ node_id: '8', name: 'Not OK' }] })).toThrow();
  });

  it('makes only the asked-for outputs: the other save nodes are left out', () => {
    const graph = {
      '1': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
      '16': { class_type: 'SaveImage', inputs: { images: ['15', 0] } },
      '18': { class_type: 'SaveImage', inputs: { images: ['17', 0] } },
    };
    const m = Mapping.parse({
      prompt: [{ node_id: '1', input: 'text' }],
      outputs: [
        { node_id: '16', name: 'turnaround' },
        { node_id: '18', name: 'bust' },
      ],
    });
    const run = { prompt: 'x', width: 1, height: 1, seed: 1, pictures: [], audios: [] };
    expect(Object.keys(applyMapping(graph, m, { ...run, only: ['bust'] }))).toEqual(['1', '18']);
    expect(Object.keys(applyMapping(graph, m, run))).toEqual(['1', '16', '18']);
    expect(outputsFor(m, ['bust'])).toEqual([{ node_id: '18', name: 'bust' }]);
  });

  it('tags saved files with their output names', () => {
    const h = {
      outputs: {
        '16': { images: [{ filename: 'sheet.png', subfolder: '', type: 'output' }] },
        '18': { images: [{ filename: 'bust.png', subfolder: '', type: 'output' }] },
        '20': { images: [{ filename: 'preview.png', subfolder: '', type: 'temp' }] },
      },
    };
    expect(
      outputFiles(h, null, [
        { node_id: '16', name: 'turnaround' },
        { node_id: '18', name: 'bust' },
      ]).map((f) => [f.name, f.filename]),
    ).toEqual([
      ['turnaround', 'sheet.png'],
      ['bust', 'bust.png'],
    ]);
    expect(outputFiles(h, '16').map((f) => [f.name, f.filename])).toEqual([[null, 'sheet.png']]);
  });

  it('lists the model files a graph loads', () => {
    expect(
      modelFiles({
        '1': { class_type: 'UNETLoader', inputs: { unet_name: 'b.safetensors' } },
        '2': { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'a.safetensors' } },
        '3': { class_type: 'CLIPTextEncode', inputs: { text: 'not a model' } },
        '4': { class_type: 'VAELoader', inputs: { vae_name: 'b.safetensors' } },
      }),
    ).toEqual(['a.safetensors', 'b.safetensors']);
  });
});
