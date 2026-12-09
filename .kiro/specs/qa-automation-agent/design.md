# Design Document

## Overview

The QA Automation Agent is a locally-operated, single-process Node.js application that orchestrates an eight-step QA workflow: configuration collection → test case generation → Jira ticket creation → code-generation approval gate → Playwright code generation + test execution → GitHub push approval gate → Docker/Jenkins pipeline setup → live pipeline monitoring.

A React dashboard served at `localhost:3000` provides the sole user-facing interface. All workflow state is persisted in JSON files under `.kiro-state/`. The agent uses Ollama for local AI inference, eliminating any dependency on paid external AI APIs.

The system is designed for a single Windows-primary developer workstation running all components locally: the Node.js agent, the React dev server (or static build), Ollama, Docker Desktop, and Jenkins. No cloud services are required except the external Jira and GitHub APIs that the QA engineer's project already uses.

**Key design goals:**
- No paid AI API dependency — Ollama only.
- Credentials never leave the OS keychain or environment variables.
- Every destructive external write is gated by an explicit dashboard approval.
- Idempotent execution at every step — restarts never duplicate work.
- All test results flow exclusively through Allure.

---

## Architecture

### High-Level Component Architecture

```mermaid
graph TB
    subgraph "User Browser"
        UI[React Dashboard<br/>localhost:3000]
    end

    subgraph "Agent Process (Node.js)"
        API[Express HTTP + WebSocket Server<br/>localhost:3001]
        CORE[Workflow Engine<br/>State Machine]
        OLLAMA_C[Ollama Client]
        JIRA_C[Jira Client]
        GH_C[GitHub Client]
        JENKINS_C[Jenkins Client]
        CODEGEN[Code Generator]
        STATE[State Store<br/>JSON files]
        CRED[Credential Store<br/>keytar / env vars]
    end

    subgraph "Local Services"
        OLLAMA[Ollama Daemon<br/>localhost:11434]
        DOCKER[Docker Desktop]
    end

    subgraph "External Services"
        JIRA_API[Jira REST API]
        GH_API[GitHub REST API]
        JENKINS_API[Jenkins REST API]
    end

    UI <-->|HTTP REST + WebSocket| API
    API --> CORE
    CORE --> OLLAMA_C
    CORE --> JIRA_C
    CORE --> GH_C
    CORE --> JENKINS_C
    CORE --> CODEGEN
    CORE --> STATE
    CORE --> CRED
    OLLAMA_C --> OLLAMA
    CODEGEN --> OLLAMA
    JIRA_C --> JIRA_API
    GH_C --> GH_API
    JENKINS_C --> JENKINS_API
    DOCKER --> JENKINS_API
```

### Process Architecture

The agent runs as a single Node.js process. It hosts:
- An Express server on port 3001 (REST API + WebSocket upgrade endpoint).
- The Workflow Engine as an in-process finite state machine.
- All client sub-components as Node.js modules (no separate microservices).

The React dashboard is built with Vite and served either from the same Express server (production build in `dist/`) or from Vite's dev server on port 5173 with a proxy to 3001 during development.

### Communication Flow

```mermaid
sequenceDiagram
    participant UI as React Dashboard
    participant WS as WebSocket (3001)
    participant ENG as Workflow Engine
    participant EXT as External Services

    UI->>WS: Connect
    WS-->>UI: current_state snapshot
    ENG->>EXT: execute step
    EXT-->>ENG: result
    ENG->>WS: broadcast state_update event
    WS-->>UI: state_update (< 5s SLA)
    UI->>WS: approval_decision {gate, decision}
    WS->>ENG: unblock gate
```

---

## Components and Interfaces

### 1. Workflow Engine (Agent Core)

The central orchestrator. It drives a finite state machine (FSM) through the eight workflow phases and coordinates all sub-components.

**State machine phases:**

| Phase | ID | Description |
|---|---|---|
| Config Collection | `CONFIG` | Gather project settings one question at a time |
| Test Generation | `TEST_GEN` | Ollama-driven analysis and test case creation |
| Jira Ticket Creation | `JIRA` | Create one issue per test case, skip existing |
| Code Gen Gate | `GATE_CODEGEN` | Wait for dashboard approval |
| Code Generation | `CODEGEN` | Playwright TypeScript file generation + test run |
| GitHub Push Gate | `GATE_GITHUB` | Wait for dashboard approval |
| GitHub Push | `GITHUB` | Commit and push approved files |
| Jenkins Setup | `JENKINS` | Inspect host, generate pipeline, trigger initial build |
| Pipeline Monitor | `MONITOR` | Poll Jenkins, stream build status to dashboard |
| Completed | `DONE` | All steps finished, dashboard in review mode |

**FSM transitions:**

