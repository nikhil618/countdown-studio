# Countdown Studio

A local studio for directing AI video. A cloud LLM (the Director) turns a story into shots,
and the shots render on your own ComfyUI workflows running on rented RunPod GPUs. Everything
except the rendering and the LLM calls stays on your machine.

Plans: [build plan](docs/plans/build-plan-cloud-gpu-harness.md) ·
[API shortlist](docs/plans/lean-api-cloud-gpu-harness.md)

## Layout

| Folder              | What it is                                                             |
| ------------------- | ---------------------------------------------------------------------- |
| `apps/api`          | Fastify server: the `/api` routes, and serves the built web app at `/` |
| `apps/web`          | React + Vite single-page app (TanStack Router and Query, Tailwind)     |
| `packages/shared`   | zod schemas shared by the API and the web app                          |
| `workflows/builtin` | Built-in ComfyUI workflows (read-only in the studio)                   |
| `docs/plans`        | The build plan and API shortlist                                       |

## Local installation

### 1. Install the tools

You need **Git**, **Node.js 22** and **pnpm 10**.

| OS      | Node 22                                                                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows | Installer from [nodejs.org](https://nodejs.org) (22 LTS), or `winget install OpenJS.NodeJS.LTS`, or [nvm-windows](https://github.com/coreybutler/nvm-windows) then `nvm install 22 && nvm use 22` |
| macOS   | `brew install node@22`, or `nvm install` in the repo (reads `.nvmrc`)                                                                                                                             |
| Linux   | `nvm install` in the repo (reads `.nvmrc`), or your distro's Node 22 package                                                                                                                      |

Then turn on pnpm (it ships with Node through Corepack):

```bash
corepack enable
node -v    # v22.x
pnpm -v    # 10.x
```

On Windows, run `corepack enable` in a terminal opened **as Administrator** once.

### 2. Get the code and install dependencies

```bash
git clone https://github.com/nikhil618/countdown-studio.git
cd countdown-studio
pnpm install
```

`pnpm install` downloads a prebuilt SQLite driver (`better-sqlite3`) for Windows x64, macOS
and Linux. If it ever has to compile one instead and fails, install the C++ build tools
(Windows: "Desktop development with C++" from Visual Studio Build Tools; macOS:
`xcode-select --install`; Linux: `build-essential` and `python3`) and run `pnpm install` again.

### 3. Create your `.env`

```bash
cp .env.example .env            # macOS / Linux
Copy-Item .env.example .env     # Windows PowerShell
```

Open `.env` and fill in what you have. It is git-ignored and never leaves your machine.

| Variable                | What it is                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `HOST`, `PORT`          | Where the studio listens. Default `127.0.0.1:8790`                                   |
| `DATA_DIR`              | Database, library files and finished clips. Default `./data`, inside `apps/api/`     |
| `LOG_LEVEL`             | `info` by default; `debug` for more detail                                           |
| `LOG_DIR`               | Optional. Folder for daily log files. Default `logs` inside `DATA_DIR`               |
| `LOG_KEEP_DAYS`         | Optional. Days of log files to keep. Default 14                                      |
| `ANTHROPIC_API_KEY`     | Key for the Director and the other model jobs. See **Connect the cloud model**       |
| `OPENROUTER_API_KEY`    | Instead of the Anthropic key, when the provider is OpenRouter                        |
| `POD_1_PASSWORD`, …     | One variable per pod password or token. Any name works, for example `POD_2_PASSWORD` |
| `BUILTIN_WORKFLOWS_DIR` | Optional. Another folder of built-in workflows                                       |

Use an absolute `DATA_DIR` (for example `D:\Studio\data`) to keep your data outside the repo.
After changing `.env`, restart the studio.

### 4. Run it

For day-to-day use, build once and run a single process:

```bash
pnpm build
pnpm start
```

Then open <http://127.0.0.1:8790>. Run `pnpm build` again after pulling new code.

For working on the code, run the dev servers with live reload instead:

```bash
pnpm dev
```

The web app is on <http://localhost:5173> (it forwards `/api` to the API on port 8790).

## Setting up

### Add a RunPod pod

1. Start a pod in RunPod with ComfyUI on it and port **8188** exposed over HTTP.
2. Copy its address, for example `https://<pod id>-8188.proxy.runpod.net`.
3. Put the pod's password (or token) in `.env` under a name of your choice, for example
   `POD_1_PASSWORD=...`, and restart the studio.
4. In the studio, open **Settings → Pods**, paste the address, pick how the pod signs in
   (user name and password, token, or none), type the variable **name** (`POD_1_PASSWORD`),
   and click **Add pod**. Optionally set its dollars an hour to see costs.
5. Click **Check**. The pod should show **Working**, and the check lists any nodes or models
   your workflows need that the pod is missing. Workflows that aren't a default and have no job
   waiting are only listed in a closed note, as nothing needs them.

The studio never stores or shows the password itself, only the variable's name.

### Render a batch

1. On **Direct** or **Render**, click **Stage every shot**. Each shot is checked first (a
   workflow, a prompt or description, 4 to 15 seconds, at most 9 pictures and 3 voices, under
   7,000 characters); the ones that fail are left out and the reason is shown. Nothing renders
   yet. The Director can stage shots too, when you ask.
2. On **Render**, look over the staged batch, take out any shot you don't want, and click
   **Send the batch**.
3. Watch it on **Render**: finished clips, each pod, what's waiting, and a cost table with GPU
   time, dollars (for pods with an hourly rate) and Director tokens per shot. **Stop the batch**
   lets renders already on pods finish and holds the rest until **Keep going**.
4. On **Takes and prompt**, compare takes, note them, and choose **Use in the cut** for the
   one you want. **Previous shot** and **Next shot** at the top move through the film.

The screens update live from one event stream (`GET /api/events`).

When a clip comes back, the studio looks through it for **cuts to another shot** and **black
bars** along the edges. What it finds shows under the take and on the clip in **Render** and
**Queue**; click a time to jump to that cut. It is a guide only: a flagged take can still go in
the cut. Slow fades between shots can slip past it. Clips you already have are checked the next
time the studio starts. The check runs on your computer with an ffmpeg that `pnpm install`
brings along (set `FFMPEG_PATH` in `.env` to use another).

### Run on several pods

Add as many pods as you like, on **Settings → Pods** or at the bottom of **Render**. Set
**Shots at once** for each one (how many renders it may hold; ComfyUI runs them one after
another). The studio then:

- checks each pod has the nodes and models a workflow needs before sending it a render, and
  says on the waiting render when no pod has them;
- sends each picture or voice to a pod once and reuses it after that;
- moves renders that hadn't begun to another pod when a pod stops answering for a minute;
- marks a render **lost** when its pod went away after it began. On **Render**, choose
  **Render on another pod** or **Discard this render**. If the pod comes back with the render
  still on it, the studio picks it up again by itself;
- lets you move any render to another pod (**Move to another pod**), or take a waiting one out
  of the queue.

To try it without real pods, run the demo with three fake pods (one stops answering after a few
seconds): `DEMO_POOL=1 pnpm --filter @studio/api exec tsx test/run-demo.ts`, then
`pnpm --filter @studio/web dev` and open **Render**.

### Add your ComfyUI workflows

1. In ComfyUI, open your workflow and use **Workflow → Export (API)**. The regular save file
   is refused.
2. In the studio, open **Workflows**, pick the purpose (Shot video, Character, Scene or Prop)
   and click **Upload a custom workflow**.
3. Check the table of where each thing goes (prompt, size, frames, seed, pictures, audio,
   finished clip). The studio guesses from the node names; fix any row that is wrong.
4. Click **Run a test render**. When it comes back, click **Make default for …**.

To ship a workflow with the studio for everyone, put it in `workflows/builtin/` instead.
The file format is in [workflows/builtin/README.md](workflows/builtin/README.md).

### Connect the cloud model

The Director, the asset builder and the jobs on **Prompts** call Claude. That is the only work
besides renders that leaves your computer.

1. Sign in once with `ant auth login` (the Anthropic CLI), or put a key in `.env` as
   `ANTHROPIC_API_KEY=...` and restart.
2. Open **Settings → Cloud model**. With a key in `.env`, keep the key name
   `ANTHROPIC_API_KEY`. With `ant auth login`, clear the key name.
3. Pick the model (Claude Opus 5.5 by default), an optional cheaper model for small jobs, the
   effort, and how many tool steps the Director may take per message.
4. Click **Test the connection**.

If the model declines a request, it is retried once on a fallback model, where the model
supports it.

#### Through OpenRouter instead

The studio can reach the models through [OpenRouter](https://openrouter.ai) instead, using
OpenRouter's Messages endpoint, which uses the same format.

1. Make a key at openrouter.ai and put it in `.env` as `OPENROUTER_API_KEY=...`. Restart.
2. In **Settings → Cloud model**, set **Provider** to OpenRouter. The model switches to
   `anthropic/claude-opus-5.5` and the key name to `OPENROUTER_API_KEY`.
3. Click **Test the connection**.

You can type any OpenRouter model name, but prompt caching only works on Claude models, and
other models may handle the Director's tools and thinking less well. OpenRouter doesn't have
the automatic retry on a declined request.

### Direct a project

1. Create a project with its story and look, and bring in its characters, places and props.
   Under **Direction**, click a ready-made look such as **Neon noir** to fill in how every shot
   should look and feel, then edit the words as you like.
2. Open **Direct** and talk to the Director: "Break the story into shots", "Write the prompt
   for S1-C1". Shots it adds go straight in. Changes to shots you already have come as
   suggestions with your version next to its version: **Accept change** or **Keep mine**.
   A shot's first prompt waits for **Accept prompt**. After that, each new prompt the Director
   writes is saved and renders next; **Go back to the old prompt** undoes it.
   Each shot has its own chat, which knows only that shot, its references and the shots on
   either side. **Whole film** knows the story and every shot, and is where shots get added.
   **Start fresh** makes the Director forget the open chat and folds its messages and the shot's
   saved prompt away, a click from reading again; what is saved on the shots stays.
   A rule for every shot belongs in the project's look and tone, which every chat reads.
3. Edit what happens and the references in the shot pane, then **Render this shot**.
   **Takes and prompt** compares takes, edits the six-part H3 prompt, and renders another
   take with a new or kept seed.
   **Delete** under a take, or **Delete all takes**, removes rendered videos and keeps the shot.
   When the checks find something a press can fix, like a prompt from before the shot joined
   another or a picture that pulls the camera away, the shot's chat ends with it and a button.
   The button changes the pictures first, then has the Director write the prompt again.
4. **Delete shot**, next to a shot's title, removes the shot for good with its takes, its own chat
   and any render still waiting. Shots after it are renumbered. Stop a render that is already on
   a pod first. The clip files stay on disk under `DATA_DIR` until you clean up.
5. **Settings → Disk space** shows how much old takes, unused build pictures and leftover files
   take up, and deletes them for good when you confirm. Takes in the cut, the newest take of a
   shot with none there, takes a kept one was joined onto, open builds and the library all stay.
   Deleted files don't come back with a database backup.
6. **Archive**, next to a project's name on **Projects**, puts an old project away without deleting
   anything. It moves to **Archived projects** at the bottom of the page, where **Bring back**
   opens it again. Renders still waiting or on a pod have to finish or be stopped first.
   An archived project no longer keeps its characters, places and other assets in the library:
   **Remove from library** deletes such an asset with all its versions. The archived shots lose it,
   and need another reference if you bring the project back. Finished takes stay.

Clips are saved under `DATA_DIR` as soon as the pod finishes. Its `cache` folder holds small
pictures and clips made from them. You can delete it; the studio makes them again.

### Clips with cuts inside

**New project** asks how the story is broken up, and **Edit** on **Projects** changes it later:

- **Clips with cuts inside**, the usual, has the Director break the story into clips that each play
  a whole stretch of it: one place, one stretch of time, the same people. A clip has a few timed
  hard cuts inside it, everyone in view acts in every view, and everyone keeps to one side of the
  frame. H3 draws the people and the place once for the clip.
- **One view per shot** makes each shot one unbroken take, with the cuts between shots. Projects from
  before this choice, and imported shot lists, use it.

Every shot also has its own setting, next to its title on **Direct**:

| Setting         | What it makes                                       | Workflow     |
| --------------- | --------------------------------------------------- | ------------ |
| **One take**    | One unbroken view                                   | Shot video   |
| **Cuts inside** | A new view about every 2 to 4 seconds               | Shot video   |
| **Action**      | A new view about every 1.2 seconds, for fast scenes | Action shots |

Write the prompt again after you change it. The checks say when a prompt has no cuts, cuts at the
wrong times, or views that are too long or too short. The clip check then flags only cuts the prompt
didn't ask for. A shot that follows a blockout or a storyboard is written as one take, because those
settle one camera for the whole clip.

**Action shots** use their own workflow, under **Settings → Workflow defaults**. Any shot video
workflow can be chosen, such as your H3 workflow with an action LoRA in it. If it loads the
[Combat LoRA](https://huggingface.co/JOKER141/MiniMax-H3-Combat-Base-V2), new prompts for action
shots start with `prfight2`, the word that LoRA listens for. If bodies break up, delete the word from
the prompt or lower the LoRA's strength. Action shots leave the faster attention off unless you turn
it on for a take. `pod/get-action-loras.sh` downloads the Combat LoRA and the 8-step Turbo Fusion
LoRA to a pod. Both come under MiniMax's H3 community license, so check that it covers your use.

### Import a project made elsewhere

**Import a project**, on **Projects** and **New project**, turns a folder of your own work into a
project. You check everything first; nothing is created until you press **Create project**, and
nothing renders.

| In the folder                                                      | Becomes                                  |
| ------------------------------------------------------------------ | ---------------------------------------- |
| `.txt`, `.md` or `.fountain` script                                | The story, word for word                 |
| `look.txt` or `look.md`                                            | How every shot should look and feel      |
| `.csv` or `.json` shot list                                        | The shots                                |
| Pictures in `characters`, `costumes`, `places` and `props` folders | Library assets, brought into the project |
| Sounds in `voices` and `music` folders                             | Voices and music in the library          |

- **Shot lists** need a heading over each column, with one called Title or Description. Scene,
  Duration, Characters, Costumes, Location, Props and Voices are read too, with `;` or `,` between
  names. Any other column is added to the shot's description. The import page has a template.
- **More pictures of one thing** become its views: `Kai - side.png` beside `Kai.png`, or everything
  in `characters/Kai/`.
- **Files that names and folders don't explain** wait for you to choose a kind. **Sort with the
  cloud model** sends the model small copies of those pictures, up to 24 at a time, and marks its
  answers as guesses. Its instructions are under **Prompts**, **Import sorter**.
- **The library only gains assets.** The very same file is reused. A different file with a name you
  already have is added separately, unless you choose the library's.
- New assets get the tag `import:` and the project's name. Deleting the project keeps them.
- PDF, Word and Final Draft scripts and video clips aren't read. Save scripts as `.txt`.

An import you leave is under **Imports you started** until you create or discard it.

### Make a storyboard before the prompt

Storyboards are experimental. Switch them on in **Settings**, **Experimental features**.

Once a shot has its pictures, its chat on **Direct** offers **Make a storyboard first** and **Write the prompt directly**.

1. **Make a storyboard first** opens the shot's storyboard in the **Library**, with its own chat, like the builder for characters, props and places. The first message is ready to send; nothing is planned or drawn before that.
2. The Director plans 4 or 6 moments of the shot, from its first frame to its last, and draws the first one. MiniMax H3 Image draws each panel as its own picture, from the pictures of the characters, places and props that panel shows and the panel before it, so the place, light and clothes carry on. A panel waits for the one before it when that is still being drawn; after you retake a panel, retake the later ones if they should follow it. Say what to change, or ask for the next panel. Under each panel, **Draw** and **Retake** do the same without the chat, and **Edit** lets you change its words first. Every take is kept: tap an earlier one to use it. Asking for a different storyboard starts a new version and keeps the old one.
3. **Merge into one storyboard** puts the panels you picked in one picture, 2048 pixels along the short side, which is the most H3 reads of a reference (3648x2048 for 4 panels in 16:9, 2432x2048 for 6). If you change a panel later, press **Merge again**.
4. Back in the shot’s chat, **Write the prompt from it** has the Director describe every panel in order, as one continuous take.

The merged storyboard also goes to H3 as one more reference picture. On the shot's page you can switch that off, or stop using the storyboard. It needs a free picture input in your shot video workflow. A shot that carries on from the one before has no storyboard, because the take before it already sets how it opens.

Every storyboard is in the **Library**, under **Storyboards**, one card per shot, and its chat is in **Chats**. Deleting the chat there deletes the shot's storyboards too. **Delete storyboard** on its page deletes one and keeps the chat.

If the shot has a blockout with **Guide this shot’s renders** ticked, each panel also gets the blockout’s frame at its moment, and follows its camera, positions and poses. Use it when words alone don’t get an unusual angle right.

Panels use the default **Storyboard panel** workflow in **Settings**. The instructions the model gets are under **Prompts**, **Storyboard builder**.

### Scene cards and shot cards

Cards settle how a scene is directed before any prompt is written, so its shots agree. A scene is
the shots that share a part.

1. Open a shot on **Direct** and scroll to **Cards**. **Draft cards** has the model write the scene
   card and a card for every shot of that scene, from the story, the shot list and what your
   pictures show. It also lists lines and events of the story that no shot has.
2. Change any field. A card saves when you click outside it. **Draft the missing cards** never
   touches a card that is there; **Draft them again** writes over them, after asking.
3. Write the shot's prompt, or write it again. The prompt writer follows the cards: the framing
   first, then the action in order, in about 120 to 220 words. Without a shot card it writes as
   before.

When shots play as one unbroken take, their cards are drafted together: a later shot opens in the
view the one before ends in, and an earlier one leaves its movement running for the next. If the
shot beside it has a take in the cut, the model sees its frames. When a join changes, the panel says
which cards are behind. **Update this card** rewrites only that one; **Update ... together** does
the flagged ones of the take. Shots across a cut keep a framing of their own.

If a shot card puts a character in the frame whose picture isn't on the shot, the panel says so and
**Add ... to the pictures** adds it. Without the picture H3 makes up a stranger.

The checks before a render say when a card changed after the prompt was saved. The card writer's
own prompt is on **Prompts**, as **Card writer**.

### Direct a whole scene from the chat

In **Whole film** on **Direct**, press **Direct the scene "..."**, **Direct the next scene of the
story**, or say it in your own words. The Director works through the scene in one go:

1. It adds the scene's shots, if there are none: one job each, with the length its steps and lines need.
2. It drafts the missing cards. Lines and events of the story that no shot has are added as shots, or
   named for you when the shots were yours.
3. It plans each camera and adds the pictures: the place that shows what the camera sees, and
   everyone the shot card has in the frame. A place that doesn't exist yet gets a build button.
4. It writes the prompts, three at a time, and runs the same checks as a render.

**Where the scene stands** then lists every shot under the reply. Read the prompts above it and
accept them one by one or together, press **Go on with ...** for shots that waited for a build or a
decision, and press **Stage** for the ones that are ready. Nothing renders until you send the batch
from **Render**.

Shots you had keep what they have: a new length, or a picture coming off, is a suggestion, and a shot
with a prompt doesn't get another one unless you ask. In a shot's own chat, the Director drafts that
shot's card before its first prompt if it has none.

### Block out a shot first

Blockouts are experimental. Switch them on in **Settings**, **Experimental features**.

A blockout is the shot played with plain 3D shapes: colored people with arms and legs on a gray set. It settles where everyone is and how the camera moves before you spend a render on it.

1. Open a shot on **Direct** and scroll to **Blockout**.
2. Describe the scene and the camera, or tap camera moves like **Crane down**, **Orbit** or **FPV** to add them. Leave it empty to stage what the shot says. Press **Make the blockout**.
3. The cloud model writes the scene, the studio checks it (a camera inside a wall, things that pass through each other, moves too fast to follow, a hidden subject, a set that looks the same from both ends of an orbit) and asks for one correction if needed. It also tells you when someone’s face will be too small for H3 to draw clearly; that is fine in a wide shot, so nothing is changed for it. Then your computer draws it with Three.js, in a hidden Edge or Chrome window. That needs no pod, and an 8-second shot takes about a minute or less.
4. Press **Look around in 3D** to play the scene live. **Shot camera** shows what the clip shows; **Free camera** lets you drag to turn, scroll to zoom, and see the shot’s camera and its path from outside. Walls between you and the action are left out there. Looking around changes nothing in the clip.
5. Say what to change and press **Change blockout**. Every version is kept.
6. Tick **Guide this shot’s renders** when you like it. The video then goes to H3 as a reference for the camera and staging, and the studio adds a line to the prompt that says who each colored figure is. Write the prompt again afterwards, so its words follow the same moves.

This needs a workflow with ComfyUI’s MiniMax H3 reference node (`MiniMaxH3ReferenceToVideo`) and a free video input. The studio adds the video as it sends the job; your workflow file stays as it is. If the shot’s length or its joins change, press **Fit to the shot** and it is drawn again without the cloud model.

**Depth** shows the same shot as a depth video. You can download it for a depth ControlNet workflow of your own; the studio doesn’t send it.

Drawing uses the Edge that comes with Windows, or Chrome. To use another browser, set `BROWSER_PATH` in `.env`.

The instructions the model gets are under **Prompts**, **Blockout writer**.

### Carry a shot on without a cut

H3 makes one clip at a time. To play two shots as one unbroken take, the studio renders one of
them onto the saved latent data of the other: 22 frames, picture and sound, are locked, and H3
makes the rest from there. This works in both directions, so you can continue a clip or make what
happens just before it.

**Once per pod**, add the studio's ComfyUI nodes. Upload the `pod/countdown_continuity` folder
to `ComfyUI/custom_nodes` and restart ComfyUI. There is nothing to install with it and no
workflow to change: the studio adds the nodes to your H3 shot workflow as it sends it. The
workflow's mapping needs a frame count in steps of 17 plus 5, which is what H3 makes.

If the pod has an older copy of the folder, copy it again and restart. Joins keep working with the
old copy, but holding a look, joining takes without saved data and redoing a part of a take need
the new one. **Settings** says so under the pod.

From then on every finished H3 take keeps its data next to the clip. Takes made before that have
none, so the pod reads the frames from their finished video instead. That is a little softer than
the data itself: for the cleanest join, render the take again with the same seed.

On **Direct**:

1. **Add shot before** and **Add shot after** put a new shot beside the open one, as one take with
   it, as one take with the shots on both sides, or on a new view. The Director can do the same.
2. **Before and after this shot** shows the open shot between its neighbours, and sets only the
   open shot's ends. **Carry on from** starts it on the end of the shot before, **End on** ends it
   on the start of the shot after, and **Cut** gives it a new view. The shots beside it keep their
   takes. To change those, open them. The link between two shots means no cut. It is filled purple
   once the takes fit, outlined purple when the shot is ready to render, outlined orange while it
   waits for the other take, and filled orange when out of date.
3. A shot is joined to its neighbour's take **in the cut**, at the same size. If you see **No
   approved take for S1-C1**, open that shot and press **Use take 1 in the cut** above the player. Write its prompt
   after you join it: the writer sees the frames it has to match.
   Across a normal cut the writer reads what the shots before and after say, so hands, sides and
   light carry over. It doesn't look at their takes.

4. **This render** follows the job: waiting for a pod, sending, rendering with a time taken from up
   to five earlier renders of the same workflow, saving, and checking the join. The check compares
   the 22 shared frames in the new clip with the neighbour's take.
5. **Play across the join** plays two seconds on each side of the join, as the film will. Under the
   player, **Loop** repeats it, **Frame back** and **Frame forward** step through it, and **Switch
   across the join** flips between the last frame before the join and the first one after it.

The new clip repeats the 22 shared frames, and a shot that carries on leaves out the last 17 of
the one before, where H3 slows down. **Film** cuts both for you, and exports do the same. If you
change a take in the cut, the join shows as out of date until you render the other shot again.

H3 places the shared sound on its own steps of a fortieth of a second, up to a hundredth of a
second off the picture. Exports and **Play across the join** line it up again, so nothing is said or
heard twice. The player on the Film page doesn't, so judge the sound in an export.

**Hold the look** is an experiment, off until you switch it on for a joined shot. After the render it
pulls brightness, color and texture back toward the first take of the chain, and leaves the shared
frames alone. Render once without and once with it, using the same seed, to see if it helps. The
method comes from [PrefixStream](https://github.com/knoic/ComfyUI-MiniMaxH3-PrefixStream) (MIT).

Each join can copy a little of H3's own softness into the next clip, so keep a chain to about three
shots, then cut to a new view.

#### Send a joined run at once

When more than one shot of an unbroken take needs a render, Direct shows a button such as
**Render 3 joined shots**. It sends the shots with no take in the cut, the ones whose take no longer fits,
and every shot made from one of those. Each one waits in the queue for the shot it is made from,
then starts on its new take. **Stage every shot** does the same inside a batch.

- A new take goes in the cut by itself only when its shot has none there. A take you chose stays.
- If a render fails or is canceled, the shots made from it stop too, and say why.
- If one shot can't render, for example because it has no prompt, nothing is sent.
- The prompt writer can't see a take that isn't made yet, so it goes by the words of the shot
  before. Rendering one shot at a time gives it the real frames to match.

### Shots on hold

A shot that can't render yet can still be queued. **Queue it on hold** on its **Takes** page puts
it under **Render → Queue → On hold**, with the reason it waits. It joins the queue by itself once
it passes the checks, and then renders on the next pod that is free. Drop it there to stop that.

Through the API, `POST /api/shots/:id/hold` also takes `needs`: the pictures and voices the shot
loads, in order, by kind and name, including ones that aren't built yet. Once you have saved all of
them in the Library, the studio brings them into the project and puts them on the shot, then runs
the checks. `picture` names another view than the usual one. With `together: true` the shot also
waits until every other held shot of the project has its pictures, so a pod makes all the pictures
first and doesn't swap between picture and video models. **Check it now** in the
Queue sends one earlier.

**Put on hold** on a waiting shot or track keeps it from going to a pod until you release it.

### Redo a part of a take

On a shot's **Takes** page, pause at the start of the fault, press **Redo a part**, set where it
starts and ends, and say what should happen there. The pod gets the whole take back and makes only
those seconds again. The rest of the picture and all of the sound are kept, and the result is a new
take beside the old one.

- Up to about a second on each side can change a little, as H3 draws neighbouring frames together.
- The same words with a new seed often bring the same fault back. Change the words.
- The second a take shares with a joined shot can't be redone, or the join would jump.
- A shot made from the old take shows as out of date once the new one is in the cut.

This needs the newest copy of the studio's nodes on the pod (see above).

### Drafts, then upscaling

Try prompts with quick drafts, then make only the takes you pick bigger.

1. On the pod, run `pod/get-draft-files.sh`, copy `pod/countdown_continuity` into
   `ComfyUI/custom_nodes` again, restart ComfyUI and press **Check**. ComfyUI has to be 0.44 or
   later. The script gets the 8-step Turbo Fusion LoRA and the H3 upscale model, and links
   the model into `ComfyUI/models`, where ComfyUI finds it. If ComfyUI is somewhere unusual, name its
   folder: `get-draft-files.sh /workspace/models /path/to/ComfyUI`. Check that their
   licences fit your film.
2. On a shot's **Takes** page, tick **Draft**, which picks the 540p size too. The studio adds the LoRA to the
   workflow and renders in 8 steps. **Settings** has a switch that makes every shot a draft. A
   workflow that has a speed LoRA already is left as it is.
3. Press **Upscale** on the take you like. It isn't rendered from the start: the take's saved data is
   made bigger and only the last eighth of the steps is done on it, so the action stays, and the sound
   is kept exactly. Clips over 5 seconds are drawn in overlapping parts to save memory. For shots
   joined into one take, upscale them in the order they were rendered.
   Only takes with a saved latent can be upscaled. The upscaled clip and its latent are saved in
   `DATA_DIR` on your computer beside the original ones, which stay.
4. **Upscale the film** on the **Film** page does this for every clip the film plays that isn't full HD
   yet, joined shots in the right order.
5. The film plays the upscaled copy. **Export to MP4** offers full HD, which is chosen by itself once a
   shot is upscaled, and 1440p, which is chosen once most shots are upscaled with FlashVSR.

### Upscaling to 1440p with FlashVSR

[FlashVSR+](https://github.com/OpenImagingLab/FlashVSR_Plus) is a second way to upscale, next to the
H3 one above. It works on the finished video, so it also does takes with no saved latent. It makes a
1344x768 take 2688x1536, and keeps its frames and sound.

1. Run `pod/get-flashvsr.sh` on the pod (14 GB), restart ComfyUI and press **Check**. Name other folders
   as with the draft script: `get-flashvsr.sh /workspace/models /path/to/ComfyUI`.
2. Under a take, choose how to upscale it, then press **Upscale**. It goes through the queue like a
   render.
   - **FlashVSR, quick** uses the fast model.
   - **FlashVSR, best** uses the slower, more careful one.
   - **FlashVSR, best for fast action** looks at fewer frames at a time, for fights and falls. It takes
     the longest.
3. **Show the original** compares the two. To try another way, press **Remove upscale** first.
4. **Upscale the film** offers the same choices for every clip that isn't upscaled yet.

Look closely at shots where the camera moves: fine detail can shimmer there. Joined shots are upscaled one
by one, so check the join too. The next take can't be joined to a FlashVSR copy, only to the take itself.

### Faster H3 shots

On a pod with ComfyUI 0.48 or later, the studio adds ComfyUI's own **Model Sparse Attention** node to
H3 shot renders as it sends them. It keeps the 20% of the attention that matters most and
summarizes the rest. In [SeriesMith](https://github.com/bgstratt/seriesmith)'s tests a 20-step H3
render at 1344x768 went from 282 to 112 seconds, with nearly the same picture. Those tests used H3's
first-and-last-frame model, not the reference model the studio uses, so compare on your own shots:
on a shot's **Takes** page, render the same seed with **Faster attention** on and off. **Settings**
switches it for every shot. Press **Check** on the pod after you update ComfyUI.

If the pod has `minimax_h3_mt_video_vae_int8_convrot.safetensors` in `models/vae`
([download](https://huggingface.co/Kijai/MiniMax-H3-experimental), MiniMax H3 Community License),
shots are drawn with it instead of the standard H3 video VAE. It has fewer colored specks and is a
touch brighter, so a joined shot keeps to the VAE its neighbour's take was drawn with.

Redoing a part, sending a run at once and these two settings follow ideas from SeriesMith (MIT).

### Watch the film

**Film** plays every shot of the open project in order. A shot plays the take you chose; if you
haven't chosen one, its newest take plays, marked "not chosen yet". A shot with no take shows a
title card for its planned length, so you can judge the pace before everything is rendered.

- Click a shot in the strip to play from there. Its panel links to its takes and to Direct.
- **Use all latest takes** puts the newest finished take of every shot in the cut at once. It first
  lists the shots where that replaces a take you chose. Shots without a finished take stay as they
  are, and no take is deleted.
- To trim a clip, pause at the right moment and press **Start here** or **End here**, or type the
  seconds to cut. Each take keeps its own trim, and the clip file is never changed.
- The take record at the bottom counts every take ever finished here, deleted ones too, so you can
  see how many takes a shot needs. When you delete a take you can say what was wrong with it.
- **Export to MP4** saves the film as one file: H.264 at 24 frames a second, at the project's
  normal render size, with each clip's own sound evened out in loudness and silence under title
  cards. It runs in the background, so you can keep working. Finished films are listed on the page
  and saved in `exports` inside `DATA_DIR`. Deleting one from the list deletes its file; deleting the
  project leaves its films in the folder.

### Build an asset

**Library → Build an asset** (or **Build something new** from a shot's references) talks a
character, place or prop through with the Director, makes two options at a time on your
pods with the default workflow for that purpose. Accept a look, check the exact words every prompt
will use, and save it to the library. The exact words are filled in with the first
options; if they are still empty when you accept a look, the studio writes them from that picture.
When you save, it compares the words with the picture you chose. If they match, it saves. If they
differ, it shows what differs and suggests new words: press **Use these words and save** or **Save
with mine**. **Edit** in the Library does the same when you change the picture or the words. No other views are made unless you ask: **Add Full sheet**,
**Add Reverse angle** and the like queue one in a press, before or after you accept a look. Turn on
**Also make the usual views** to line them all up. Saving keeps the views you accepted and leaves
the rest out. Set a default **Character**, **Scene** and **Prop** workflow in Settings first.

When the Director asks for something the library already has under another name, choose **Use one
from the library** on its card or in the builder. The project then calls that asset by the new
name; the library and other projects keep the old one.

**Reference pictures.** To make something that matches what you already have, such as Kai as a
child from the grown-up Kai, add up to three pictures under **Reference pictures** in the builder:
**From the library**, or **Upload a picture**. Say what to use from each ("the same person, aged 8").
You can also ask in the chat ("use Kai from the library"), or attach a picture there and say it is the
reference. The Director and the picture model both see them, for every option made from then on. The
views are made from the look you accept, not from the references. A sheet of several figures sends
its front figure. The three **look (MiniMax H3 Image)** workflows take references; the Qwen ones
don't. **Redo** with the current picture uses the same slots, so with H3 Image it now starts from
the picture and not only its words.

**Add a view.** To give something finished one more picture, such as Kai in dry clothes, select it in
the Library and press **Add a view**. Name it, say what is different, and press Send in the builder:
the options are made from its current picture. Accept one (for a character, **Add Full sheet**
makes a sheet of it too), check its exact words and press **Add it to Kai**. It joins the version Kai is on, so
nothing else changes. To use it, open a shot on Direct and choose it under the picture in
**References**; the shot then sends that picture with its own words. You can also ask the Director for
"Kai (Dry clothes)". Any other picture of an asset can be chosen the same way, including one you
upload with **Edit**, and Edit is where a picture's own words are changed. A redo keeps added views.

Characters come with two built-in workflows, set as defaults when the studio starts:

- **Character look (MiniMax H3 Image)** makes the two options from the builder's prompt as
  clean full-body reference pictures.
- **Character turnaround (MiniMax H3 Image)** (purpose **Character views**) turns the
  accepted look into a three-figure turnaround sheet (front, three-quarter, back), a Bust
  sheet of three head close-ups (front, three-quarter, profile), a Face extreme close-up and a
  Full sheet: front, back, left side, right side and the full face in one picture. The Qwen version
  doesn't make the Full sheet.
  When a character has a Full sheet, its shots and storyboards send that one picture instead of
  the look, and the prompt says it is one character. Characters without one send the look.
  Each is its own job in the Queue, so you can retake and accept them one by one. Without a Character views default, the builder makes the
  four separate views instead.

The four usual views of a scene or prop are made from the accepted look with MiniMax H3 Image. The Qwen
versions of these workflows are still there to choose in Settings. Each view's prompt starts with
where the camera goes and doesn't repeat the look's own description, because an edit model that is
told "the same picture, unchanged" hands back the same picture.

A scene's **Reverse angle** and **From the left** show sides of the place that aren't in the
accepted picture. When you approve a look, or remake one of these views, the chat model first looks
at the picture and writes what stands where from the new camera position. The view is on hold until
that is done, then goes to a pod. If the model can't answer, the view is made with general words
instead. Remake a view with a note if the camera still didn't move.

For a creature, the character prompt tells the Director to lead with the style and the
features no real animal has together, and never to rely on an animal name, because the picture
model falls back on the nearest real animal it knows ("wolf-like beast" comes out as a dog).
Attach a sketch to the chat if you have one. These are changes to the built-in prompts: if you
saved your own version of a builder prompt under **Prompts**, compare it with the new built-in.

The builder also writes the character's description field by field (identity, face, body,
hair, outfit, footwear, headwear, style). It is saved as the asset's notes, and the Director
sees a short form of it next to the exact words. To set up a pod for these workflows, see
[Picture workflows on a pod](#picture-workflows-on-a-pod).

### Picture workflows on a pod

The built-in character, scene and prop workflows (a look from text, then views from the
accepted look) use only core ComfyUI nodes. They were sized for an RTX 5090 (32 GB).

#### MiniMax H3 Image (the default)

Needs ComfyUI 0.45 or later. Put these files on the pod (22 GB, plus the text encoder if your H3
video workflow doesn't already use it):

| File                                               | Folder under `ComfyUI/models/` | Source                     |
| -------------------------------------------------- | ------------------------------ | -------------------------- |
| `minimax_h3_image_pruned_int8_convrot.safetensors` | `diffusion_models`             | Comfy-Org/MiniMax-H3-Image |
| `minimax_h3_image_vae_fp16.safetensors`            | `vae`                          | Comfy-Org/MiniMax-H3-Image |
| `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors`     | `text_encoders`                | Comfy-Org/MiniMax-H3-Image |

Pictures are made at the sizes MiniMax recommends, about 16 megapixels each: 3552x4736 for a
character look and Face, 5472x3072 for places and the turnaround, 6272x2688 for the Bust and Full
sheets, 4096x4096 for props. Expect
PNG files of tens of megabytes. To go smaller, duplicate the workflow and lower the width and height on its
**MiniMax H3 Image Conditioning** nodes (multiples of 32, 4 megapixels or more). In the turnaround
workflow, also set the crop to the left third of the Bust sheet. Leave the 6 steps and CFG 1 alone;
the model is built for them.

The first time the studio starts with these workflows, characters, scenes and props that used the built-in
Qwen workflows by default move to H3 Image. To go back, choose the Qwen ones in **Settings**; your
choice is kept.

Optional, for futuristic designs: the **… + DC Sci-Fi LoRA** character, scene and prop workflows load
the [DC Sci-Fi LoRA](https://civitai.com/models/2976222/dc-sci-fi?modelVersionId=3526053) by dkpc69 at strength 1
and put its trigger word, `DCSC1F1`, in front of the prompt. `pod/get-sci-fi-lora.sh` downloads it to a pod;
by hand, save it in `loras` as `dc-sci-fi-h3-image.safetensors`. Then choose those workflows in **Settings**,
for one project or for all. Views are still made with the usual views workflows, from the picture you
accept. For a lighter touch, duplicate the workflow and lower the LoRA's strength. It comes under
the H3 Image license below.

H3 Image has its own license, the MiniMax-H3-Image Community License. It allows commercial use, but
asks for written authorization above 1 million USD of yearly revenue, and it excludes the United
States, the European Union, the United Kingdom and South Korea, both for running the model and for
using its pictures there. Someone in those places needs a license from MiniMax directly.

#### Qwen (optional)

Only needed if you choose the Qwen workflows in **Settings**. Put these files on the pod:

| File                                                          | Folder under `ComfyUI/models/` | Source                                  | License    |
| ------------------------------------------------------------- | ------------------------------ | --------------------------------------- | ---------- |
| `qwen_image_2512_fp8_e4m3fn.safetensors`                      | `diffusion_models`             | Comfy-Org/Qwen-Image_ComfyUI            | Apache 2.0 |
| `qwen_image_edit_2511_fp8mixed.safetensors`                   | `diffusion_models`             | Comfy-Org/Qwen-Image-Edit_ComfyUI       | Apache 2.0 |
| `Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors`      | `loras`                        | lightx2v/Qwen-Image-2512-Lightning      | Apache 2.0 |
| `Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors` | `loras`                        | lightx2v/Qwen-Image-Edit-2511-Lightning | Apache 2.0 |
| `qwen_2.5_vl_7b_fp8_scaled.safetensors`                       | `text_encoders`                | Comfy-Org/Qwen-Image_ComfyUI            | Apache 2.0 |
| `qwen_image_vae.safetensors`                                  | `vae`                          | Comfy-Org/Qwen-Image_ComfyUI            | Apache 2.0 |

Optional, for the **… + Multiple-Angles LoRA** scene and prop views workflows: put
`qwen-image-edit-2511-multiple-angles-lora.safetensors` (from
`fal/Qwen-Image-Edit-2511-Multiple-Angles-LoRA` on Hugging Face, Apache 2.0) in `loras`, then
choose that workflow as the default **Scene views** or **Prop views** in Settings. The LoRA
was trained on 96 camera positions, so it moves the camera more reliably than the plain edit
model. When the views workflow loads it, the builder adds the LoRA's own camera words
(`<sks> back view eye-level shot wide shot`) in front of each view's prompt.

All of the Qwen files allow commercial use, so pictures made with them can go into videos you publish
and monetise. Video itself is rendered by your shot workflow (MiniMax H3), under its own
license; the ⓘ next to Shot video in **Workflows** and **Settings** says so. ComfyUI is GPL-3.0; it runs on your pod and the studio only talks to it over HTTP.

If your pod has the edit model under another file name (some repacks name the fp8 file
differently), **Check** on the pod lists it as missing. Duplicate the workflow on
**Workflows** and point it at your file, or rename the file on the pod.

Jobs wait until a pod has what they need. Waiting jobs are grouped by the model files they
load, and a pod works through one group before switching models. `GET /api/queue/groups` lists
the groups, how many jobs each has, and which pods can take them, so you know which models to
put on the next pod you start.

### Music workflow on a pod

**Library → Make music** asks the built-in music workflow for one to four takes of a track:
a name, a style (genre, mood, instruments, tempo), optional lyrics with `[Verse]` and
`[Chorus]` tags (leave them empty for an instrumental) and a length from 15 seconds to 3
minutes. Each take runs as its own job, shows on **Render → Queue** under Music, and lands in
the Library as a Music item you can play, with its style and lyrics in the notes. If a project
is open, the tracks are brought into it too. Music stays out of shots: it goes under the final
cut.

The workflow uses ACE-Step 1.5 XL Turbo (8 steps, MIT licence) and only core ComfyUI nodes, so
ComfyUI must be from January 2026 or later. Put these files on the pod (about 18.5 GB):

| File                                     | Folder under `ComfyUI/models/` | Source                               | License |
| ---------------------------------------- | ------------------------------ | ------------------------------------ | ------- |
| `acestep_v1.5_xl_turbo_bf16.safetensors` | `diffusion_models`             | Comfy-Org/ace_step_1.5_ComfyUI_files | MIT     |
| `qwen_0.6b_ace15.safetensors`            | `text_encoders`                | Comfy-Org/ace_step_1.5_ComfyUI_files | MIT     |
| `qwen_4b_ace15.safetensors`              | `text_encoders`                | Comfy-Org/ace_step_1.5_ComfyUI_files | MIT     |
| `ace_1.5_vae.safetensors`                | `vae`                          | Comfy-Org/ace_step_1.5_ComfyUI_files | MIT     |

All four are under `split_files/` in that Hugging Face repo. The built-in sets BPM 90, 4/4 and
C major in its text encoder node; the style text still steers the feel. Duplicate it on
**Workflows** to change those, or to save FLAC instead of 320k MP3.

Sound effects, room tone and dialogue need no separate model: MiniMax H3 renders them with each
shot, from the shot prompt. H3 audio needs about 12 or more steps; a 4-step Turbo LoRA is weak
on audio.

#### Keeping models loaded

Loading a model from the network volume takes far longer than a render, so the studio keeps
each pod on the models it has loaded:

- A pod keeps taking jobs that use the models it has. It moves to another model set only once
  its current jobs have finished and no waiting job needs its models, so one pod never swaps
  between two sets. With several pods, each keeps its own set.
- The studio never tells ComfyUI to free memory or unload models.
- **Check** on a pod reads ComfyUI's start-up flags and lists any that unload models
  (`--disable-smart-memory`, `--lowvram`, `--novram`, `--cache-none`, `--cpu`). Remove them
  from the pod's ComfyUI start command. ComfyUI's default (smart memory) is right for a 5090.
- Qwen-Image 2512 and Edit 2511 are about 20 GB each, so both don't fit in 32 GB of VRAM at
  once. The set not in use waits in system RAM, so a pod with 64 GB of RAM or more switches
  without reading the files from disk again. Check warns below 48 GB.

With H3 Image, options and views use the same models, so building assets swaps nothing. Building
with the Qwen workflows swaps by nature: the two options use
Qwen-Image 2512, the views use Edit 2511, and the next asset's options go back to 2512. **Render → Queue** marks each job that
had to load other models first ("loaded its models first"). Those are the slow ones; the jobs
after them on the same models should take well under a minute on a 5090. If the marked jobs
take several minutes:

- The models are being read again from the network volume (`/workspace-global` on RunPod is
  network storage and much slower than the pod's own disk). Copy the six Qwen files to the
  pod's own disk and list that folder first in `extra_model_paths.yaml`, so ComfyUI finds them
  there.
- With 64 GB of RAM or more, start ComfyUI with `--high-ram` so it keeps the set not in use in
  RAM instead of dropping it.
- If every job stays slow after one switch, not just the first, that is a known ComfyUI dynamic
  VRAM issue (Comfy-Org/ComfyUI#14276): restart ComfyUI, or start it with
  `--disable-dynamic-vram`.

### Change the system prompts

**Prompts** lists every model job with the text it starts from. Edit it with the variables
shown, preview it filled with a real shot, and save it as a new version for every project or
only the open one. **Reset to built-in** goes back; old versions stay in the list.
When the built-in changes after you saved your own version, **Prompts** shows a count in the top bar
and puts the two side by side, so you can switch to the built-in or keep yours.

A Director chat keeps its instructions exactly as they were when it started, because the model
provider charges far less for text it has just read. Shots and assets that change later reach the
Director as short `[Studio update]` parts of the chat, which you can see in debug mode. A new story,
look or Director prompt, **Start fresh**, and a shortened chat all write the instructions again.

## Keeping your work safe

**Problems.** When something goes wrong in the background (a render fails, runs too long or is
lost with its pod, a pod stops answering, a cloud model call fails, a backup fails), an alert
pops up in the corner and the bell in the top bar counts it. Click the bell for the list, with a
link to the screen that deals with each one.

**Issue log.** Everything that goes wrong is also kept for 90 days in the studio's database: those
problems, renders the checks refused and why, requests that failed, and screens that broke.
Repeats on one day are counted together, and clearing the bell leaves the log alone. A pod that
stops or restarts is marked as known (`pod_away`). Read it at `GET /api/issues`
(`?hide_known=true`, `?since=<time>`).

**Self-repair.** A saved prompt is fitted to its shot every time it is used. If you change a
shot's length or frame shape, rename an asset, or reorder, add or remove pictures, the opening
line is written again, `<Subject N>` tags follow their asset to its new slot, and exact words come
from the library. The words you or the model wrote stay as they are. What this can't settle (a prompt in
the older layout, or one about an asset that is off the shot) is refused when you render, and
**Takes and prompt** writes a new prompt for you to save or discard. Repairs that reach a render
are in the issue log as `prompt_repaired`.

**Time limits.** A render that runs longer than the limit in **Settings → Time limits and
backups** (60 minutes to start with) is stopped on its pod and marked failed. Uploads to a pod
may take 5 minutes, downloads 10, and a cloud model request 10 (retried twice if the
connection drops or the model is overloaded).

**Backups.** The database is copied into `backups` inside `DATA_DIR` every 6 hours (right at start-up
if the last one is older than that), and whenever you click **Back up now**; the newest 10 are kept. A copy is
also made before an update changes the database. Pictures and clips are in `blobs` beside it and
are only deleted when you clean up under **Settings → Disk space**, so copy the whole data folder if
you want an off-machine backup. To put a
backup back, stop the studio, then:

```bash
pnpm --filter @studio/api restore                # list the backups
pnpm --filter @studio/api restore <backup name>  # restore one; the current database is kept as a backup first
```

**Logs.** Everything the studio logs also goes to a file per day in `logs` inside `DATA_DIR`
(kept 14 days). Keys, passwords and sign-in headers are never written. If a screen says
"Something went wrong in the studio. The log has the details under req-…", search the log for
that reference. A screen that breaks shows **Try again** and **Copy the details** instead of a
blank page.

## Troubleshooting

| You see                                       | Try                                                                                    |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Password not in .env`                        | The variable name on the pod doesn't exist in `.env`, or the studio wasn't restarted   |
| `Password refused`                            | The value in `.env` is wrong, or the pod uses a different sign-in (token vs user name) |
| `Not answering`                               | The pod is stopped or still starting. It rejoins by itself once it answers             |
| A render waits with `No pod has everything …` | Install the missing nodes or models on a pod, then click **Check** on that pod         |
| "This is a ComfyUI save file"                 | Export the workflow again with **Export (API)**                                        |
| Port 8790 in use                              | Set another `PORT` in `.env`                                                           |
| Blank page after `pnpm start`                 | Run `pnpm build` first; the API serves the built web app                               |
| `ANTHROPIC_API_KEY is not set`                | Add the key to `.env` and restart, or clear the key name to use `ant auth login`       |
| `The API key was refused`                     | The key is wrong or revoked. Make a new one in the Anthropic Console (or OpenRouter)   |
| `Choose a default … workflow`                 | Set the Character, Scene or Prop default in **Settings → Workflow defaults**           |
| `Rendered for more than 60 minutes`           | Raise the render time limit in **Settings**, or check the pod for a stuck node         |
| A strip says the studio isn't answering       | The API stopped. Start it again; renders on pods carry on and are picked up            |

## Checks

```bash
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test
```

## Secrets

Pod passwords and API keys live only in `.env`. A pod is registered with the **name** of its
password variable (for example `POD_1_PASSWORD`); the value is read when needed and is never
stored in the database or returned by the API.
