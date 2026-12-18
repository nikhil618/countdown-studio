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

- `purpose` is one of `shot_video`, `character`, `scene` or `prop`.
- `graph` is what ComfyUI saves with **Workflow → Export (API)**. The regular save file
  (the one with `nodes` and `links`) is refused.
- `mapping` says which node inputs the studio fills. Leave it out and the studio guesses
  from the node names; check the guess on the Workflows screen.

```json
{
  "prompt": [{ "node_id": "6", "input": "text" }],
  "size": [{ "node_id": "40", "width_input": "width", "height_input": "height" }],
  "frames": [{ "node_id": "40", "input": "length" }],
  "fps": 24,
  "frame_multiple": 4,
  "frame_offset": 1,
  "seed": [{ "node_id": "3", "input": "seed" }],
  "pictures": [{ "node_id": "52", "input": "image" }],
  "audios": [],
  "batch": [],
  "output_node_id": "60"
}
```

Frames are `round(duration × fps ÷ frame_multiple) × frame_multiple + frame_offset`, so
a model that wants 4n+1 frames uses `frame_multiple: 4, frame_offset: 1`. Picture and audio
slots a shot doesn't fill are removed from the graph before it is sent.
