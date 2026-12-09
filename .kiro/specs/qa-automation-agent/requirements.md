# Requirements Document

## Introduction

The QA Automation Agent is a locally-operated, AI-powered tool that automates the end-to-end quality assurance workflow for a single software project at a time. It collects project configuration, generates structured test cases, creates Jira tickets, produces Playwright TypeScript automation code, pushes approved changes to GitHub, configures a Docker-based Jenkins pipeline, and presents all state and controls through a React dashboard running on localhost:3000. The agent uses Ollama for local AI inference with no mandatory paid API, stores all persistent state in JSON files, and reports test results exclusively through Allure. At every destructive or external-write step the agent requires explicit user approval before proceeding.

---

## Glossary

- **Agent**: The QA Automation Agent software system described in this document.
- **Dashboard**: The React web application served by the Agent on localhost:3000.
- **Credential_Store**: The secure, environment-variable-based or OS-keychain-based storage layer used by the Agent for all secrets.
- **Project_Config**: The JSON file on the local filesystem that holds non-secret project settings (application URL, Jira project key, GitHub repository, Jenkins base URL) for the currently active project.
- **State_Store**: The JSON file(s) on the local filesystem that record workflow progress, test cases, ticket links, build history, and approval decisions so the Agent can resume after a restart.
- **Test_Case**: A structured record containing a test case ID, title, preconditions, test data, numbered test steps, expected results, priority level, and requirement reference.
- **Jira_Client**: The Agent sub-component responsible for all Jira REST API interactions.
- **GitHub_Client**: The Agent sub-component responsible for all GitHub REST API and Git interactions.
- **Jenkins_Client**: The Agent sub-component responsible for all Jenkins REST API interactions and pipeline configuration.
- **Code_Generator**: The Agent sub-component that uses Ollama to produce Playwright TypeScript test code following Page Object Model conventions.
- **Ollama**: The locally-running open-source AI inference engine used by the Agent for test case analysis and code generation.
- **POM**: Page Object Model — an automation pattern that separates page-interaction logic from test logic.
- **Allure**: The test reporting framework used exclusively for all test result reports.
- **Pipeline**: The Jenkins declarative pipeline that builds, tests, and publishes Allure reports inside a Docker container.
- **Approval_Gate**: A required, explicit user confirmation step rendered as a button on the Dashboard before the Agent performs a write or deploy action.

---

## Requirements

### Requirement 1: Project Configuration Collection

**User Story:** As a QA engineer, I want the Agent to collect all project details through a guided, one-at-a-time question flow, so that I can configure the project without being overwhelmed or making errors.

#### Acceptance Criteria

1. WHEN the Agent starts with no existing Project_Config, THE Agent SHALL present each configuration question individually in the following sequence: application URL, requirements source, Jira project key, Jira base URL, GitHub repository URL, GitHub target branch, Jenkins base URL.
2. WHEN the Agent requests credentials (Jira API token, GitHub personal access token, Jenkins API token, Ollama endpoint), THE Agent SHALL store each credential exclusively in the Credential_Store and SHALL NOT write any credential value to the Project_Config file, chat logs, console output, or any Git-tracked file.
3. WHEN the user provides a configuration value, THE Agent SHALL validate the value is non-empty and matches the expected format before accepting it, and IF the value is invalid, THEN THE Agent SHALL describe the validation error and re-ask the same question.
4. WHEN all configuration questions have been answered, THE Agent SHALL write the non-secret settings to Project_Config and SHALL display a summary of the collected non-secret settings on the Dashboard.
5. WHILE a valid Project_Config exists in the State_Store, THE Agent SHALL load the existing configuration on startup without re-asking questions that were already answered.

---

### Requirement 2: Test Case Generation

**User Story:** As a QA engineer, I want the Agent to automatically generate comprehensive, structured test cases from the application and requirements, so that I have full coverage without writing each test case manually.

#### Acceptance Criteria

1. WHEN project configuration is complete, THE Agent SHALL analyze the application URL and requirements source using Ollama and generate test cases covering positive paths, negative paths, edge cases, boundary values, and equivalence partitions.
2. THE Agent SHALL produce each Test_Case containing exactly: a unique test case ID, a descriptive title, preconditions, test data, numbered test steps, expected results, a priority level (Critical / High / Medium / Low), and a reference to the originating requirement.
3. WHEN test case generation is complete, THE Agent SHALL display all generated Test_Cases on the Dashboard before proceeding to any further step.
4. THE Agent SHALL generate test case IDs using a deterministic scheme (project-key prefix plus sequential integer) so that the same test case always receives the same ID across Agent restarts.
5. FOR ALL test case sets generated from the same requirements input, the set of test case IDs SHALL remain stable when the Agent is restarted and re-generates from identical input (idempotence property).

---

