/**
 * Unit tests for configValidators.ts
 *
 * Covers every field type: valid URL, malformed URL, wrong scheme, empty string,
 * valid project key, and invalid project key variants.
 *
 * Requirements: 1.3
 */

import { describe, it, expect } from 'vitest';
import {
  validateApplicationUrl,
  validateRequirementsSource,
  validateJiraProjectKey,
  validateJiraBaseUrl,
  validateGithubRepositoryUrl,
  validateGithubTargetBranch,
  validateJenkinsBaseUrl,
  validateOllamaEndpoint,
  validateOllamaModel,
  validateJiraApiToken,
  validateGithubPat,
  validateJenkinsApiToken,
  validateJiraUserEmail,
  validateJenkinsUser,
  validateConfigField,
} from './configValidators';

// ---------------------------------------------------------------------------
// URL validators (applicationUrl, jiraBaseUrl, githubRepositoryUrl,
//                 jenkinsBaseUrl, ollamaEndpoint)
// ---------------------------------------------------------------------------

const URL_VALIDATORS = [
  { name: 'applicationUrl', fn: validateApplicationUrl },
  { name: 'jiraBaseUrl', fn: validateJiraBaseUrl },
  { name: 'githubRepositoryUrl', fn: validateGithubRepositoryUrl },
  { name: 'jenkinsBaseUrl', fn: validateJenkinsBaseUrl },
  { name: 'ollamaEndpoint', fn: validateOllamaEndpoint },
] as const;

for (const { name, fn } of URL_VALIDATORS) {
  describe(`${name} (URL validator)`, () => {
    it('accepts a valid https URL', () => {
      expect(fn('https://example.com').valid).toBe(true);
    });

    it('accepts a valid http URL', () => {
      expect(fn('http://localhost:8080').valid).toBe(true);
    });

    it('accepts a URL with path and query string', () => {
      expect(fn('https://myorg.atlassian.net/jira?foo=bar').valid).toBe(true);
    });

    it('rejects an empty string', () => {
      const result = fn('');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects a whitespace-only string', () => {
      const result = fn('   ');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects a plain hostname with no scheme', () => {
      const result = fn('example.com');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects a non-URL string', () => {
      const result = fn('not a url at all');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects a ftp:// URL (wrong scheme)', () => {
      const result = fn('ftp://files.example.com');
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/http/i);
    });
  });
}

// ---------------------------------------------------------------------------
// Non-empty string validators (requirementsSource, githubTargetBranch,
//                               ollamaModel, credential fields)
// ---------------------------------------------------------------------------

const NON_EMPTY_VALIDATORS = [
  { name: 'requirementsSource',   fn: validateRequirementsSource },
  { name: 'githubTargetBranch',   fn: validateGithubTargetBranch },
  { name: 'ollamaModel',          fn: validateOllamaModel },
  { name: 'jiraApiToken',         fn: validateJiraApiToken },
  { name: 'githubPat',            fn: validateGithubPat },
  { name: 'jenkinsApiToken',      fn: validateJenkinsApiToken },
  { name: 'jiraUserEmail',        fn: validateJiraUserEmail },
  { name: 'jenkinsUser',          fn: validateJenkinsUser },
] as const;

for (const { name, fn } of NON_EMPTY_VALIDATORS) {
  describe(`${name} (non-empty validator)`, () => {
    it('accepts a non-empty string', () => {
      expect(fn('some-value').valid).toBe(true);
    });

    it('accepts a string with internal spaces', () => {
      expect(fn('my value here').valid).toBe(true);
    });

    it('rejects an empty string', () => {
      const result = fn('');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects a whitespace-only string', () => {
      const result = fn('   \t\n');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });
  });
}