```mermaid
stateDiagram-v2
    [*] --> CONFIG : start (no state)
    CONFIG --> TEST_GEN : config saved
    TEST_GEN --> JIRA : cases generated
    JIRA --> GATE_CODEGEN : all tickets created
    GATE_CODEGEN --> CODEGEN : user approves
    GATE_CODEGEN --> TEST_GEN : user rejects (re-edit)
    CODEGEN --> GATE_GITHUB : code generated + tests run
    GATE_GITHUB --> GITHUB : user approves
    GATE_GITHUB --> CODEGEN : user rejects (re-generate)
    GITHUB --> JENKINS : push complete
    JENKINS --> MONITOR : pipeline triggered
    MONITOR --> DONE : build complete
    CONFIG --> CONFIG : load existing (startup resume)
```

**Public interface (TypeScript):**

```typescript
interface WorkflowEngine {
  start(): Promise<void>;
  getState(): WorkflowState;
  submitConfigAnswer(field: ConfigField, value: string): Promise<ValidationResult>;
  resolveApprovalGate(gate: GateId, decision: 'approve' | 'reject'): Promise<void>;
  retryStep(phase: PhaseId): Promise<void>;
  cancelStep(phase: PhaseId): Promise<void>;
}
```

### 2. Express + WebSocket Server

Hosts both the REST API and the WebSocket upgrade path on port 3001.

- REST routes handle configuration submission, approval decisions, and state queries.
- A single WebSocket namespace (`/ws`) pushes `state_update` events to all connected dashboard clients within 5 seconds of any state change.
- The React dashboard serves as a static build from `dist/` via Express `static` middleware, or proxies to Vite dev server during development.

### 3. Ollama Client

Wraps Ollama's REST API (`http://localhost:11434`) using native `fetch`.

**Key methods:**

```typescript
interface OllamaClient {
  checkHealth(): Promise<{ reachable: boolean; models: string[] }>;
  generateTestCases(context: TestGenContext): AsyncGenerator<TestCase>;
  generateCode(prompt: string, model: string): AsyncGenerator<string>;
}
```

Ollama exposes an OpenAI-compatible endpoint at `/v1/chat/completions` and its native `/api/generate` endpoint. The agent uses `/api/chat` with streaming NDJSON responses so progress can be relayed to the dashboard in real time.

### 4. Jira Client

Wraps the Jira REST API v3 using `fetch` with Basic Authentication (email + API token from Credential Store).

**Key methods:**

```typescript
interface JiraClient {
  detectIssueType(projectKey: string): Promise<string>; // 'Test' | 'Task'
  createIssue(testCase: TestCase, issueType: string): Promise<JiraIssue>;
  issueExists(testCaseId: string): Promise<boolean>;
}
```

Issue type auto-detection: GET `/rest/api/3/issuetype` for the project; prefer `Test` if present, otherwise fall back to `Task`.

### 5. GitHub Client

Wraps the GitHub REST API v4 and shells out to `git` CLI for local operations.

**Key methods:**

```typescript
interface GitHubClient {
  validateCredentials(): Promise<boolean>;
  scanForSecrets(files: string[]): Promise<SecretScanResult[]>;
  stageAndCommit(files: string[], message: string): Promise<string>; // returns commit SHA
  push(branch: string): Promise<void>;
}
```

Secret scanning runs before every `stageAndCommit` call. The scan uses regex patterns for common secret formats (Bearer tokens, base64-encoded credentials, API key patterns). If any match is found the commit is aborted and the finding is surfaced on the dashboard.

### 6. Jenkins Client

Wraps the Jenkins REST API using `fetch` with Basic Authentication (username + API token from Credential Store).

**Key methods:**

```typescript
interface JenkinsClient {
  detectInstallation(): Promise<JenkinsInstallation | null>;
  configureCredentials(creds: JenkinsCredentialConfig[]): Promise<void>;
  createPipelineJob(jobName: string, jenkinsfileContent: string): Promise<void>;
  triggerBuild(jobName: string): Promise<number>; // build number
  pollBuildStatus(jobName: string, buildNumber: number): Promise<BuildStatus>;
}
```

Polling interval is capped at 10 seconds. If the Jenkins API is unreachable for more than 60 seconds consecutively, the engine emits a `connectivity_warning` event to the dashboard and continues polling.

### 7. Code Generator

Uses the Ollama Client to produce Playwright TypeScript files. It constructs structured prompts that include the approved test cases, POM conventions, Allure annotation requirements, and directory layout expectations.

**Generated output layout:**