### Requirement 3: Jira Ticket Creation

**User Story:** As a QA engineer, I want the Agent to create Jira tickets for each test case automatically, so that my test coverage is tracked in the project management system without manual data entry.

#### Acceptance Criteria

1. WHEN test cases are generated, THE Jira_Client SHALL create one Jira issue per Test_Case in the configured Jira project, using the Test_Case fields as the issue content.
2. WHEN creating a Jira issue, THE Jira_Client SHALL auto-detect the available issue type in the Jira project (preferring "Test" if present, otherwise "Task") and SHALL use the detected type for all created issues.
3. WHEN the Jira_Client has created all issues, THE Agent SHALL store the mapping of each test case ID to its Jira issue URL in the State_Store and SHALL display all created issue links on the Dashboard.
4. WHEN the Agent is asked to create Jira tickets for a project where tickets for those test case IDs already exist in the State_Store, THE Jira_Client SHALL skip creation for existing tickets and SHALL NOT create duplicate issues.
5. IF the Jira_Client receives an error response from the Jira API for any ticket creation, THEN THE Agent SHALL log the error with the affected test case ID, continue creating remaining tickets, and display a summary of failed and successful creations on the Dashboard.
6. WHEN a Jira ticket is successfully created, THE Jira_Client SHALL record the issue key and URL in the State_Store immediately so that a restart after partial completion does not re-create already-created tickets.

---

### Requirement 4: Code Generation Approval Gate

**User Story:** As a QA engineer, I want to review and approve test cases before the Agent generates any automation code, so that I can correct issues before committing engineering effort to code generation.

#### Acceptance Criteria

1. WHEN all Jira tickets have been created, THE Agent SHALL display all Test_Cases and their Jira ticket links on the Dashboard and SHALL present an Approval_Gate with the prompt: "May I generate automation code for these test cases?"
2. WHEN the user approves the Approval_Gate, THE Agent SHALL proceed to automation code generation.
3. WHEN the user rejects the Approval_Gate, THE Agent SHALL present the test case list for editing and SHALL NOT begin code generation until the user has updated the test cases and re-approved.
4. WHILE the Approval_Gate for code generation has not been resolved, THE Agent SHALL NOT invoke the Code_Generator or write any automation code files.

---

### Requirement 5: Automation Code Generation

**User Story:** As a QA engineer, I want the Agent to generate production-quality Playwright TypeScript automation code after I approve, so that my test cases become runnable automated tests without manual coding.

#### Acceptance Criteria

