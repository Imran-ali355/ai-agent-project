# Implementation Plan: QA Automation Agent

## Overview

Implement a locally-operated, single-process Node.js + React application that orchestrates an eight-step QA workflow. The agent uses Ollama for local AI inference, persists all state in JSON files under `.kiro-state/`, and surfaces all controls and approvals through a React dashboard on `localhost:3000`. Implementation proceeds from core infrastructure outward: state/credential stores → workflow engine → external clients → code generator → Express/WebSocket server → React dashboard.

## Tasks

- [x] 1. Initialize project structure and core TypeScript interfaces
  - Create the monorepo layout: `agent/` (Node.js backend) and `dashboard/` (React frontend with Vite)
  - Add `package.json` with scripts (`agent`, `build`, `test`) and install core dependencies: `typescript`, `express`, `ws`, `keytar`, `vitest`, `fast-check`, `allure-playwright`, `@playwright/test`
  - Define all shared TypeScript interfaces: `ProjectConfig`, `WorkflowState`, `TestCase`, `JiraMap`, `ActivityLogEntry`, `ApprovalGate`, `StepRecord`
  - Create `tsconfig.json` for the agent with strict mode enabled
  - _Requirements: 1.1, 2.2, 10.1_

- [x] 2. Implement the State Store
  - [x] 2.1 Implement `StateStore` class with atomic JSON read/write (write to `.tmp`, then `fs.rename`)
    - Support files: `workflow.json`, `project-config.json`, `test-cases.json`, `jira-map.json`, `code-gen.json`, `github.json`, `jenkins.json`, `activity-log.json`
    - All writes must be atomic; reads return typed objects or `null` if the file does not exist
    - _Requirements: 10.1, 10.5_

  - [x] 2.2 Write property test for State Store atomic write (Property 5 — partial)
    - **Property 5: State Recovery After Restart**
    - **Validates: Requirements 10.2, 10.3**
    - Simulate a process crash mid-write; assert the target file is never corrupted and retains its previous valid content

- [x] 3. Implement the Credential Store
  - [x] 3.1 Implement `CredentialStore` class using `keytar` with environment-variable fallback
    - `set(service, account, password)`, `get(service, account)`, `delete(service, account)`
    - Fallback: read/write `QA_AGENT_{KEY_NAME_UPPERCASE}` environment variables when `keytar` native module is unavailable
    - `scan(text)` method: load all stored credential values, replace every occurrence with `[REDACTED]`
    - _Requirements: 1.2, 12.1, 12.3_

  - [ ]* 3.2 Write property test for credential round-trip (Property 3)
    - **Property 3: Credential Round-Trip Preservation**
    - **Validates: Requirements 12.5**
    - Generate random printable-Unicode credential strings; store via mock keytar, retrieve, assert equality

  - [ ]* 3.3 Write property test for secret redaction completeness (Property 4)
    - **Property 4: Secret Redaction Completeness**
    - **Validates: Requirements 12.3**
    - Generate random credential sets and log strings (possibly containing credentials); assert `scan()` output contains no original credential substring

- [ ] 4. Implement config field validators and Project Config collection
  - [ ] 4.1 Implement validator functions for each config field (URL format, non-empty string, project key `^[A-Z][A-Z0-9]+$`)
    - Each validator returns `{ valid: boolean; error?: string }`
    - _Requirements: 1.3_

  - [ ] 4.2 Implement config collection logic in the Workflow Engine stub
    - Load `project-config.json` on startup; mark already-answered fields as complete
    - Emit `question` events for each unanswered field in the required sequence
    - On valid answer: persist to `project-config.json`; on credential field: store in Credential Store only, never in the config file
    - _Requirements: 1.1, 1.2, 1.4, 1.5_

  - [ ] 4.3 Write unit tests for config field validators
    - Test each field type: valid URL, invalid URL, empty string, valid project key, invalid project key
    - _Requirements: 1.3_

