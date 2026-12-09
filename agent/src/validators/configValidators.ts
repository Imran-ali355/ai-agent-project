/**
 * Config field validators for the QA Automation Agent CONFIG phase.
 *
 * Each named validator returns a ValidationResult. The exported
 * `validateConfigField` dispatcher routes any ConfigField to its
 * corresponding validator.
 *
 * Requirements: 1.3
 */

import type { ConfigField, ValidationResult } from '../types/index';

// ---------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------

/**
 * Accepts any non-empty string after trimming whitespace.
 */
export function validateNonEmpty(value: string, fieldLabel: string): ValidationResult {
  if (value.trim().length === 0) {
    return { valid: false, error: `${fieldLabel} must not be empty.` };
  }
  return { valid: true };
}

/**
 * Accepts a well-formed URL with an http or https scheme.
 * Uses the WHATWG URL constructor for parsing so the same rules
 * apply on every platform.
 */
export function validateUrl(value: string, fieldLabel: string): ValidationResult {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: `${fieldLabel} must not be empty.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: `${fieldLabel} is not a valid URL. Expected format: https://example.com`,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: `${fieldLabel} must use an http or https scheme (got "${parsed.protocol.replace(':', '')}").`,
    };
  }

  return { valid: true };
}

/**
 * Accepts a Jira-style project key: one uppercase ASCII letter followed
 * by one or more uppercase ASCII letters or digits.
 *
 * Pattern: ^[A-Z][A-Z0-9]+$
 */
export function validateProjectKey(value: string, fieldLabel: string): ValidationResult {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: false, error: `${fieldLabel} must not be empty.` };
  }

  const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]+$/;
  if (!PROJECT_KEY_RE.test(trimmed)) {
    return {
      valid: false,
      error:
        `${fieldLabel} must start with an uppercase letter and contain only uppercase letters and digits (e.g. "MYAPP").`,
    };
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Per-field validators
// ---------------------------------------------------------------------------

export function validateApplicationUrl(value: string): ValidationResult {
  return validateUrl(value, 'Application URL');
}

export function validateRequirementsSource(value: string): ValidationResult {
  return validateNonEmpty(value, 'Requirements source');
}

export function validateJiraProjectKey(value: string): ValidationResult {
  return validateProjectKey(value, 'Jira project key');
}

export function validateJiraBaseUrl(value: string): ValidationResult {
  return validateUrl(value, 'Jira base URL');
}

export function validateGithubRepositoryUrl(value: string): ValidationResult {
  return validateUrl(value, 'GitHub repository URL');
}

export function validateGithubTargetBranch(value: string): ValidationResult {
  return validateNonEmpty(value, 'GitHub target branch');
}

export function validateJenkinsBaseUrl(value: string): ValidationResult {
  return validateUrl(value, 'Jenkins base URL');
}

export function validateOllamaEndpoint(value: string): ValidationResult {
  return validateUrl(value, 'Ollama endpoint');
}

export function validateOllamaModel(value: string): ValidationResult {
  return validateNonEmpty(value, 'Ollama model');
}

// Credential fields — stored in the Credential Store, not the config file.
// They are validated only as non-empty strings here because format rules
// for tokens are not reliably checkable client-side and vary by provider.

export function validateJiraApiToken(value: string): ValidationResult {
  return validateNonEmpty(value, 'Jira API token');
}

export function validateGithubPat(value: string): ValidationResult {
  return validateNonEmpty(value, 'GitHub personal access token');
}

export function validateJenkinsApiToken(value: string): ValidationResult {
  return validateNonEmpty(value, 'Jenkins API token');
}

export function validateJiraUserEmail(value: string): ValidationResult {
  return validateNonEmpty(value, 'Jira user email');
}

export function validateJenkinsUser(value: string): ValidationResult {
  return validateNonEmpty(value, 'Jenkins username');
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

/**
 * Routes a ConfigField name to its validator and returns the result.
 * Throws if an unknown field name is provided.
 *
 * Requirements: 1.3
 */
export function validateConfigField(field: ConfigField, value: string): ValidationResult {
  switch (field) {
    case 'applicationUrl':
      return validateApplicationUrl(value);
    case 'requirementsSource':
      return validateRequirementsSource(value);
    case 'jiraProjectKey':
      return validateJiraProjectKey(value);
    case 'jiraBaseUrl':
      return validateJiraBaseUrl(value);
    case 'githubRepositoryUrl':
      return validateGithubRepositoryUrl(value);
    case 'githubTargetBranch':
      return validateGithubTargetBranch(value);
    case 'jenkinsBaseUrl':
      return validateJenkinsBaseUrl(value);
    case 'ollamaEndpoint':
      return validateOllamaEndpoint(value);
    case 'ollamaModel':
      return validateOllamaModel(value);
    case 'jiraApiToken':
      return validateJiraApiToken(value);
    case 'githubPat':
      return validateGithubPat(value);
    case 'jenkinsApiToken':
      return validateJenkinsApiToken(value);
    case 'jiraUserEmail':
      return validateJiraUserEmail(value);
    case 'jenkinsUser':
      return validateJenkinsUser(value);
    default: {
      // TypeScript exhaustiveness guard — should never be reached at runtime.
      const exhaustiveCheck: never = field;
      throw new Error(`Unknown config field: ${String(exhaustiveCheck)}`);
    }
  }
}
