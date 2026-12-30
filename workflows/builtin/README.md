# Built-in workflows

Each `.json` file here is a ComfyUI workflow the studio ships with. They show up under
**Workflows → Built-in**, read-only. Duplicate one in the studio to tweak it.

The studio loads this folder when the API starts. If a file's graph or mapping changed, it
becomes a new version of that workflow, and old renders keep pointing at the version they used.

## File format

```json
{
  "name": "Shot video (H3)",
  "purpose": "shot_video",
  "mapping": { "...": "optional, see below" },
  "graph": { "...": "the API-format workflow" }
}
```

- `purpose` is one of `shot_video`, `shot_action`, `character`, `character_views`, `scene`, `scene_views`,
  `prop`, `prop_views`, `storyboard` or `music`. `storyboard` workflows draw one panel from up to 9
  pictures. `music` workflows take a style (the prompt), lyrics and a
  length in seconds, and save one audio file. `character_views` workflows take the accepted character picture
  (picture slot 1, and an optional face reference in slot 2) and save named outputs
  `turnaround`, `bust`, `face` and `full_sheet`; the builder offers only the views a workflow has
  outputs for. `scene_views` and `prop_views` workflows take the accepted picture
  in slot 1 and make one view per run; the prompt says which view. Without one, views are
  made with the scene or prop workflow itself.
  `character`, `scene` and `prop` workflows can take reference pictures: a redo's current picture
  first, then the ones added in the builder, up to 3. The prompt calls them `<Picture 1>` and on.
- `replaces` (optional) is the file name, without `.json`, of an older built-in, or a list of them.
  The first time the studio loads the new file, defaults set to an older one move to it, once.
- `graph` is what ComfyUI saves with **Workflow → Export (API)**. The regular save file
  (the one with `nodes` and `links`) is refused.
- `mapping` says which node inputs the studio fills. Leave it out and the studio guesses
  from the node names; check the guess on the Workflows screen.

```json
{
  "prompt": [{ "node_id": "6", "input": "text" }],
  "size": [{ "node_id": "40", "width_input": "width", "height_input": "height" }],
  "frames": [{ "node_id": "40", "input": "length" }],
  "duration": [],
  "lyrics": [],
  "fps": 24,
  "frame_multiple": 4,
  "frame_offset": 1,
  "seed": [{ "node_id": "3", "input": "seed" }],
  "pictures": [{ "node_id": "52", "input": "image" }],
  "audios": [],
  "batch": [],
  "output_node_id": "60",
  "outputs": []
}
```

`duration` (seconds) and `lyrics` are for music workflows; empty lyrics make an instrumental.

Frames are `round(duration × fps ÷ frame_multiple) × frame_multiple + frame_offset`, so
a model that wants 4n+1 frames uses `frame_multiple: 4, frame_offset: 1`. Picture and audio
slots a job doesn't fill are removed from the graph before it is sent. For a graph that needs
the loader to stay (one that switches on whether a picture came in), set
`"when_empty": "blank"` on the slot and the studio sends a 1×1 placeholder picture instead:
`{ "node_id": "15", "input": "image", "when_empty": "blank" }`.

A workflow that saves several pictures lists them in `outputs`, each with a lower-case name:
`[{ "node_id": "16", "name": "turnaround" }, { "node_id": "18", "name": "bust" }]`. When
`outputs` is set, it replaces `output_node_id`.

## What ships here

| File                                                     | Purpose           | Models (Apache 2.0 unless noted)                 |
| -------------------------------------------------------- | ----------------- | ------------------------------------------------ |
| `character-look-h3-image.json`                           | `character`       | MiniMax H3 Image int8 (MiniMax license), default |
| `character-turnaround-h3-image.json`                     | `character_views` | MiniMax H3 Image int8 (MiniMax license), default |
| `scene-look-h3-image.json`                               | `scene`           | MiniMax H3 Image int8 (MiniMax license), default |
| `scene-views-h3-image.json`                              | `scene_views`     | MiniMax H3 Image int8 (MiniMax license), default |
| `prop-look-h3-image.json`                                | `prop`            | MiniMax H3 Image int8 (MiniMax license), default |
| `prop-views-h3-image.json`                               | `prop_views`      | MiniMax H3 Image int8 (MiniMax license), default |
| `storyboard-panel-h3-image.json`                         | `storyboard`      | MiniMax H3 Image int8 (MiniMax license), default |
| `character-look-with-dc-sci-fi-h3-image.json`            | `character`       | Same H3 Image + DC Sci-Fi LoRA (optional)        |
| `scene-look-with-dc-sci-fi-h3-image.json`                | `scene`           | Same H3 Image + DC Sci-Fi LoRA (optional)        |
| `prop-look-with-dc-sci-fi-h3-image.json`                 | `prop`            | Same H3 Image + DC Sci-Fi LoRA (optional)        |
| `character-look-qwen-image-2512.json`                    | `character`       | Qwen-Image 2512 fp8 + Lightning 4-step LoRA      |
| `character-turnaround-qwen-image-edit-2511.json`         | `character_views` | Qwen-Image-Edit 2511 fp8 + Lightning 4-step LoRA |
| `scene-look-qwen-image-2512.json`                        | `scene`           | Qwen-Image 2512 fp8 + Lightning 4-step LoRA      |
| `scene-views-qwen-image-edit-2511.json`                  | `scene_views`     | Qwen-Image-Edit 2511 fp8 + Lightning 4-step LoRA |
| `prop-look-qwen-image-2512.json`                         | `prop`            | Qwen-Image 2512 fp8 + Lightning 4-step LoRA      |
| `prop-views-qwen-image-edit-2511.json`                   | `prop_views`      | Qwen-Image-Edit 2511 fp8 + Lightning 4-step LoRA |
| `scene-views-with-angles-lora-qwen-image-edit-2511.json` | `scene_views`     | Same + fal Multiple-Angles LoRA (optional)       |
| `prop-views-with-angles-lora-qwen-image-edit-2511.json`  | `prop_views`      | Same + fal Multiple-Angles LoRA (optional)       |
| `music-ace-step-1.5-xl-turbo.json`                       | `music`           | ACE-Step 1.5 XL Turbo (MIT)                      |

No `shot_video` workflow ships here: shots use your own MiniMax H3 workflow, uploaded on
**Workflows**, under your MiniMax H3 license.

The H3 Image workflows run at MiniMax's recommended 16 megapixel sizes (3552x4736, 4096x4096,
5472x3072, 6272x2688), except storyboard panels, which are 4 megapixels (2720x1536 for 16:9), with 6 steps, CFG 1, euler and simple. Those settings are fixed by the model. References are
called `<Picture 1>`, `<Picture 2>` in its prompts, and it has no negative prompt.

The Qwen picture workflows all use the Qwen2.5-VL 7B text encoder and the Qwen-Image VAE, and only core ComfyUI nodes.
The full file lists for a pod are in the main README under "Picture workflows on a pod" and
"Music workflow on a pod".
Anything added here must have license terms that allow commercial use. H3 Image does under its own
license, with limits: see "Picture workflows on a pod" in the main README.