- [ ] 5. Implement the Workflow Engine finite state machine
  - [ ] 5.1 Implement the FSM transition table for all ten phases (`CONFIG` → `TEST_GEN` → `JIRA` → `GATE_CODEGEN` → `CODEGEN` → `GATE_GITHUB` → `GITHUB` → `JENKINS` → `MONITOR` → `DONE`)
    - Each transition validates the current phase before allowing the move
    - On startup: read `WorkflowState` from State Store and resume from `currentPhase`
    - _Requirements: 10.2_

  - [x] 5.2 Implement approval gate logic within the FSM
    - Gate phases (`GATE_CODEGEN`, `GATE_GITHUB`) write `waiting_approval` status to WorkflowState and block FSM progression until an `approval_decision` event is received
    - On approval: record decision + timestamp, advance FSM; on rejection: return FSM to upstream editing phase
    - Enforce gate exclusivity: Code Generator must not be invoked unless `GATE_CODEGEN` is `approved`; git push must not execute unless `GATE_GITHUB` is `approved`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 6.2, 6.5_

  - [ ]* 5.3 Write unit tests for FSM transitions
    - Test every valid transition and every invalid transition attempt
    - Test resume-from-state: provide a WorkflowState with phases marked complete; assert engine starts at first incomplete phase
    - _Requirements: 10.2, 10.3_

  - [ ]* 5.4 Write property test for state recovery (Property 5)
    - **Property 5: State Recovery After Restart**
    - **Validates: Requirements 10.2, 10.3**
    - Generate random WorkflowState with a random subset of phases marked complete; simulate restart; assert resume at first incomplete phase and no mutation of complete-phase records

  - [ ]* 5.5 Write property test for approval gate exclusivity (Property 8)
    - **Property 8: Approval Gate Exclusivity**
    - **Validates: Requirements 4.4, 6.5**
    - Generate random event sequences mixing code-gen and push invocations with gate events; assert Code Generator calls only follow `GATE_CODEGEN` approval, push calls only follow `GATE_GITHUB` approval

- [x] 6. Checkpoint — Core infrastructure complete
  - Ensure all tests pass. Verify State Store, Credential Store, FSM, and config collection work end-to-end with the unit and property tests. Ask the user if questions arise.

- [ ] 7. Implement the Ollama Client
  - [ ] 7.1 Implement `OllamaClient` with health check and streaming generation
    - `checkHealth()`: GET `/api/tags`; return `{ reachable: boolean; models: string[] }`
    - `generateTestCases(context)`: POST `/api/chat` with structured prompt; stream NDJSON responses; yield `TestCase` objects as they complete
    - `generateCode(prompt, model)`: POST `/api/chat`; stream and yield code chunk strings
    - _Requirements: 11.1, 11.2, 11.3_

  - [ ]* 7.2 Write unit tests for Ollama Client
    - Mock fetch; test health check reachable/unreachable; test streaming parse with partial chunks
    - _Requirements: 11.2, 11.3_

- [ ] 8. Implement the Test Case Generation phase
  - [~] 8.1 Implement test case generation logic
    - Retrieve `applicationUrl` and `requirementsSource` from Project Config
    - Build structured prompt covering positive paths, negative paths, edge cases, boundary values, equivalence partitions
    - Assign IDs using the scheme `{PROJECT_KEY}-TC-{NNN}` (zero-padded three digits; four digits when count ≥ 1000)
    - Write completed test cases to `test-cases.json` after full response received
    - _Requirements: 2.1, 2.2, 2.3, 2.4_

  - [ ]* 8.2 Write property test for test case ID stability (Property 1)
    - **Property 1: Test Case ID Stability**
    - **Validates: Requirements 2.4, 2.5**
    - Generate random test case title lists and project keys; run ID assignment twice with same input; assert output arrays are equal

- [ ] 9. Implement the Jira Client and ticket creation phase
  - [~] 9.1 Implement `JiraClient` with issue type detection and issue creation
    - `detectIssueType(projectKey)`: GET `/rest/api/3/issuetype`; prefer `Test`, fallback to `Task`
    - `createIssue(testCase, issueType)`: POST to Jira REST API v3 using Basic Auth (email + API token from Credential Store); map all TestCase fields to Jira issue fields
    - `issueExists(testCaseId)`: check `jira-map.json` in State Store
    - _Requirements: 3.1, 3.2_

  - [~] 9.2 Implement idempotent ticket creation loop
    - Load `test-cases.json` and `jira-map.json`; skip any test case whose ID already exists in the map
    - On success: immediately append to `jira-map.json` (atomic write) so partial completion survives restart
    - On API error: log the error with test case ID, continue remaining tickets, collect failures for dashboard display
    - _Requirements: 3.3, 3.4, 3.5, 3.6_

  - [ ]* 9.3 Write property test for Jira ticket creation idempotence (Property 2)
    - **Property 2: Jira Ticket Creation Idempotence**
    - **Validates: Requirements 3.4, 10.4**
    - Generate random test case sets and JiraMaps with partial entries; run creation loop against mock Jira client; assert only missing test cases trigger `createIssue` calls and no duplicate keys appear in the resulting JiraMap

