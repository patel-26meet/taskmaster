import { describe, expect, it } from 'vitest';
import { isSecretLike, isSecretLikeStrict } from '../../src/glossary/secrets';

const KEY = 'aB3dEfGh1jKlMnOpQrStUvWxYz4567AbCdEfGh89';

describe('isSecretLikeStrict', () => {
  it('drops a bare mixed-case key that the prefix check lets through', () => {
    expect(isSecretLike(`use ${KEY} to call it`)).toBe(false);
    expect(isSecretLikeStrict(`use ${KEY} to call it`)).toBe(true);
  });

  it.each([
    'the api key is Zq81xyzqrstuvwxy',
    'API_KEY: abcdefghijklmnop',
    'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
    'send Authorization: Bearer abc123def456ghi',
    'postgres://admin:hunter2@db.local/app',
    'password=hunter2',
  ])('drops %s', (text) => {
    expect(isSecretLikeStrict(text)).toBe(true);
  });

  it.each([
    'Never add a trailer to a commit.',
    'the ticket 01M76C8GC4JME043FFQQG2JMWD is done',
    'session 3f2b8a52-1c3d-4e5f-9a6b-7c8d9e0f1a2b ended',
    'edit src/learn/CollectorHelperTest123abcdefgh now',
    'class com.example.MyLongClassName123Handler is wrong',
    'commit 9fceb02d0ae598e95dc970b74767f19372d61af7 broke it',
    'the api key rotation is a task',
    'a bearer token is sent in a header',
    'see https://example.com/docs for it',
  ])('keeps %s', (text) => {
    expect(isSecretLikeStrict(text)).toBe(false);
  });

  it('still drops everything the prefix check drops', () => {
    expect(isSecretLikeStrict('key sk-abcdefghijklmnopqrstuv')).toBe(true);
  });
});