```
<project-root>/
  playwright.config.ts        # Allure-only reporter, screenshots/traces on failure
  .env.example                # Placeholder secrets, never real values
  pages/                      # Page Object classes
    BasePage.ts
    <PageName>Page.ts
  tests/                      # Test files, one per Test_Case group
    <feature>.spec.ts
  fixtures/                   # Custom Playwright fixtures
    index.ts
  utils/                      # Shared helpers (API client, date utils, etc.)
    index.ts
  test-data/                  # JSON/CSV data files for data-driven tests
    <feature>.json
  allure-results/             # Allure output directory (gitignored)
```

**Post-generation:** The agent runs `npx playwright test --reporter=allure-playwright` and captures stdout/stderr to extract pass/fail/skip counts. Each failure is categorized by pattern matching the error type against known Playwright error signatures.

### 8. State Store

Reads and writes JSON files under `.kiro-state/`. All writes are atomic: the agent writes to a `.tmp` file first, then `fs.rename`s it over the target.

```
.kiro-state/
  workflow.json       # Current FSM phase and step-level completion flags
  project-config.json # Non-secret project settings (Project_Config)
  test-cases.json     # Generated Test_Case records
  jira-map.json       # test-case-ID → Jira issue URL mapping
  code-gen.json       # Code generation status and file manifest
  github.json         # Push history (SHA, timestamp, branch)
  jenkins.json        # Job name, build numbers, status history
  activity-log.json   # Append-only event log with timestamps
  archive/
    <timestamp>/      # Previous project snapshots
```

### 9. Credential Store

Uses `keytar` (native Node.js bindings to the Windows Credential Vault, macOS Keychain, and Linux Secret Service) as the primary backend. Falls back to environment variables when `keytar` is unavailable (e.g., headless CI environment).

**Key methods:**

```typescript
interface CredentialStore {
  set(service: string, account: string, password: string): Promise<void>;
  get(service: string, account: string): Promise<string | null>;
  delete(service: string, account: string): Promise<void>;
  scan(text: string): string; // returns text with all stored secrets replaced by [REDACTED]
}
```

The `scan` method loads all stored credential values and replaces them in any string before it is written to logs, the activity history, or the dashboard.

---

## Data Models

### Project_Config

Stored in `.kiro-state/project-config.json`. Contains only non-secret settings.

```typescript
interface ProjectConfig {
  schemaVersion: 1;
  projectKey: string;           // e.g. "MYAPP"
  applicationUrl: string;       // e.g. "https://staging.myapp.com"
  requirementsSource: string;   // URL or local file path
  jiraProjectKey: string;
  jiraBaseUrl: string;          // e.g. "https://myorg.atlassian.net"
  githubRepositoryUrl: string;  // e.g. "https://github.com/org/repo"
  githubTargetBranch: string;   // e.g. "main"
  jenkinsBaseUrl: string;       // e.g. "http://localhost:8080"
  ollamaEndpoint: string;       // e.g. "http://localhost:11434"
  ollamaModel: string;          // e.g. "llama3.2"
  createdAt: string;            // ISO 8601
  updatedAt: string;
}
```

### WorkflowState

Stored in `.kiro-state/workflow.json`. Tracks the FSM position and per-step completion flags.

```typescript
type PhaseId =
  | 'CONFIG' | 'TEST_GEN' | 'JIRA'
  | 'GATE_CODEGEN' | 'CODEGEN'
  | 'GATE_GITHUB' | 'GITHUB'
  | 'JENKINS' | 'MONITOR' | 'DONE';

interface StepRecord {
  phase: PhaseId;
  status: 'pending' | 'running' | 'complete' | 'failed' | 'waiting_approval';
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

interface WorkflowState {
  schemaVersion: 1;
  currentPhase: PhaseId;
  steps: Record<PhaseId, StepRecord>;
  activeProjectKey: string;
}
```

### Test_Case

Stored in `.kiro-state/test-cases.json` as an array.

```typescript
type Priority = 'Critical' | 'High' | 'Medium' | 'Low';

interface TestStep {
  stepNumber: number;
  action: string;
  expectedResult: string;
}

interface TestCase {
  id: string;               // e.g. "MYAPP-TC-001" (project-key + TC + zero-padded integer)
  title: string;
  preconditions: string[];
  testData: Record<string, string>;
  steps: TestStep[];
  expectedResults: string;
  priority: Priority;
  requirementRef: string;   // e.g. "REQ-1.1"
  jiraIssueUrl?: string;    // populated after Jira step
  jiraIssueKey?: string;
}
```

### ApprovalGate

Stored inline in `WorkflowState.steps[phase]` for phases `GATE_CODEGEN` and `GATE_GITHUB`.

```typescript
type GateId = 'GATE_CODEGEN' | 'GATE_GITHUB';

interface ApprovalGate {
  gateId: GateId;
  prompt: string;
  status: 'pending' | 'approved' | 'rejected';
  resolvedAt?: string;
  resolvedBy: 'user';
  summaryItems: string[]; // list of items shown to user before they decide
}
```

### JiraMap