// requirementsSource also accepts file paths and URLs
describe('requirementsSource accepts both URLs and file paths', () => {
  it('accepts a local Windows path', () => {
    expect(validateRequirementsSource('C:\\Users\\user\\requirements.md').valid).toBe(true);
  });

  it('accepts a posix file path', () => {
    expect(validateRequirementsSource('/home/user/requirements.md').valid).toBe(true);
  });

  it('accepts an https URL', () => {
    expect(validateRequirementsSource('https://docs.example.com/requirements').valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Project key validator
// ---------------------------------------------------------------------------

describe('validateJiraProjectKey', () => {
  it('accepts a simple all-letter key', () => {
    expect(validateJiraProjectKey('MYAPP').valid).toBe(true);
  });

  it('accepts a key with digits after the first letter', () => {
    expect(validateJiraProjectKey('APP2').valid).toBe(true);
  });

  it('accepts a minimal two-character key', () => {
    expect(validateJiraProjectKey('AB').valid).toBe(true);
  });

  it('accepts a long mixed key', () => {
    expect(validateJiraProjectKey('PROJ123').valid).toBe(true);
  });

  it('rejects an empty string', () => {
    const result = validateJiraProjectKey('');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a single-character key (requires at least two characters)', () => {
    // ^[A-Z][A-Z0-9]+$ requires one uppercase letter PLUS one or more more chars
    const result = validateJiraProjectKey('A');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a key starting with a digit', () => {
    const result = validateJiraProjectKey('1APP');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a key with lowercase letters', () => {
    const result = validateJiraProjectKey('MyApp');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a key with hyphens', () => {
    const result = validateJiraProjectKey('MY-APP');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('rejects a key with spaces', () => {
    const result = validateJiraProjectKey('MY APP');
    expect(result.valid).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('trims surrounding whitespace before testing', () => {
    // Leading/trailing spaces should not make a valid key fail
    expect(validateJiraProjectKey('  MYAPP  ').valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Dispatcher (validateConfigField)
// ---------------------------------------------------------------------------

describe('validateConfigField dispatcher', () => {
  it('routes applicationUrl to the URL validator', () => {
    expect(validateConfigField('applicationUrl', 'https://staging.myapp.com').valid).toBe(true);
    expect(validateConfigField('applicationUrl', 'not-a-url').valid).toBe(false);
  });

  it('routes requirementsSource to the non-empty validator', () => {
    expect(validateConfigField('requirementsSource', 'https://docs.example.com').valid).toBe(true);
    expect(validateConfigField('requirementsSource', '').valid).toBe(false);
  });

  it('routes jiraProjectKey to the project-key validator', () => {
    expect(validateConfigField('jiraProjectKey', 'PROJ').valid).toBe(true);
    expect(validateConfigField('jiraProjectKey', 'proj').valid).toBe(false);
  });

  it('routes jiraBaseUrl to the URL validator', () => {
    expect(validateConfigField('jiraBaseUrl', 'https://myorg.atlassian.net').valid).toBe(true);
  });

  it('routes githubRepositoryUrl to the URL validator', () => {
    expect(validateConfigField('githubRepositoryUrl', 'https://github.com/org/repo').valid).toBe(true);
  });

  it('routes githubTargetBranch to the non-empty validator', () => {
    expect(validateConfigField('githubTargetBranch', 'main').valid).toBe(true);
    expect(validateConfigField('githubTargetBranch', '').valid).toBe(false);
  });

  it('routes jenkinsBaseUrl to the URL validator', () => {
    expect(validateConfigField('jenkinsBaseUrl', 'http://localhost:8080').valid).toBe(true);
  });

  it('routes ollamaEndpoint to the URL validator', () => {
    expect(validateConfigField('ollamaEndpoint', 'http://localhost:11434').valid).toBe(true);
  });

  it('routes ollamaModel to the non-empty validator', () => {
    expect(validateConfigField('ollamaModel', 'llama3.2').valid).toBe(true);
    expect(validateConfigField('ollamaModel', '').valid).toBe(false);
  });

  it('routes credential fields to the non-empty validator', () => {
    for (const field of ['jiraApiToken', 'githubPat', 'jenkinsApiToken', 'jiraUserEmail', 'jenkinsUser'] as const) {
      expect(validateConfigField(field, 'somevalue').valid).toBe(true);
      expect(validateConfigField(field, '').valid).toBe(false);
    }
  });
});
