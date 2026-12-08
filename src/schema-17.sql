CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    -- What the thread is about (see subjectKey)
    subject_key TEXT NOT NULL UNIQUE,
    repo TEXT NOT NULL,
    private_repo INTEGER CHECK (private_repo IN (0, 1)),
    kind TEXT NOT NULL,
    number INTEGER,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT CHECK (state IN ('open', 'draft', 'merged', 'closed', 'completed', 'not planned')),
    author TEXT,
    labels_json TEXT NOT NULL,
    size_json TEXT,
    body TEXT,
    body_html TEXT,
    comment_json TEXT,
    created_at TEXT
  ) STRICT;
CREATE TABLE sightings (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL REFERENCES threads (id),
    -- GitHub's id for the notification
    notification_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- When the poller first saw the notification
    polled_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    latest_comment_url TEXT,
    -- What sema found since the thread's previous sighting, judged from the
    -- items the thread page lists: 'activity' when someone other than the
    -- user has a new item, 'own' when only the user did anything new,
    -- 'changed' when nothing is new but a review thread was resolved, the
    -- text of an item or the opening post was edited, or an item is gone,
    -- 'same' when nothing the page lists differs, or null when sema couldn't
    -- judge the sighting (see foundSince)
    found TEXT CHECK (found IN ('activity', 'own', 'changed', 'same')),
    -- A pull request's head commit when its subject was fetched; null for
    -- anything else and when the subject couldn't be fetched
    head_sha TEXT,
    UNIQUE (notification_id, updated_at),
    UNIQUE (id, thread_id)
  ) STRICT;
CREATE INDEX sightings_thread ON sightings (thread_id, updated_at);
CREATE TRIGGER sightings_one_thread BEFORE INSERT ON sightings
  WHEN EXISTS (SELECT 1 FROM sightings
    WHERE notification_id = NEW.notification_id AND thread_id != NEW.thread_id)
  BEGIN SELECT RAISE(ABORT, 'A notification is in one thread'); END;
CREATE TABLE thread_state (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- The sighting a row shows and its time, and the newest sighting and its
    -- time, in time order. A row shows the newest sighting caused by someone
    -- else among those that add something (see addsNothing), so the shown
    -- sighting is older than the newest when the newest found only the
    -- user's own activity or adds nothing.
    shown_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    shown_at TEXT NOT NULL,
    newest_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    newest_at TEXT NOT NULL,
    -- The sighting that arrived last, which changes whenever one arrives
    arrived_sighting_id INTEGER NOT NULL REFERENCES sightings (id),
    -- The newest unresolved sighting, which the rules judge, or null when
    -- none is unresolved and the thread is out of the inbox
    judged_sighting_id INTEGER REFERENCES sightings (id),
    -- The last to arrive of the unresolved sightings caused by someone else,
    -- or of all of them when the user caused each. The row counts as opened
    -- once the page was opened at it or a later arrival.
    activity_sighting_id INTEGER REFERENCES sightings (id),
    inbox INTEGER NOT NULL GENERATED ALWAYS AS (judged_sighting_id IS NOT NULL) VIRTUAL,
    unsubscribed INTEGER NOT NULL CHECK (unsubscribed IN (0, 1)),
    -- Where the user last cleared the thread: the newest sighting that a done
    -- by the user or by a rule that clears for them covers, and its actor
    cleared_through TEXT,
    cleared_by TEXT CHECK (cleared_by IN ('user', 'own', 'merged'))
  ) STRICT;
CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    thread_id INTEGER NOT NULL,
    -- The sighting it was made for: its notification's newest when it was
    -- written
    sighting_id INTEGER NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('user', 'own', 'merged', 'unsubscribed', 'filter')),
    kind TEXT NOT NULL CHECK (kind IN ('done', 'unsubscribe')),
    -- For a rule's done, why it acted (a Why as JSON)
    why TEXT,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id),
    -- A rule only marks done, and says why; the user never has a why
    CHECK (iif(actor = 'user', why IS NULL, kind = 'done' AND why IS NOT NULL))
  ) STRICT;
CREATE INDEX actions_thread ON actions (thread_id);
CREATE TRIGGER actions_unchanged BEFORE UPDATE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never changed'); END;
CREATE TRIGGER actions_kept BEFORE DELETE ON actions
  BEGIN SELECT RAISE(ABORT, 'An action is never deleted'); END;
CREATE TABLE seen_items (
    thread_id INTEGER NOT NULL REFERENCES threads (id),
    item_key TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, item_key)
  ) STRICT;
CREATE TABLE thread_opens (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    sighting_id INTEGER NOT NULL,
    opened_at TEXT NOT NULL,
    FOREIGN KEY (sighting_id, thread_id) REFERENCES sightings (id, thread_id)
  ) STRICT;
CREATE TABLE timelines (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    updated_at TEXT NOT NULL,
    events_json TEXT NOT NULL
  ) STRICT;
CREATE TABLE pull_files (
    thread_id INTEGER PRIMARY KEY REFERENCES threads (id),
    -- The head commit as the sightings have it, null when they have none
    head_sha TEXT,
    -- The files (ChangedFile list as JSON) in GitHub's order, or null when
    -- GitHub gives no list
    files_json TEXT
  ) STRICT;
CREATE TABLE workflow_runs (
    id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    -- The workflow's name, such as 'CI'
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    branch TEXT,
    -- What started the run, such as 'pull_request' or 'push'
    event TEXT NOT NULL,
    -- The pull request in the repo that GitHub lists the run for, if any
    pull_number INTEGER,
    -- How it ended, such as 'success' or 'failure'
    conclusion TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
CREATE INDEX workflow_runs_pull ON workflow_runs (repo, pull_number);
CREATE INDEX workflow_runs_head ON workflow_runs (repo, head_sha);
CREATE INDEX workflow_runs_workflow ON workflow_runs (repo, name, branch, updated_at);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT;