Stored in `.kiro-state/jira-map.json`.

```typescript
interface JiraMap {
  schemaVersion: 1;
  entries: Record<string, JiraMapEntry>; // keyed by test-case ID
}

interface JiraMapEntry {
  testCaseId: string;
  issueKey: string;
  issueUrl: string;
  createdAt: string;
}
```

### ActivityLogEntry

Appended to `.kiro-state/activity-log.json`.

```typescript
interface ActivityLogEntry {
  id: string;             // UUID v4
  timestamp: string;      // ISO 8601
  phase: PhaseId;
  action: string;         // human-readable, secrets redacted
  status: 'success' | 'failure' | 'info';
  detail?: string;        // additional context, secrets redacted
}
```

---

## Workflow State Machine

The FSM is implemented as an explicit transition table. Each transition validates the current phase before allowing a move, preventing accidental skips. On startup the engine reads `WorkflowState` from the State Store and resumes from `currentPhase`.

### Phase Detail: Config Collection

1. Load `project-config.json` if it exists; mark all answered fields as complete.
2. For each unanswered field, emit a `question` event to the dashboard and await a `config_answer` event.
3. Validate the answer against field-specific rules (URL format, non-empty string, etc.). Reject and re-ask if invalid.
4. When a credential field is answered, store it in Credential Store immediately without logging the value.
5. When all fields are answered, write `project-config.json` and transition to `TEST_GEN`.

### Phase Detail: Test Generation

1. Retrieve `applicationUrl` and `requirementsSource` from Project_Config.
2. Build a structured prompt instructing Ollama to generate test cases covering positive paths, negative paths, edge cases, boundary values, and equivalence partitions.
3. Stream the response and parse test cases as they arrive. Assign IDs using the scheme `{PROJECT_KEY}-TC-{NNN}` (zero-padded to three digits; extends to four when count ≥ 1000).
4. Write completed test cases to `test-cases.json` after the full response is received.
5. Transition to `JIRA`.

### Phase Detail: Jira Ticket Creation

1. Load `test-cases.json` and `jira-map.json`.
2. For each test case, skip if its ID already exists in `jira-map.json`.
3. Detect issue type (once per session) via GET `/rest/api/3/issuetype`.
4. POST each ticket. On success, immediately append the entry to `jira-map.json` (atomic write).
5. On API error for any ticket: log the error, continue remaining tickets, and collect failures for dashboard display.
6. After all tickets, transition to `GATE_CODEGEN`.

### Phase Detail: Approval Gates

Each gate:
1. Writes gate status `waiting_approval` to WorkflowState.
2. Broadcasts a `gate_pending` WebSocket event with the full summary payload.
3. Blocks FSM progression until a `approval_decision` event is received.
4. On approval: records decision + timestamp, advances FSM.
5. On rejection: returns FSM to the editing phase upstream.

### Phase Detail: Code Generation

1. Load approved test cases.
2. For each test case group (by page/feature), issue a code-generation prompt to Ollama.
3. Write generated files to the project workspace (outside `.kiro-state/`).
4. Verify all required directories exist (`pages/`, `tests/`, `fixtures/`, `utils/`, `test-data/`).
5. Run `npx playwright test --reporter=allure-playwright` and capture output.
6. Categorize failures: match error messages against known patterns (`TimeoutError` → "environment problem"; `AssertionError` → "automation script failure"; HTTP 4xx/5xx in app → "application bug").
7. Write results to `code-gen.json` and transition to `GATE_GITHUB`.

### Phase Detail: GitHub Push

1. Scan all staged files for secret patterns.
2. If secrets detected: abort, record the finding, return to `GATE_GITHUB` with error details.
3. Run `git add` (specific files only), `git commit -m "<message>"`, `git push origin <branch>`.
4. Record the commit SHA and timestamp in `github.json`.
5. Transition to `JENKINS`.

### Phase Detail: Jenkins Setup

1. Detect existing Jenkins at `jenkinsBaseUrl` via GET `/api/json`.
2. If not reachable: prompt user to install Jenkins or Docker Desktop and present setup plan.
3. Present full Approval Gate for setup plan before any installation.
4. On approval: write `Dockerfile` and `Jenkinsfile` to repository root.
5. Store Jira and GitHub credentials in Jenkins Credentials Manager via POST `/credentials/store/system/domain/_/createCredentials`.
6. Create the pipeline job and trigger an initial build.
7. Record job name and initial build number in `jenkins.json`. Transition to `MONITOR`.

### Phase Detail: Pipeline Monitor

1. Load `jenkins.json` for job name and latest build number.
2. Poll Jenkins `/job/{name}/{number}/api/json` every 10 seconds.
3. On each poll: broadcast `build_status_update` WebSocket event with build number, URL, and status.
4. On build completion: fetch Allure report URL from the Jenkins build artifacts list.
5. Display final pass/fail/skip counts and failure evidence.
6. If unreachable for > 60 consecutive seconds: emit `connectivity_warning` event; continue polling.

