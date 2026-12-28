import { describe, expect, it } from 'vitest';
import { isSecretLike } from '../../src/glossary/secrets';

describe('isSecretLike', () => {
  it.each([
    'use npm_abcdef1234567890 to publish',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'gho_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefgh',
    'key sk-abcdefghijklmnopqrstuv',
    'sk-ant-api03-abcdefghij',
    'apikey_9f8e7d6c5b',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-123456789012-abcdef',
    'xoxa-123456789012-abcdef',
    'xoxp-123456789012-abcdef',
    '-----BEGIN RSA PRIVATE KEY-----',
    'password=hunter2',
    'DB_PASSWD: hunter2',
    'my secret = abc',
    'token: abc123',
  ])('flags %s', (text) => {
    expect(isSecretLike(text)).toBe(true);
  });

  it.each(['the token field on the form', 'why can he not find a task', 'a secret garden', 'skip the ask-user step'])('lets %s through', (text) => {
    expect(isSecretLike(text)).toBe(false);
  });
});