1. WHEN code generation is approved, THE Code_Generator SHALL produce Playwright TypeScript test files implementing all approved Test_Cases.
2. THE Code_Generator SHALL structure all generated code using the Page Object Model pattern with page classes in a `pages/` directory and test files in a `tests/` directory.
3. THE Code_Generator SHALL implement data-driven tests using external data files (JSON or CSV) so that test logic is separated from test data.
4. THE Code_Generator SHALL generate reusable fixtures and utility functions in a `fixtures/` directory and a `utils/` directory respectively.
5. THE Code_Generator SHALL generate environment-based configuration using a `.env` file template (with placeholder values, not real secrets) and a typed configuration loader so that credentials are never hard-coded in test files.
6. THE Code_Generator SHALL include UI tests for browser-based interactions and API tests (using Playwright's `request` context) where the requirements reference API endpoints.
7. THE Code_Generator SHALL configure Allure reporting as the sole reporter in the Playwright configuration; THE Code_Generator SHALL NOT configure Playwright's built-in HTML reporter.
8. THE Code_Generator SHALL configure Playwright to capture screenshots and traces on test failure.
9. THE Code_Generator SHALL annotate each test with the corresponding Jira test case ID using an Allure label so that reports link back to Jira tickets.
10. WHEN code generation is complete, THE Agent SHALL run the generated tests using the Playwright test runner and SHALL capture and display the actual pass, fail, and skip counts on the Dashboard.
11. WHEN test results are available, THE Agent SHALL categorize each failure as one of: application bug, automation script failure, or environment problem, and SHALL display the category alongside the failure evidence on the Dashboard.
12. WHEN a test fails, THE Agent SHALL preserve the full failure evidence (error message, screenshot, trace file path) in the State_Store and SHALL NOT remove or suppress failing tests from the results display.

---

### Requirement 6: GitHub Push Approval Gate

**User Story:** As a QA engineer, I want to review a full summary of changes before the Agent pushes anything to GitHub, so that I can verify the commit content and prevent accidental overwrites or secret leaks.

#### Acceptance Criteria

1. WHEN test execution after code generation is complete, THE Agent SHALL present on the Dashboard: the list of changed files, a diff summary, the test results including all failures, the target repository URL, the target branch name, and the proposed commit message.
2. THE Agent SHALL present an Approval_Gate with the prompt: "May I push these changes to GitHub?"
3. WHEN the user approves the GitHub push Approval_Gate, THE GitHub_Client SHALL stage and commit only the generated automation files and configuration templates, using the approved commit message, and SHALL push to the configured branch.
4. WHEN preparing the commit, THE GitHub_Client SHALL verify that no file staged for commit contains any secret value from the Credential_Store, and IF a secret is detected, THEN THE Agent SHALL abort the push, report the affected file and secret type on the Dashboard, and require the user to resolve the issue before re-attempting.
5. WHILE the GitHub push Approval_Gate has not been approved, THE GitHub_Client SHALL NOT perform any git operations against the remote repository.
6. WHEN the Agent is restarted after a successful push that was already recorded in the State_Store, THE GitHub_Client SHALL NOT push the same commit again.

---

### Requirement 7: Docker and Jenkins Pipeline Setup

**User Story:** As a QA engineer, I want the Agent to configure a Docker-based Jenkins pipeline automatically, so that my tests run in a reproducible, isolated environment on every commit.

#### Acceptance Criteria

1. WHEN the GitHub push is confirmed in the State_Store, THE Agent SHALL inspect the host system for existing Docker and Jenkins installations before creating any new configuration.
2. WHERE an existing Jenkins installation is detected, THE Agent SHALL reuse it rather than installing a new instance.
3. WHEN the Agent is about to install new software or modify Jenkins or system configuration, THE Agent SHALL display a detailed setup plan on the Dashboard and SHALL present an Approval_Gate before executing any installation or configuration change.
4. WHEN the user approves the setup plan, THE Agent SHALL create a `Dockerfile` and a `Jenkinsfile` in the repository root that run Playwright tests inside an isolated Docker container and publish the Allure report as a Jenkins build artifact.
5. THE Jenkins_Client SHALL configure all credentials (Jira API token, GitHub PAT) in Jenkins Credentials Manager using the Jenkins API and SHALL NOT place any secret value in the `Jenkinsfile` or `Dockerfile`.
6. THE Pipeline SHALL preserve failing tests in the final Jenkins build status so that a build with test failures exits with a non-zero status code.
7. THE Pipeline SHALL clean up temporary containers after each build run but SHALL retain the Allure report artifacts in Jenkins.
8. WHEN the Pipeline configuration is complete, THE Jenkins_Client SHALL trigger an initial build and SHALL display the Jenkins build URL on the Dashboard.

---

### Requirement 8: Pipeline Execution and Results Display

**User Story:** As a QA engineer, I want to see live Jenkins build status and full results on the Dashboard, so that I can monitor pipeline health and act on failures immediately.

#### Acceptance Criteria

1. WHEN a Jenkins build is triggered, THE Jenkins_Client SHALL poll the Jenkins API and update the Dashboard with the build number, build URL, and current status (queued, running, success, unstable, failed) at a maximum polling interval of 10 seconds.
2. WHEN a Jenkins build completes, THE Agent SHALL display on the Dashboard: the final build status, pass count, fail count, skip count, Allure report link, and failure evidence for each failed test.
3. WHEN a Jenkins build fails due to a test failure, THE Agent SHALL display suggested next actions (re-run failed tests, inspect Allure report, review failure evidence) on the Dashboard.
4. IF the Jenkins_Client cannot reach the Jenkins API for more than 60 seconds, THEN THE Agent SHALL display a connectivity warning on the Dashboard and SHALL continue polling until the connection is restored or the user cancels.

---

### Requirement 9: React Dashboard

**User Story:** As a QA engineer, I want a web dashboard on localhost:3000 that shows all project state and surfaces approval buttons, so that I can manage the entire QA workflow from a single UI.

#### Acceptance Criteria

1. THE Dashboard SHALL be served by the Agent on localhost:3000 and SHALL be accessible from a standard web browser without authentication.
2. THE Dashboard SHALL contain the following sections: Project & Integration Settings, Test Cases & Jira Ticket Links, Approval Gates (code generation and GitHub push), Code Changes & Test Results, Jenkins Build Status & Reports, and Activity History.
3. WHEN any Agent workflow step updates its state, THE Dashboard SHALL reflect the updated state within 5 seconds without requiring a full page reload.
4. THE Dashboard SHALL display Approval_Gate buttons for the code generation step and the GitHub push step, and each button SHALL be active only when the Agent is waiting for that specific approval.
5. THE Dashboard SHALL provide Cancel, Retry, and Resume controls for each workflow step so that the user can stop a running step, retry a failed step, or resume an interrupted workflow.
6. THE Dashboard SHALL display an Activity History log showing each completed and failed Agent action with a timestamp.
7. WHEN the user modifies Project & Integration Settings on the Dashboard, THE Agent SHALL validate the changes before saving them to Project_Config and SHALL NOT overwrite credential values through the Dashboard UI (credentials are managed via the Credential_Store only).

---

### Requirement 10: State Persistence and Idempotent Recovery

**User Story:** As a QA engineer, I want the Agent to save progress continuously so that a restart does not duplicate work or lose results, and I can resume exactly where the workflow stopped.

#### Acceptance Criteria

1. THE Agent SHALL write each workflow step's completion status and output to the State_Store immediately upon completion so that no completed work is lost if the Agent process terminates unexpectedly.
2. WHEN the Agent starts and the State_Store contains a completed step, THE Agent SHALL skip that step and resume from the first incomplete step.
3. WHEN the Agent resumes a step that was interrupted mid-execution (e.g., partial Jira ticket creation), THE Agent SHALL complete only the remaining items and SHALL NOT re-execute items already recorded as complete in the State_Store.
4. FOR ALL workflow steps that write to external systems (Jira, GitHub, Jenkins), re-running the step after a recorded completion SHALL produce the same observable outcome as the original run without creating duplicates (idempotence property).
5. THE Agent SHALL store all State_Store files in a `.kiro-state/` directory within the project workspace and SHALL NOT store state in a location that is committed to the Git repository by default.

---

### Requirement 11: Ollama Local AI Integration

**User Story:** As a QA engineer, I want the Agent to use a locally-running Ollama model for AI inference, so that I do not depend on or pay for any external AI API service.

#### Acceptance Criteria

1. THE Agent SHALL use Ollama as the sole AI inference provider for test case analysis and code generation, with no dependency on any paid external AI API.
2. WHEN the Agent starts, THE Agent SHALL check that the Ollama service is reachable at the configured endpoint and SHALL display the connection status and detected model names on the Dashboard.
3. IF the Ollama service is unreachable at startup, THEN THE Agent SHALL display an error message on the Dashboard identifying the configured endpoint, describe the steps to start Ollama, and SHALL NOT proceed to any AI-dependent step until the connection is verified.
4. WHEN the user configures the Ollama endpoint and model name in the Dashboard settings, THE Agent SHALL validate connectivity to the specified endpoint and model before saving the configuration.

---

### Requirement 12: Secure Credential Handling

**User Story:** As a QA engineer, I want all secrets to remain outside code, logs, and version control at all times, so that credentials are never accidentally exposed.

#### Acceptance Criteria

1. THE Credential_Store SHALL store all secret values (API tokens, passwords) using environment variables or the host OS keychain and SHALL NOT write secret values to any file that is tracked by Git.
2. THE Agent SHALL add a `.env` file pattern and the `.kiro-state/` directory to the repository's `.gitignore` file before performing any Git operation.
3. WHEN the Agent logs any event to console output or the Activity History, THE Agent SHALL redact all secret values by replacing them with the string `[REDACTED]`.
4. WHEN the GitHub_Client stages files for a commit, THE Agent SHALL scan each staged file for patterns matching common secret formats (API key patterns, bearer tokens, base64 credentials) and IF a match is found, THEN THE Agent SHALL block the commit and report the finding on the Dashboard.
5. FOR ALL credential values stored in the Credential_Store, retrieving a credential and re-storing it SHALL return the original value unchanged (round-trip property).

---

### Requirement 13: Allure Reporting

**User Story:** As a QA engineer, I want all test results presented exclusively through Allure reports, so that I have a consistent, detailed, and navigable test report for every run.

#### Acceptance Criteria

1. THE Code_Generator SHALL configure `allure-playwright` as the only Playwright reporter and SHALL remove or exclude any configuration that enables the Playwright HTML reporter.
2. WHEN a test run completes, THE Agent SHALL generate the Allure HTML report from the Allure results directory and SHALL make the report accessible via a link on the Dashboard.
3. THE Pipeline SHALL publish the Allure report as a Jenkins build artifact and SHALL display the Allure report link in the Jenkins build summary.
4. WHEN the Allure report is generated, each test entry in the report SHALL include the Jira test case ID as an Allure label so that the report links back to the corresponding Jira ticket.
5. FOR ALL test runs, the Allure report generated from a given set of Allure result files SHALL contain the same number of test entries as the number of tests executed (completeness property).

---

### Requirement 14: Single-Project Operation

**User Story:** As a QA engineer, I want the Agent to manage exactly one project at a time, so that project configurations and test artifacts never intermingle.

#### Acceptance Criteria

1. THE Agent SHALL support exactly one active project at a time, defined by a single Project_Config file.
2. WHEN the user initiates a new project through the Dashboard, THE Agent SHALL archive the current project's State_Store under a timestamped subdirectory before creating a new Project_Config.
3. WHILE a workflow step is in progress for the active project, THE Agent SHALL prevent the user from switching to a different project and SHALL display the reason on the Dashboard.
