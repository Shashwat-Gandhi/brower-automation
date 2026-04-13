# Atlas Browser Agent

This project is now structured as a general browser agent instead of a hard-coded demo flow.

## What changed

- The executor is now model-driven:
  - observes the current page
  - asks an OpenAI model for the next action
  - executes that action in Playwright
  - saves a screenshot and log entry after every step
- The console is now chat-oriented:
  - task transcript
  - live plan
  - latest screenshot
  - execution log
  - reply box for credentials, OTPs, or clarifications
- Human-in-the-loop controls are built in:
  - agent pauses and asks for missing information
  - manual takeover / resume
  - floating `Takeover` / `Resume` / `Cancel` bar inside the controlled page

## Architecture

- `src/server.ts`
  - Express API and static web UI
- `src/engine.ts`
  - browser session lifecycle and autonomous action loop
- `src/observer.ts`
  - page inspection and injected takeover overlay
- `src/llm.ts`
  - OpenAI planner/decision client
- `src/store.ts`
  - in-memory task state, chat transcript, plan, logs, checkpoints

## Config

Create `config.json` in the repo root:

```json
{
  "openai": {
    "apiKey": "YOUR_OPENAI_API_KEY",
    "model": "gpt-4.1-mini",
    "baseUrl": "https://api.openai.com/v1"
  },
  "browser": {
    "mode": "chrome",
    "headless": false,
    "slowMo": 250,
    "keepOpen": true,
    "userDataDir": ".chrome-agent-profile",
    "cdpUrl": "http://127.0.0.1:9222",
    "typingDelayMinMs": 45,
    "typingDelayMaxMs": 140,
    "actionDelayMinMs": 180,
    "actionDelayMaxMs": 700,
    "thinkDelayMinMs": 500,
    "thinkDelayMaxMs": 1600,
    "scrollStepMinPx": 280,
    "scrollStepMaxPx": 760,
    "maxActionRetries": 2
  }
}
```

You can also use:

- `OPENAI_API_KEY`
- `OPENAI_MODEL`
- `OPENAI_BASE_URL`
- `BROWSER_MODE=chromium|chrome|cdp`
- `HEADLESS=true|false`
- `SLOW_MO=250`
- `KEEP_BROWSER_OPEN=true|false`
- `BROWSER_USER_DATA_DIR=/path/to/profile`
- `BROWSER_CDP_URL=http://127.0.0.1:9222`
- `TYPING_DELAY_MIN_MS=45`
- `TYPING_DELAY_MAX_MS=140`
- `ACTION_DELAY_MIN_MS=180`
- `ACTION_DELAY_MAX_MS=700`
- `THINK_DELAY_MIN_MS=500`
- `THINK_DELAY_MAX_MS=1600`
- `SCROLL_STEP_MIN_PX=280`
- `SCROLL_STEP_MAX_PX=760`
- `MAX_ACTION_RETRIES=2`

## Interaction realism

Atlas now includes a configurable pacing layer intended for realistic, authorized browser testing:

- short think time before each model-chosen action
- mouse movement toward a target before clicking
- key-by-key typing instead of instant field fill
- variable scroll chunk sizes with pauses between them
- bounded retries with short backoff if an action fails

This improves realism and reduces brittle behavior, but it is not a stealth layer or anti-bot bypass system.

## Browser modes

- `chrome`
  - Recommended default.
  - Launches installed Google Chrome with a dedicated automation profile.
  - Visible window, safer than reusing your personal profile, and closer to the Manus-style experience.
- `cdp`
  - Attaches to an already-running Chrome started with remote debugging enabled.
  - This is the closest mode to the "using debugger on this tab" behavior.
  - Atlas can also start a task from one of the tabs already open in that Chrome session.
  - Start Chrome manually with a debugging port, for example:

```bash
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/atlas-debug-profile
```

- `chromium`
  - Uses Playwright's bundled Chromium.
  - Most isolated and reproducible, but less like your normal Chrome workflow.

## Run

```bash
npm install
npm run setup:browsers
npm run dev
```

Open `http://localhost:8080`.

## API

- `GET /health`
- `GET /config`
- `POST /tasks`
  - `{ "goal": "Go to netflix.com and start a movie Interstellar" }`
  - or `{ "goal": "Apply on the first visible job", "startTabId": "0:3" }` to continue from an existing CDP tab
- `GET /browser/tabs`
- `GET /tasks`
- `GET /tasks/:taskId`
- `POST /tasks/:taskId/respond`
  - `{ "text": "my email is ..." }`
- `POST /tasks/:taskId/takeover/start`
- `POST /tasks/:taskId/takeover/end`
  - `{ "note": "I filled the missing fields" }`
- `POST /tasks/:taskId/cancel`

## Current limits

- State is still in-memory, so tasks do not survive a server restart.
- The quality of autonomy depends heavily on the model and the quality of the visible page state.
- File upload flows, persistent auth, browser video streaming, and Chrome tab groups are not implemented yet.
- High-risk actions are only lightly gated right now. You will likely want stronger approval policy before production use.
- In `cdp` mode, Atlas attaches to an existing debuggable Chrome session. It does not launch that Chrome process for you yet.