- [ ] 10. Implement the Code Generator
  - [~] 10.1 Generate Playwright TypeScript project scaffold
    - Create `playwright.config.ts` with `allure-playwright` as the sole reporter, `screenshot: 'only-on-failure'`, `trace: 'on-first-retry'`; explicitly omit the Playwright HTML reporter
    - Create `.env.example` with placeholder values only (no real credentials)
    - Create directory stubs: `pages/`, `tests/`, `fixtures/`, `utils/`, `test-data/`
    - Write `BasePage.ts` in `pages/` with shared navigation and element-wait helpers
    - _Requirements: 5.1, 5.2, 5.4, 5.5, 5.7, 5.8, 13.1_

  - [~] 10.2 Generate Page Object and test files from approved test cases
    - For each test case group (grouped by page/feature), issue a code-generation prompt to Ollama
    - Write page classes to `pages/<PageName>Page.ts` and test files to `tests/<feature>.spec.ts`
    - Each test must include Allure labels: `testId` (test case ID) and `jiraTicket` (Jira issue key); use `allure.severity` matching the test case priority
    - Generate data-driven test data files in `test-data/<feature>.json`
    - Include API tests (using Playwright `request` context) wherever requirements reference API endpoints
    - _Requirements: 5.1, 5.2, 5.3, 5.6, 5.9, 13.4_

  - [~] 10.3 Run generated tests and capture results
    - Execute `npx playwright test --reporter=allure-playwright`; capture stdout/stderr
    - Parse output to extract pass, fail, skip counts
    - Categorize each failure: `TimeoutError` → "environment problem"; `AssertionError` → "automation script failure"; HTTP 4xx/5xx in app → "application bug"
    - Preserve full failure evidence (error message, screenshot path, trace file path) in `code-gen.json`
    - _Requirements: 5.10, 5.11, 5.12_

  - [ ]* 10.4 Write unit tests for failure categorization logic
    - Provide sample Playwright error messages; assert correct category for each known error pattern
    - _Requirements: 5.11_

- [ ] 11. Implement Allure report generation
  - [~] 11.1 Implement report generation helper
    - After each test run: execute `allure generate allure-results --clean -o allure-report`
    - Expose the report's `index.html` path as a dashboard-linkable URL
    - _Requirements: 13.2_

  - [ ]* 11.2 Write property test for Allure report completeness (Property 6)
    - **Property 6: Allure Report Completeness**
    - **Validates: Requirements 13.5**
    - Generate N mock Allure result JSON files; run report aggregation counting logic; assert count equals N

- [ ] 12. Implement the GitHub Client and push phase
  - [~] 12.1 Implement `GitHubClient` with secret scan and commit/push
    - `scanForSecrets(files)`: scan each file's content against patterns: `Bearer [A-Za-z0-9\-._~+/]+=*`, `ghp_[A-Za-z0-9]{36}`, `ATATT[A-Za-z0-9]{30,}`, `[A-Za-z0-9+/]{40,}={0,2}`, and direct-value match against all Credential Store values
    - If any match found: abort, emit `security_violation` event, record in activity log
    - `stageAndCommit(files, message)`: run `git add <specific files>`, `git commit -m "<message>"`; return commit SHA
    - `push(branch)`: run `git push origin <branch>`
    - _Requirements: 6.3, 6.4, 12.4_

  - [~] 12.2 Enforce `.gitignore` protection before any git operation
    - Ensure `.gitignore` contains entries for `.env`, `.env.*`, `!.env.example`, `.kiro-state/`, `allure-results/`, `allure-report/`; add missing entries only (never overwrite existing content)
    - _Requirements: 12.2_

  - [~] 12.3 Implement idempotent push phase
    - Skip push if `github.json` already records a commit SHA for the current code-gen run
    - After successful push: write commit SHA and timestamp to `github.json`
    - _Requirements: 6.6, 10.4_

  - [ ]* 12.4 Write property test for pre-commit secret scan coverage (Property 7)
    - **Property 7: Pre-commit Secret Scan Coverage**
    - **Validates: Requirements 6.4, 12.4**
    - Generate random file content strings with a credential substring injected at a random position; run secret scan; assert at least one match is detected

- [~] 13. Checkpoint — Agent backend complete
  - Ensure all tests pass. Verify config → test gen → Jira → code gen → GitHub flow through unit and property tests with mocked external services. Ask the user if questions arise.