---

## API Design

### REST Endpoints (Express on port 3001)

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/state` | Full current WorkflowState snapshot |
| `POST` | `/api/config/answer` | Submit a config field answer |
| `POST` | `/api/gates/:gateId/decision` | Approve or reject a gate |
| `POST` | `/api/steps/:phaseId/retry` | Retry a failed step |
| `POST` | `/api/steps/:phaseId/cancel` | Cancel a running step |
| `GET` | `/api/test-cases` | List all generated test cases |
| `PUT` | `/api/test-cases/:id` | Edit a test case (before gate approval) |
| `GET` | `/api/activity-log` | Paginated activity history |
| `GET` | `/api/health` | Liveness check for Ollama, Jira, GitHub, Jenkins |

**Request/Response example — gate decision:**

```json
POST /api/gates/GATE_CODEGEN/decision
{
  "decision": "approve"
}

200 OK
{
  "gate": "GATE_CODEGEN",
  "decision": "approve",
  "resolvedAt": "2024-11-15T10:32:00Z",
  "nextPhase": "CODEGEN"
}
```

### WebSocket Events (port 3001, path `/ws`)

**Server → Client:**

| Event | Payload | Trigger |
|---|---|---|
| `state_snapshot` | Full `WorkflowState` | On connect |
| `state_update` | Partial `WorkflowState` diff | Any state change |
| `gate_pending` | `ApprovalGate` object | Gate entered |
| `question` | `{ field, prompt, validation }` | Config question asked |
| `test_case_generated` | `TestCase` | Each case streamed from Ollama |
| `build_status_update` | `BuildStatus` | Each Jenkins poll |
| `connectivity_warning` | `{ service, downSince }` | 60s outage detected |
| `activity_entry` | `ActivityLogEntry` | Each log event |

**Client → Server:**

| Event | Payload | Description |
|---|---|---|
| `approval_decision` | `{ gate, decision }` | User resolves an approval gate |
| `config_answer` | `{ field, value }` | User submits a config value |

---

## Security Design

### Credential Storage

All secrets (Jira API token, GitHub PAT, Jenkins API token, Ollama endpoint if non-default) are stored exclusively in the OS keychain via `keytar`. Service name: `qa-automation-agent`. Account name: the credential key (e.g., `jira_api_token`).

Fallback to environment variables is used only when `keytar` is unavailable (detected by try/catch on the native module load). Environment variable names follow the pattern `QA_AGENT_{KEY_NAME_UPPERCASE}`.

**keytar service mapping:**

| Credential | Account name |
|---|---|
| Jira API token | `jira_api_token` |
| GitHub PAT | `github_pat` |
| Jenkins API token | `jenkins_api_token` |
| Jira user email | `jira_user_email` |
| Jenkins user | `jenkins_user` |

### Secret Redaction Pipeline

Every string that is written to:
- The activity log
- Console output (stdout/stderr)
- WebSocket events to the dashboard
- Any file in `.kiro-state/`

...passes through `CredentialStore.scan()` which replaces all known secret values with `[REDACTED]`. The scan loads secret values on first call and caches a `Set<string>` for O(n) replacement per string.

### Pre-commit Secret Scan

Before `git add`, the GitHub Client scans every file staged for commit using the following regex patterns:

| Pattern | Description |
|---|---|
| `Bearer [A-Za-z0-9\-._~+/]+=*` | Bearer token |
| `[A-Za-z0-9+/]{40,}={0,2}` | Base64 credential (40+ chars) |
| `ghp_[A-Za-z0-9]{36}` | GitHub PAT |
| `ATATT[A-Za-z0-9]{30,}` | Jira API token |
| `[A-Za-z0-9]{32,}` matching any keychain value | Direct value match |

If any pattern matches, the commit is aborted. The finding (file path, pattern type, line number) is emitted as a `security_violation` WebSocket event and recorded in the activity log.

### .gitignore Protection

Before any Git operation, the agent ensures `.gitignore` includes:
```
.env
.env.*
!.env.example
.kiro-state/
allure-results/
allure-report/
```

The agent writes these entries if they are absent (additive only, never overwrites existing content).

---

## Docker and Jenkins Pipeline Design

### Dockerfile

Base image: `mcr.microsoft.com/playwright:v1.48.0-jammy` (official Microsoft Playwright image that includes Node.js, Chromium, Firefox, WebKit, and all system dependencies). Using the official image avoids manual browser dependency installation and is consistent across host operating systems.

```
FROM mcr.microsoft.com/playwright:v1.48.0-jammy

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .

RUN npx playwright install --with-deps

CMD ["npx", "playwright", "test", "--reporter=allure-playwright"]
```

The `Dockerfile` is generated by the agent and written to the repository root. It does not contain any credential values.

### Jenkinsfile

```groovy
pipeline {
  agent {
    dockerfile {
      filename 'Dockerfile'
      args '--ipc=host --user root'
    }
  }

  environment {
    JIRA_API_TOKEN  = credentials('jira-api-token')
    GITHUB_PAT      = credentials('github-pat')
  }

  stages {
    stage('Install') {
      steps {
        sh 'npm ci'
      }
    }
    stage('Test') {
      steps {
        sh 'npx playwright test --reporter=allure-playwright'
      }
      post {
        always {
          archiveArtifacts artifacts: 'allure-results/**', fingerprint: true
          publishHTML([
            allowMissing: false,
            alwaysLinkToLastBuild: true,
            keepAll: true,
            reportDir: 'allure-report',
            reportFiles: 'index.html',
            reportName: 'Allure Report'
          ])
        }
      }
    }
    stage('Generate Allure Report') {
      steps {
        sh 'allure generate allure-results --clean -o allure-report'
      }
    }
  }

  post {
    always {
      sh 'docker system prune -f --volumes || true'
    }
    failure {
      echo 'Build failed — test failures or pipeline error. See Allure report.'
    }
  }
}
```

**Pipeline behavior:**
- Tests run inside the Playwright Docker container for a fully reproducible environment.
- `--ipc=host` is required for Chromium's shared memory usage.
- `archiveArtifacts` preserves Allure results even when the build exits non-zero (test failures). The `always` post condition ensures artifact retention on failure.
- The pipeline exits with a non-zero status code when any test fails because `npx playwright test` returns exit code 1 on test failures.
- Temporary containers are cleaned up with `docker system prune` in the `always` post step.
- Jenkins Credentials Manager holds Jira and GitHub credentials; they are injected as environment variables and are never embedded in the `Jenkinsfile`.

### Jenkins Credentials Configuration

The Jenkins Client configures credentials via the Jenkins REST API POST to `/credentials/store/system/domain/_/createCredentials`. Credential IDs match the `environment` block names in the Jenkinsfile (`jira-api-token`, `github-pat`).

---

## Allure Integration Design

### Reporter Configuration

`allure-playwright` is the sole reporter in `playwright.config.ts`. The Playwright built-in HTML reporter is explicitly absent.

```typescript
// playwright.config.ts (generated)
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    ['allure-playwright', {
      detail: true,
      outputFolder: 'allure-results',
      suiteTitle: true,
    }]
  ],
  use: {
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
  },
});
```

### Test Annotation

Each generated test file includes Allure labels linking back to Jira:

```typescript
import { allure } from 'allure-playwright';

