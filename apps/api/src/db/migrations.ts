/**
 * Schema migrations, applied in order at startup. `PRAGMA user_version` records how many
 * have run. Never edit a migration that has shipped; add a new one.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    story TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL DEFAULT '',
    frame_shape TEXT NOT NULL DEFAULT '16:9',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE shots (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    part TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    duration_s REAL NOT NULL DEFAULT 5,
    status TEXT NOT NULL DEFAULT 'draft',
    prompt_sections TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX shots_project ON shots(project_id, position);
  CREATE TABLE blobs (
    sha256 TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    exact_words TEXT NOT NULL DEFAULT '',
    current_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE asset_versions (
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    filename TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (asset_id, version)
  );
  CREATE INDEX asset_versions_sha ON asset_versions(sha256);
  CREATE TABLE project_assets (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    PRIMARY KEY (project_id, asset_id)
  );
  CREATE TABLE shot_refs (
    shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    asset_id TEXT NOT NULL REFERENCES assets(id),
    role TEXT NOT NULL,
    PRIMARY KEY (shot_id, position)
  );
  CREATE INDEX shot_refs_asset ON shot_refs(asset_id);
  CREATE TABLE idempotency (
    key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE pods (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    auth TEXT NOT NULL DEFAULT 'basic',
    username TEXT NOT NULL DEFAULT '',
    password_env TEXT NOT NULL DEFAULT '',
    max_concurrent INTEGER NOT NULL DEFAULT 1,
    hourly_rate REAL,
    state TEXT NOT NULL DEFAULT 'unknown',
    last_error TEXT,
    last_checked_at TEXT,
    gpu TEXT,
    checks TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    family TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    purpose TEXT NOT NULL,
    source TEXT NOT NULL,
    filename TEXT NOT NULL,
    graph TEXT NOT NULL,
    mapping TEXT NOT NULL,
    from_family TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (family, version)
  );
  CREATE TABLE workflow_defaults (
    scope TEXT NOT NULL,
    purpose TEXT NOT NULL,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    PRIMARY KEY (scope, purpose)
  );
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT REFERENCES shots(id) ON DELETE SET NULL,
    workflow_id TEXT NOT NULL REFERENCES workflows(id),
    pod_id TEXT REFERENCES pods(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    seed INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    frames INTEGER,
    prompt TEXT NOT NULL,
    inputs TEXT NOT NULL,
    comfy_prompt_id TEXT,
    error TEXT,
    outputs TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX jobs_status ON jobs(status, created_at);
  CREATE INDEX jobs_shot ON jobs(shot_id);
  `,
  `
  ALTER TABLE workflows ADD COLUMN live INTEGER NOT NULL DEFAULT 0;
  UPDATE workflows SET live = 1 WHERE id IN (
    SELECT w.id FROM workflows w WHERE w.version = (SELECT max(version) FROM workflows x WHERE x.family = w.family)
  );
  `,
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE prompt_versions (
    purpose TEXT NOT NULL,
    version INTEGER NOT NULL,
    scope TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (purpose, version)
  );
  CREATE TABLE prompt_active (
    purpose TEXT NOT NULL,
    scope TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (purpose, scope)
  );
  CREATE TABLE llm_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    purpose TEXT NOT NULL,
    prompt_version INTEGER NOT NULL,
    model TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT REFERENCES shots(id) ON DELETE SET NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX llm_calls_project ON llm_calls(project_id);
  CREATE INDEX llm_calls_prompt ON llm_calls(purpose, prompt_version);
  `,
  `
  CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    shot_id TEXT REFERENCES shots(id) ON DELETE SET NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX chat_messages_project ON chat_messages(project_id, id);
  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    before TEXT NOT NULL,
    after TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reported INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX proposals_project ON proposals(project_id, status);
  `,
  `
  ALTER TABLE asset_versions ADD COLUMN views TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE asset_builds (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    exact_words TEXT NOT NULL DEFAULT '',
    edit_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    messages TEXT NOT NULL DEFAULT '[]',
    log TEXT NOT NULL DEFAULT '[]',
    rounds TEXT NOT NULL DEFAULT '[]',
    look TEXT,
    views TEXT NOT NULL DEFAULT '[]',
    saved_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE pods ADD COLUMN down_since TEXT;
  ALTER TABLE jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN render_started_at TEXT;
  ALTER TABLE jobs ADD COLUMN pinned_pod_id TEXT REFERENCES pods(id) ON DELETE SET NULL;
  ALTER TABLE jobs ADD COLUMN avoid_pod_id TEXT REFERENCES pods(id) ON DELETE SET NULL;
  CREATE TABLE pod_files (
    pod_id TEXT NOT NULL REFERENCES pods(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    name TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    PRIMARY KEY (pod_id, sha256)
  );
  `,
  `
  CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    sent_at TEXT,
    stopped_at TEXT
  );
  CREATE INDEX batches_project ON batches(project_id, number);
  ALTER TABLE jobs ADD COLUMN batch_id TEXT REFERENCES batches(id) ON DELETE SET NULL;
  ALTER TABLE shots ADD COLUMN cut_job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL;
  `,
  `
  CREATE TABLE problems (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    job_id TEXT,
    pod_id TEXT,
    project_id TEXT,
    shot_id TEXT,
    seen_at TEXT
  );
  CREATE INDEX problems_at ON problems(at);
  `,
  `
  ALTER TABLE assets ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
  CREATE TABLE llm_debug (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    purpose TEXT NOT NULL,
    prompt_version INTEGER NOT NULL,
    model TEXT NOT NULL,
    project_id TEXT,
    turn_id TEXT,
    build_id TEXT,
    system TEXT NOT NULL,
    messages TEXT NOT NULL,
    tools TEXT NOT NULL DEFAULT '[]',
    output TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX llm_debug_turn ON llm_debug(turn_id);
  CREATE INDEX llm_debug_build ON llm_debug(build_id);
  `,
  `
  CREATE TABLE conversation_marks (
    key TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    starred INTEGER NOT NULL DEFAULT 0,
    tags TEXT NOT NULL DEFAULT '[]',
    archived INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE pods ADD COLUMN memory TEXT;
  `,
  `
  ALTER TABLE jobs ADD COLUMN models_switched INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE asset_builds ADD COLUMN hold_views INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE asset_builds ADD COLUMN edit_from_current INTEGER NOT NULL DEFAULT 1;
  `,
  `
  ALTER TABLE jobs ADD COLUMN sent_graph TEXT;
  `,
  `
  ALTER TABLE jobs ADD COLUMN clip_check TEXT;
  `,
  `
  ALTER TABLE shots ADD COLUMN staging TEXT;
  ALTER TABLE asset_versions ADD COLUMN shows TEXT;
  `,
  // Plans saved while the model was busy never compared the places, so they are made again.
  `
  UPDATE shots SET staging = NULL WHERE staging IS NOT NULL AND json_extract(staging, '$.places') IS NULL;
  `,
  // Each shot has its own Director chat. Talk from before this stays in Whole film (null).
  `
  ALTER TABLE chat_messages ADD COLUMN chat_shot_id TEXT REFERENCES shots(id) ON DELETE CASCADE;
  CREATE INDEX chat_messages_chat ON chat_messages(project_id, chat_shot_id, id);
  `,
  // Everything that goes wrong, one row per issue per day. Clearing problems leaves it alone.
  `
  CREATE TABLE issues (
    day TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    code TEXT,
    message TEXT NOT NULL,
    known TEXT,
    count INTEGER NOT NULL DEFAULT 1,
    first_at TEXT NOT NULL,
    last_at TEXT NOT NULL,
    project_id TEXT,
    shot_id TEXT,
    job_id TEXT,
    pod_id TEXT,
    detail TEXT,
    PRIMARY KEY (day, fingerprint)
  );
  CREATE INDEX issues_last ON issues(last_at);
  `,
  // The film: trims and clip lengths on takes, and a record of every take that outlives it.
  // Triggers keep the record, so no way of finishing or deleting a take can miss it.
  `
  ALTER TABLE jobs ADD COLUMN clip_s REAL;
  ALTER TABLE jobs ADD COLUMN trim_start_s REAL NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN trim_end_s REAL NOT NULL DEFAULT 0;
  CREATE TABLE take_log (
    job_id TEXT PRIMARY KEY,
    project_id TEXT,
    shot_id TEXT,
    shot_title TEXT NOT NULL DEFAULT '',
    made_at TEXT NOT NULL,
    gpu_seconds REAL,
    chosen_at TEXT,
    deleted_at TEXT,
    reason TEXT
  );
  CREATE INDEX take_log_project ON take_log(project_id);
  INSERT INTO take_log (job_id, project_id, shot_id, shot_title, made_at, gpu_seconds, chosen_at)
  SELECT j.id, j.project_id, j.shot_id, s.title, COALESCE(j.finished_at, j.created_at),
    (julianday(j.finished_at) - julianday(j.started_at)) * 86400,
    CASE WHEN s.cut_job_id = j.id THEN s.updated_at END
  FROM jobs j JOIN shots s ON s.id = j.shot_id
  WHERE j.kind = 'shot_video' AND j.status = 'succeeded';
  CREATE TRIGGER take_made AFTER UPDATE OF status ON jobs
  WHEN NEW.status = 'succeeded' AND OLD.status <> 'succeeded'
    AND NEW.kind = 'shot_video' AND NEW.shot_id IS NOT NULL
  BEGIN
    INSERT OR IGNORE INTO take_log (job_id, project_id, shot_id, shot_title, made_at, gpu_seconds)
    VALUES (NEW.id, NEW.project_id, NEW.shot_id,
      COALESCE((SELECT title FROM shots WHERE id = NEW.shot_id), ''),
      COALESCE(NEW.finished_at, NEW.created_at),
      (julianday(NEW.finished_at) - julianday(NEW.started_at)) * 86400);
  END;
  CREATE TRIGGER take_deleted AFTER DELETE ON jobs WHEN OLD.kind = 'shot_video'
  BEGIN
    UPDATE take_log SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE job_id = OLD.id;
  END;
  `,
  // Films saved as one MP4. `pieces` is the film as it was when the export was asked for.
  `
  CREATE TABLE exports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    frame_shape TEXT NOT NULL,
    pieces TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    progress REAL NOT NULL DEFAULT 0,
    bytes INTEGER,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX exports_project ON exports(project_id, created_at);
  `,
  // Shots joined as one take, and the take data they are joined with.
  `
  ALTER TABLE shots ADD COLUMN join_prev TEXT;
  ALTER TABLE jobs ADD COLUMN take_data TEXT;
  `,
  // What a project calls a library asset, first name first. Empty: its library name.
  `
  ALTER TABLE project_assets ADD COLUMN names TEXT NOT NULL DEFAULT '[]';
  `,
  // Which built-in text a saved prompt was last compared with. NULL: saved before this was kept.
  `
  ALTER TABLE prompt_versions ADD COLUMN builtin_hash TEXT;
  `,
  // Joined shots that keep the look of the first take in their chain.
  `
  ALTER TABLE shots ADD COLUMN hold_look INTEGER NOT NULL DEFAULT 0;
  `,
  // Blockouts: a shot played with plain shapes, and the one that guides the shot's renders.
  `
  CREATE TABLE blockouts (
    id TEXT PRIMARY KEY,
    shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    request TEXT NOT NULL,
    from_number INTEGER,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    error TEXT,
    scene TEXT,
    info TEXT,
    duration_s REAL NOT NULL,
    lead_s REAL NOT NULL DEFAULT 0,
    frames INTEGER,
    frame_shape TEXT NOT NULL,
    color_sha TEXT,
    depth_sha TEXT,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX blockouts_shot ON blockouts(shot_id, number);
  ALTER TABLE shots ADD COLUMN guide TEXT;
  `,
  // Storyboards: moments of a shot drawn one by one, and the one its prompt and renders follow.
  `
  CREATE TABLE storyboards (
    id TEXT PRIMARY KEY,
    shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    request TEXT NOT NULL,
    panels TEXT NOT NULL,
    sheet TEXT,
    drawn_for TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX storyboards_shot ON storyboards(shot_id, number);
  ALTER TABLE shots ADD COLUMN storyboard TEXT;
  `,
  // Kept so a studio that ran a test version with a change here stays in step.
  `SELECT 1;`,
  // The chat where a shot's storyboard is planned and drawn, panel by panel.
  `
  CREATE TABLE storyboard_chats (
    id TEXT PRIMARY KEY,
    shot_id TEXT NOT NULL UNIQUE REFERENCES shots(id) ON DELETE CASCADE,
    messages TEXT NOT NULL,
    log TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  DELETE FROM assets WHERE kind = 'storyboard';
  `,
  // Scene cards and shot cards, and which cards a saved prompt was written from.
  `
  CREATE TABLE scene_cards (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    part TEXT NOT NULL,
    card TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, part)
  );
  ALTER TABLE shots ADD COLUMN card TEXT;
  ALTER TABLE shots ADD COLUMN prompt_cards TEXT;
  `,
  // Imports being reviewed. Disk clean up reads this table, so their files stay.
  `
  CREATE TABLE imports (
    id TEXT PRIMARY KEY,
    draft TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // Words and the cover's name belong to a version, and a character can have a voice.
  `
  ALTER TABLE asset_versions ADD COLUMN cover TEXT NOT NULL DEFAULT '';
  ALTER TABLE asset_versions ADD COLUMN exact_words TEXT NOT NULL DEFAULT '';
  ALTER TABLE asset_versions ADD COLUMN front_sha256 TEXT;
  UPDATE asset_versions SET exact_words =
    (SELECT a.exact_words FROM assets a WHERE a.id = asset_versions.asset_id);
  ALTER TABLE assets DROP COLUMN exact_words;
  ALTER TABLE assets ADD COLUMN voice_id TEXT REFERENCES assets(id) ON DELETE SET NULL;
  `,
  // Which joins and neighbours a shot card was written for.
  `ALTER TABLE shots ADD COLUMN card_fit TEXT;`,
  // Projects that were put away.
  `ALTER TABLE projects ADD COLUMN archived_at TEXT;`,
  // Clips with timed cuts inside. Shots already written for the Combat LoRA become action shots,
  // and a workflow that loads it renders them.
  `
  ALTER TABLE projects ADD COLUMN pattern TEXT NOT NULL DEFAULT 'takes';
  ALTER TABLE shots ADD COLUMN style TEXT NOT NULL DEFAULT 'take';
  UPDATE shots SET style = 'action' WHERE prompt_sections LIKE '%prfight2%';
  INSERT OR IGNORE INTO workflow_defaults (scope, purpose, workflow_id)
    SELECT 'global', 'shot_action', id FROM workflows
    WHERE purpose = 'shot_video' AND live = 1 AND graph LIKE '%Combat%.safetensors%'
    ORDER BY created_at DESC LIMIT 1;
  `,
  // Reference pictures of an asset build.
  `ALTER TABLE asset_builds ADD COLUMN refs TEXT NOT NULL DEFAULT '[]';`,
  // Pictures added to a finished asset, and which picture a shot uses.
  `
  ALTER TABLE asset_builds ADD COLUMN view_name TEXT;
  ALTER TABLE shot_refs ADD COLUMN picture TEXT NOT NULL DEFAULT '';
  `,
  // Bigger copies of takes, and exports in full HD.
  `
  ALTER TABLE jobs ADD COLUMN upscale_of TEXT REFERENCES jobs(id) ON DELETE CASCADE;
  CREATE INDEX jobs_upscale_of ON jobs(upscale_of);
  ALTER TABLE exports ADD COLUMN hd INTEGER NOT NULL DEFAULT 0;
  `,
  // Which picture of a character every shot of a scene uses. No picture yet: the story dresses
  // them in something their picture doesn't show, and the filmmaker has to choose.
  `
  CREATE TABLE scene_looks (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    part TEXT NOT NULL,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    picture TEXT,
    story TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_id, part, asset_id)
  );
  `,
  // Views are made when asked for. Ones lined up without being asked leave the builds that still
  // wait for a look; views with a note or their own camera words stay.
  `
  CREATE TEMP TABLE unasked AS
    SELECT b.id AS build_id, v.key AS at, json_extract(v.value, '$.job_id') AS job_id
    FROM asset_builds b, json_each(b.views) v
    WHERE b.saved_asset_id IS NULL AND (b.look IS NULL OR b.look = 'null') AND b.hold_views = 1
      AND COALESCE(json_extract(v.value, '$.ask'), '') = ''
      AND COALESCE(json_extract(v.value, '$.note'), '') = ''
      AND (b.kind <> 'character' OR json_extract(v.value, '$.name') = 'Full sheet');
  DELETE FROM jobs WHERE status = 'held' AND id IN (SELECT job_id FROM unasked);
  UPDATE asset_builds SET views = (
    SELECT COALESCE(json_group_array(json(v.value)), '[]') FROM json_each(asset_builds.views) v
    WHERE NOT EXISTS (SELECT 1 FROM unasked u WHERE u.build_id = asset_builds.id AND u.at = v.key)
  ) WHERE id IN (SELECT build_id FROM unasked);
  DROP TABLE unasked;
  UPDATE asset_builds SET hold_views = 0 WHERE saved_asset_id IS NULL;
  `,
  // Two options for a look instead of four. Third and fourth ones that no pod has started leave the
  // builds that aren't saved yet.
  `
  CREATE TEMP TABLE spare AS
    SELECT b.id AS build_id, r.key AS round, j.value AS job_id
    FROM asset_builds b, json_each(b.rounds) r, json_each(r.value, '$.job_ids') j
    WHERE b.saved_asset_id IS NULL AND j.key >= 2
      AND j.value IN (SELECT id FROM jobs WHERE status = 'queued');
  DELETE FROM jobs WHERE id IN (SELECT job_id FROM spare);
  UPDATE asset_builds SET rounds = (
    SELECT json_group_array(json_set(r.value, '$.job_ids', json((
      SELECT json_group_array(j.value) FROM json_each(r.value, '$.job_ids') j
      WHERE j.value NOT IN (SELECT job_id FROM spare)
    )))) FROM json_each(asset_builds.rounds) r
  ) WHERE id IN (SELECT build_id FROM spare);
  DROP TABLE spare;
  `,
  // Exports in 1440p too.
  `
  ALTER TABLE exports ADD COLUMN size TEXT NOT NULL DEFAULT 'usual';
  UPDATE exports SET size = 'hd' WHERE hd = 1;
  ALTER TABLE exports DROP COLUMN hd;
  `,
];