- [ ] 14. Implement the Jenkins Client and pipeline setup phase
  - [~] 14.1 Implement `JenkinsClient` with installation detection and credential configuration
    - `detectInstallation()`: GET `{jenkinsBaseUrl}/api/json`; return installation info or `null` if unreachable
    - `configureCredentials(creds)`: POST to `/credentials/store/system/domain/_/createCredentials` for each credential; use Jenkins API token from Credential Store; never embed secret values in pipeline files
    - _Requirements: 7.1, 7.2, 7.5_

  - [~] 14.2 Generate `Dockerfile` and `Jenkinsfile`
    - Write `Dockerfile` using `mcr.microsoft.com/playwright:v1.48.0-jammy`; include `npm ci`, `npx playwright install --with-deps`, `CMD ["npx", "playwright", "test", "--reporter=allure-playwright"]`
    - Write `Jenkinsfile` with declarative pipeline: `dockerfile` agent with `--ipc=host --user root`; `Install` stage (`npm ci`); `Test` stage (`npx playwright test`); `Generate Allure Report` stage; `always` post steps for `archiveArtifacts` and `docker system prune`; `environment` block referencing Jenkins credential IDs only
    - Ensure the pipeline exits non-zero on test failure and retains Allure artifacts
    - _Requirements: 7.4, 7.6, 7.7, 13.3_

  - [~] 14.3 Implement pipeline job creation and initial build trigger
    - `createPipelineJob(jobName, jenkinsfileContent)`: POST to Jenkins API
    - `triggerBuild(jobName)`: POST to `/job/{name}/build`; return build number
    - Record job name and initial build number in `jenkins.json`
    - _Requirements: 7.8_

- [ ] 15. Implement the Jenkins pipeline monitor phase
  - [~] 15.1 Implement build status polling loop
    - Poll `/job/{name}/{number}/api/json` every 10 seconds (maximum interval)
    - Broadcast `build_status_update` WebSocket event on each poll with build number, URL, and status
    - On build completion: fetch Allure report URL from artifacts list; display final pass/fail/skip counts and failure evidence
    - _Requirements: 8.1, 8.2, 8.3_

  - [~] 15.2 Implement connectivity warning for Jenkins outages
    - Track consecutive unreachable seconds; after 60 seconds emit `connectivity_warning` event with `{ service: 'jenkins', downSince }` and continue polling
    - Resume normal event emission when connection is restored
    - _Requirements: 8.4_

- [ ] 16. Implement the Express + WebSocket server
  - [~] 16.1 Implement Express REST API on port 3001
    - `GET /api/state` — full WorkflowState snapshot
    - `POST /api/config/answer` — submit config field answer; run validator; return `ValidationResult`
    - `POST /api/gates/:gateId/decision` — resolve approval gate; return next phase
    - `POST /api/steps/:phaseId/retry` and `POST /api/steps/:phaseId/cancel`
    - `GET /api/test-cases` and `PUT /api/test-cases/:id` (edit before gate approval)
    - `GET /api/activity-log` — paginated activity history
    - `GET /api/health` — connectivity status for Ollama, Jira, GitHub, Jenkins
    - Serve React production build from `dist/` via `express.static`
    - _Requirements: 9.1, 9.5, 9.7_

  - [~] 16.2 Implement WebSocket namespace `/ws` on port 3001
    - On connect: send `state_snapshot` with full current WorkflowState
    - On any FSM state change: broadcast `state_update` within 5 seconds
    - Broadcast typed events: `gate_pending`, `question`, `test_case_generated`, `build_status_update`, `connectivity_warning`, `activity_entry`, `security_violation`
    - Accept client messages: `approval_decision` and `config_answer`
    - _Requirements: 9.3_

  - [ ]* 16.3 Write integration test for WebSocket state broadcast
    - Connect a WebSocket client; trigger a state change; assert `state_update` event arrives within 5 seconds
    - _Requirements: 9.3_

- [ ] 17. Implement activity logging with secret redaction
  - [~] 17.1 Wire `CredentialStore.scan()` into every log-write path
    - All writes to `activity-log.json`, console stdout/stderr, and WebSocket event payloads must pass through `scan()` before serialization
    - Append `ActivityLogEntry` records with UUID, ISO 8601 timestamp, phase, action, and status
    - _Requirements: 12.3_

  - [ ]* 17.2 Write unit tests for activity log redaction
    - Provide log strings containing mock secret values; assert all secrets are replaced with `[REDACTED]`
    - _Requirements: 12.3_