test('MYAPP-TC-001: Login with valid credentials', async ({ page }) => {
  await allure.label('testId', 'MYAPP-TC-001');
  await allure.label('jiraTicket', 'MYAPP-123');
  await allure.severity('critical');
  // ... test steps
});
```

### Report Generation

After each test run (local and in Jenkins), the agent runs:
```
allure generate allure-results --clean -o allure-report
allure open allure-report
```

The report URL is surfaced on the dashboard as a clickable link. In Jenkins, the `publishHTML` step makes the report accessible from the Jenkins build page.

---

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Test Case ID Stability

*For any* set of test cases generated from the same requirements input, re-running the generation on identical input after an agent restart SHALL produce the same set of test case IDs in the same order.

**Validates: Requirements 2.4, 2.5**

### Property 2: Jira Ticket Creation Idempotence

*For any* test case that already has an entry in the JiraMap, re-executing the Jira creation step SHALL result in the same JiraMap entries (no duplicate issue keys, no changed URLs) as the original run.

**Validates: Requirements 3.4, 10.4**

### Property 3: Credential Round-Trip Preservation

*For any* credential value stored in the Credential Store, retrieving the credential immediately after storing it SHALL return a string equal to the original value.

**Validates: Requirements 12.5**

### Property 4: Secret Redaction Completeness

*For any* log string and any set of stored credentials, applying the redaction scan SHALL produce a string that contains no substring equal to any stored credential value.

**Validates: Requirements 12.3**

### Property 5: State Recovery After Restart

*For any* workflow state where one or more phases are marked complete in the State Store, restarting the agent and re-running those phases SHALL skip the complete phases and resume from the first incomplete phase, leaving the State Store contents for complete phases unchanged.

**Validates: Requirements 10.2, 10.3**

### Property 6: Allure Report Completeness

*For any* Playwright test run producing N test results in the `allure-results/` directory, the Allure HTML report generated from those results SHALL contain exactly N test entries.

**Validates: Requirements 13.5**

### Property 7: Pre-commit Secret Scan Coverage

*For any* file content that contains a substring equal to any value stored in the Credential Store, the pre-commit secret scan SHALL detect at least one match and block the commit.

**Validates: Requirements 6.4, 12.4**

### Property 8: Approval Gate Exclusivity

*For any* workflow execution, the agent SHALL NOT invoke the Code Generator while `GATE_CODEGEN` has not been resolved to `approved`, and SHALL NOT perform any git push operation while `GATE_GITHUB` has not been resolved to `approved`.

**Validates: Requirements 4.4, 6.5**

---

## Error Handling

### Strategy

Every external call (Ollama, Jira, GitHub, Jenkins) is wrapped in a try/catch that:
1. Logs the error with context to the Activity Log (after redaction).
2. Transitions the affected step to `failed` status in WorkflowState.
3. Broadcasts a `state_update` WebSocket event so the dashboard reflects the failure immediately.
4. Exposes a Retry button on the dashboard for the failed step.

The agent never crashes the process on a step failure — it enters a `failed` state and waits for user action.

### Ollama Connectivity

- On startup: health check to `GET /api/tags`. If unreachable, the dashboard displays the configured endpoint and instructions to start Ollama (`ollama serve`). No AI-dependent phase starts until health check passes.
- During generation: streaming errors are caught per-chunk. If streaming is interrupted mid-generation, the partial result is discarded and the step is marked `failed`.

### Jira API Errors

- Per-ticket errors are collected; processing continues for remaining tickets.
- After all tickets: the dashboard shows a summary table of successes and failures with their test case IDs and HTTP status codes.
- Partial completion is recorded in JiraMap so retry only processes unrecorded tickets.

### GitHub Push Errors

- Secret scan failure: abort immediately, report finding, do not transition past `GATE_GITHUB`.
- Git remote rejection: surface the git error message (redacted) on the dashboard. User must fix the issue (merge conflicts, branch protection) before re-attempting.

### Jenkins Connectivity

- If Jenkins is unreachable at setup time: display the setup plan including Docker Desktop installation steps and manual Jenkins startup instructions.
- During monitoring: 60-second timeout before `connectivity_warning`. Polling continues indefinitely until the user cancels.

### Credential Store Failures

- If `keytar` fails to load (missing native bindings): fall back to environment variables and log a warning.
- If a credential is not found in either store: halt the dependent step and prompt the user to re-enter the credential through the dashboard settings.

---

## Testing Strategy

### Unit Tests

Unit tests (using Vitest) cover:
- WorkflowEngine FSM transitions: each valid and invalid transition.
- Test case ID generation scheme: determinism, uniqueness, sequential ordering.
- Credential Store `scan()` method: redaction of known secrets, no-op on clean strings.
- Secret scan regex patterns: match known secret formats, no false positives on common code.
- State Store atomic write: simulated crash mid-write should not corrupt the target file.
- Config field validators: each field type (URL, non-empty string, project key format).
- Activity log redaction: each log-writing call passes through the redaction pipeline.

### Property-Based Tests

Property tests use `fast-check` (a TypeScript property-based testing library). Each test runs a minimum of 100 iterations.

**Property 1: Test Case ID Stability**
Generate a random list of test case titles and a project key. Run the ID assignment function twice with the same input. Assert the output arrays are equal.
Tag: `Feature: qa-automation-agent, Property 1: test-case-id-stability`

**Property 2: Jira Ticket Idempotence**
Generate a random set of test cases and a random JiraMap that already contains some of them. Run the Jira creation step logic against a mock Jira client. Assert that only the missing test cases trigger mock `createIssue` calls, and the resulting JiraMap contains no duplicate keys.
Tag: `Feature: qa-automation-agent, Property 2: jira-ticket-idempotence`

**Property 3: Credential Round-Trip**
Generate random credential strings (arbitrary printable Unicode). Store each via `CredentialStore.set` (using an in-memory mock keytar). Retrieve via `CredentialStore.get`. Assert retrieved value equals stored value.
Tag: `Feature: qa-automation-agent, Property 3: credential-round-trip`

**Property 4: Secret Redaction Completeness**
Generate a random set of credential strings and a random log string that may or may not contain them. Run `CredentialStore.scan()`. Assert the output contains none of the original credential substrings.
Tag: `Feature: qa-automation-agent, Property 4: secret-redaction-completeness`

**Property 5: State Recovery**
Generate a random WorkflowState with a random subset of phases marked complete. Simulate an agent restart by calling the resume logic against the stored state. Assert that the engine resumes at the first incomplete phase and does not modify complete-phase records.
Tag: `Feature: qa-automation-agent, Property 5: state-recovery`

**Property 6: Allure Report Completeness**
Generate a random list of N mock Allure result JSON files. Run the report aggregation counting logic. Assert the count equals N.
Tag: `Feature: qa-automation-agent, Property 6: allure-report-completeness`

**Property 7: Pre-commit Secret Scan Coverage**
Generate a random file content string and inject a random credential substring at a random position. Run the secret scan. Assert at least one match is found.
Tag: `Feature: qa-automation-agent, Property 7: pre-commit-secret-scan`

**Property 8: Approval Gate Exclusivity**
Generate a random sequence of workflow events that includes code-generation and push invocations mixed with gate events. Assert that invocations of the Code Generator only appear after `GATE_CODEGEN` approval events, and push invocations only appear after `GATE_GITHUB` approval events.
Tag: `Feature: qa-automation-agent, Property 8: approval-gate-exclusivity`

### Integration Tests

Integration tests use a local test environment with:
- A WireMock (or `msw`) instance standing in for Jira and GitHub REST APIs.
- A real Ollama instance with a lightweight model (e.g., `tinyllama`) or a mock Ollama server.
- A local JSON State Store in a temp directory.

Integration tests cover:
- Full config collection → test generation → Jira creation flow (mocked Jira).
- Approval gate: dashboard sends approval; engine advances to code gen.
- GitHub push with and without staged secret patterns.
- Jenkins poll loop: mock Jenkins returning `IN_PROGRESS` then `SUCCESS`.
- Dashboard WebSocket: state changes are broadcast within 5 seconds.

### End-to-End Tests

Manual smoke test checklist for Windows setup (run before any release):
1. Fresh install: `npm install` completes without errors.
2. Ollama health check visible on dashboard.
3. Config collection: answer all 7 questions; verify `project-config.json` written.
4. Test generation: Ollama produces at least 1 test case.
5. Jira creation: mock Jira receives one POST per test case.
6. Gate approval: dashboard button resolves gate; engine advances.
7. Code gen: `playwright.config.ts` and at least one `tests/*.spec.ts` are written.
8. GitHub push: commit SHA appears in `github.json` after approval.
9. Jenkins build: build URL appears on dashboard and status updates arrive.
10. Agent restart: re-launch with existing `.kiro-state/` skips all complete phases.

---

## Windows Setup

### Prerequisites

Install in this order on a Windows machine:

1. **Node.js ≥ 20 LTS** — download from [nodejs.org](https://nodejs.org). Verify: `node --version`.
2. **Git for Windows** — download from [git-scm.com](https://git-scm.com). Verify: `git --version`.
3. **Ollama for Windows** — download from [ollama.com/download](https://ollama.com/download). After install: `ollama pull llama3.2` (or another model of your choice). Verify: `ollama list`.
4. **Docker Desktop for Windows** — required for the Jenkins pipeline. Download from [docker.com](https://docker.com/products/docker-desktop). Enable WSL 2 backend. Verify: `docker --version`.
5. **Java 17 LTS** — required to run Jenkins. Download from [adoptium.net](https://adoptium.net). Verify: `java --version`.
6. **Jenkins (optional pre-install)** — download the Jenkins Windows installer from [jenkins.io](https://www.jenkins.io/download/). The agent will detect and reuse an existing Jenkins installation. If not pre-installed, the agent will display manual installation instructions.
7. **Allure CLI** — install via `npm install -g allure-commandline`. Verify: `allure --version`.

### Project Setup

```powershell
# Clone or create your project directory
git clone <your-repo-url>
cd <project-dir>

# Install agent dependencies
npm install

# Start the agent (in one terminal)
npm run agent

# In a browser, open:
http://localhost:3000
```

The agent serves the React dashboard from `localhost:3000` and its API from `localhost:3001`. No separate frontend startup is required in production mode.

### Environment Variables (fallback when keytar is unavailable)

```
QA_AGENT_JIRA_API_TOKEN=<your-jira-token>
QA_AGENT_GITHUB_PAT=<your-github-pat>
QA_AGENT_JENKINS_API_TOKEN=<your-jenkins-token>
QA_AGENT_JIRA_USER_EMAIL=<your-jira-email>
QA_AGENT_JENKINS_USER=<your-jenkins-username>
```

Place these in a `.env` file at the project root (never committed to Git — the agent enforces `.gitignore` coverage).

### Common Windows-Specific Issues

| Issue | Resolution |
|---|---|
| `keytar` native module fails to build | Install Visual Studio Build Tools: `npm install -g windows-build-tools` |
| Ollama not reachable | Run `ollama serve` in a separate PowerShell terminal |
| Docker Desktop not starting | Ensure WSL 2 is enabled: `wsl --install` |
| Jenkins port 8080 conflict | Change Jenkins port in `jenkins.xml` or configure agent to use the alternate port |
| Playwright browsers not found | Run `npx playwright install` from the project root |