- [ ] 18. Build the React dashboard
  - [~] 18.1 Set up Vite + React + TypeScript dashboard in `dashboard/`
    - Install dependencies: `react`, `react-dom`, `typescript`, `vite`, WebSocket client
    - Configure Vite proxy to `localhost:3001` for `/api` and `/ws` during development
    - Create top-level `App.tsx` with WebSocket connection hook that maintains live WorkflowState
    - _Requirements: 9.1_

  - [~] 18.2 Implement the six dashboard sections
    - **Project & Integration Settings**: display all non-secret `ProjectConfig` fields; allow editing with validation; never expose or overwrite credential values
    - **Test Cases & Jira Ticket Links**: table of all TestCase records with IDs, titles, priorities, and Jira issue links
    - **Approval Gates**: show `GATE_CODEGEN` and `GATE_GITHUB` buttons; buttons are active only when the engine is in the matching `waiting_approval` state
    - **Code Changes & Test Results**: file diff summary, pass/fail/skip counts, failure evidence (error message, screenshot, trace), failure category
    - **Jenkins Build Status & Reports**: build number, URL, live status badge, Allure report link, suggested next actions on failure
    - **Activity History**: append-only log of all `ActivityLogEntry` records with timestamps
    - _Requirements: 9.2, 9.4, 9.6_

  - [~] 18.3 Implement Cancel, Retry, and Resume controls
    - Each workflow step section shows Cancel (when running), Retry (when failed), and Resume (when interrupted) buttons
    - Buttons POST to the corresponding `/api/steps/:phaseId/{cancel,retry}` endpoints
    - _Requirements: 9.5_

  - [~] 18.4 Implement real-time state updates via WebSocket
    - `state_update` events patch the local React state without requiring a full page reload
    - Dashboard reflects all state changes within 5 seconds of the engine event
    - _Requirements: 9.3_

  - [ ]* 18.5 Write unit tests for Approval Gate button state
    - Render the Approval Gates section with mock WorkflowState; assert buttons are enabled only when the gate is `waiting_approval` and disabled otherwise
    - _Requirements: 9.4_

- [ ] 19. Implement single-project management and project archiving
  - [~] 19.1 Implement project switch guard
    - While any workflow step is `running`, reject project-switch requests and display the reason on the dashboard
    - _Requirements: 14.3_

  - [~] 19.2 Implement project archiving on new-project initiation
    - When the user initiates a new project: move the entire `.kiro-state/` directory to `.kiro-state/archive/<ISO-timestamp>/` before writing a new `project-config.json`
    - _Requirements: 14.1, 14.2_

- [~] 20. Final checkpoint — Full integration
  - Ensure all unit, property, and integration tests pass. Verify the full workflow end-to-end using mocked external services: config → test gen → Jira → approval gate → code gen → GitHub push → Jenkins setup → pipeline monitor. Ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP build.
- Each task references specific requirements for traceability.
- Property tests use `fast-check` with a minimum of 100 iterations per property.
- Unit tests use `vitest`.
- All credential values must pass through `CredentialStore.scan()` before appearing in any log, event, or file.
- The agent process must never crash on a step failure — it must enter `failed` state and await user retry.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "3.1"] },
    { "id": 2, "tasks": ["2.2", "3.2", "3.3"] },
    { "id": 3, "tasks": ["4.1", "4.2"] },
    { "id": 4, "tasks": ["4.3"] },
    { "id": 5, "tasks": ["5.1"] },
    { "id": 6, "tasks": ["5.2"] },
    { "id": 7, "tasks": ["5.3", "5.4", "5.5"] },
    { "id": 8, "tasks": ["6"] },
    { "id": 9, "tasks": ["7.1"] },
    { "id": 10, "tasks": ["7.2", "8.1"] },
    { "id": 11, "tasks": ["8.2", "9.1"] },
    { "id": 12, "tasks": ["9.2"] },
    { "id": 13, "tasks": ["9.3", "10.1"] },
    { "id": 14, "tasks": ["10.2"] },
    { "id": 15, "tasks": ["10.3"] },
    { "id": 16, "tasks": ["10.4", "11.1"] },
    { "id": 17, "tasks": ["11.2", "12.1"] },
    { "id": 18, "tasks": ["12.2", "12.3"] },
    { "id": 19, "tasks": ["12.4", "17.1"] },
    { "id": 20, "tasks": ["13"] },
    { "id": 21, "tasks": ["14.1"] },
    { "id": 22, "tasks": ["14.2"] },
    { "id": 23, "tasks": ["14.3", "15.1"] },
    { "id": 24, "tasks": ["15.2", "16.1"] },
    { "id": 25, "tasks": ["16.2"] },
    { "id": 26, "tasks": ["16.3", "17.2"] },
    { "id": 27, "tasks": ["18.1"] },
    { "id": 28, "tasks": ["18.2"] },
    { "id": 29, "tasks": ["18.3", "18.4"] },
    { "id": 30, "tasks": ["18.5", "19.1"] },
    { "id": 31, "tasks": ["19.2"] },
    { "id": 32, "tasks": ["20"] }
  ]
}
```
