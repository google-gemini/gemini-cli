/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { expandEnvVars } from './envExpansion.js';

describe('expandEnvVars', () => {
  const defaultEnv = {
    USER: 'morty',
    HOME: '/home/morty',
    TEMP: 'C:\\Temp',
    EMPTY: '',
  };

  describe('POSIX behavior (non-Windows)', () => {
    beforeEach(() => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ['$VAR (POSIX)', 'Hello $USER', defaultEnv, 'Hello morty'],
      [
        '${VAR} (POSIX)',
        'Welcome to ${HOME}',
        defaultEnv,
        'Welcome to /home/morty',
      ],
      [
        'should NOT expand %VAR% on non-Windows',
        'Data in %TEMP%',
        defaultEnv,
        'Data in %TEMP%',
      ],
      [
        'mixed formats (only POSIX expanded)',
        '$USER lives in ${HOME} on %TEMP%',
        defaultEnv,
        'morty lives in /home/morty on %TEMP%',
      ],
      [
        'missing variables (POSIX only)',
        'Missing $UNDEFINED and ${NONE} and %MISSING%',
        defaultEnv,
        'Missing  and  and %MISSING%',
      ],
      [
        'empty or undefined values',
        'Value is "$EMPTY"',
        defaultEnv,
        'Value is ""',
      ],
      [
        'original string if no variables',
        'No vars here',
        defaultEnv,
        'No vars here',
      ],
      ['literal values like "1234"', '1234', defaultEnv, '1234'],
      ['empty input string', '', defaultEnv, ''],
      [
        'complex paths',
        '${HOME}/bin:$PATH',
        { ...defaultEnv, PATH: '/usr/bin' },
        '/home/morty/bin:/usr/bin',
      ],
      [
        '__GCLI_EXPAND_TARGET__ collision in env when expanding variables',
        'Hello $USER',
        { ...defaultEnv, __GCLI_EXPAND_TARGET__: 'unexpected override' },
        'Hello morty',
      ],
      [
        '__GCLI_EXPAND_TARGET__ collision in env with literal input',
        'Bearer static-token',
        { ...defaultEnv, __GCLI_EXPAND_TARGET__: 'unexpected override' },
        'Bearer static-token',
      ],
      [
        'cascading __GCLI_EXPAND_TARGET__ collisions in env',
        'Hello $USER',
        {
          ...defaultEnv,
          __GCLI_EXPAND_TARGET__: 'override-base',
          __GCLI_EXPAND_TARGET_0__: 'override-0',
          __GCLI_EXPAND_TARGET_1__: 'override-1',
        },
        'Hello morty',
      ],
      [
        'explicit reference to $__GCLI_EXPAND_TARGET__ in input when defined',
        'Target is $__GCLI_EXPAND_TARGET__ and ${__GCLI_EXPAND_TARGET__}',
        { ...defaultEnv, __GCLI_EXPAND_TARGET__: 'explicit-target' },
        'Target is explicit-target and explicit-target',
      ],
      [
        'explicit reference to $__GCLI_EXPAND_TARGET__ in input when undefined',
        'Target is $__GCLI_EXPAND_TARGET__',
        defaultEnv,
        'Target is ',
      ],
    ])('should handle %s', (_, input, env, expected) => {
      expect(expandEnvVars(input, env)).toBe(expected);
    });

    it('should not mutate the caller-provided env object', () => {
      const callerEnv: Record<string, string | undefined> = {
        USER: 'morty',
        __GCLI_EXPAND_TARGET__: 'existing-value',
        UNDEFINED_KEY: undefined,
      };
      const snapshot = { ...callerEnv };

      expect(expandEnvVars('Hello $USER', callerEnv)).toBe('Hello morty');
      expect(callerEnv).toEqual(snapshot);
      expect('__GCLI_EXPAND_TARGET_0__' in callerEnv).toBe(false);
    });

    it.each([
      [
        '$VAR with $ in host value (database URL)',
        '$DATABASE_URL',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
      [
        '${VAR} with $ in host value (database URL)',
        '${DATABASE_URL}',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
      [
        'host value containing another $VAR reference (no rescanning)',
        '$A',
        { A: '$B', B: 'x' },
        '$B',
      ],
      [
        'host value containing ${VAR} reference (no rescanning)',
        '${A}',
        { A: '${USER}', USER: 'morty' },
        '${USER}',
      ],
      [
        'host value containing $$ replacement pattern',
        '$P2',
        { P2: 'pa$$w0rd' },
        'pa$$w0rd',
      ],
      [
        'host value containing $& replacement pattern',
        '$P3',
        { P3: 'pa$&w0rd' },
        'pa$&w0rd',
      ],
      [
        "host value containing $' replacement pattern",
        '$P4',
        { P4: "pa$'w0rd" },
        "pa$'w0rd",
      ],
      [
        'host value containing $` replacement pattern',
        '$P5',
        { P5: 'pa$`w0rd' },
        'pa$`w0rd',
      ],
      [
        'host value containing escaped dollar sequence \\$',
        '$ESC',
        { ESC: 'a\\$b' },
        'a\\$b',
      ],
      [
        'non-Windows leaves %VAR% literal even when value contains $',
        '%DATABASE_URL%',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        '%DATABASE_URL%',
      ],
    ])(
      'should preserve $ in substituted values: %s',
      (_, input, env, expected) => {
        expect(expandEnvVars(input, env)).toBe(expected);
      },
    );

    it.each([
      ['${VAR:-default} when set', '${USER:-fallback}', defaultEnv, 'morty'],
      [
        '${VAR:-default} when empty',
        '${EMPTY:-fallback}',
        defaultEnv,
        'fallback',
      ],
      [
        '${VAR:-default} when unset',
        '${MISSING:-fallback}',
        defaultEnv,
        'fallback',
      ],
      [
        '${VAR:-default} when explicitly undefined',
        '${UNDEF:-fallback}',
        { UNDEF: undefined },
        'fallback',
      ],
      ['${VAR-default} when set', '${USER-fallback}', defaultEnv, 'morty'],
      [
        '${VAR-default} when empty stays empty',
        '${EMPTY-fallback}',
        defaultEnv,
        '',
      ],
      [
        '${VAR-default} when unset',
        '${MISSING-fallback}',
        defaultEnv,
        'fallback',
      ],
      [
        '${VAR-default} when explicitly undefined',
        '${UNDEF-fallback}',
        { UNDEF: undefined },
        'fallback',
      ],
      [
        '${VAR:+alt} when set',
        '${USER:+Bearer }${USER}',
        defaultEnv,
        'Bearer morty',
      ],
      ['${VAR:+alt} when empty', '${EMPTY:+alt}', defaultEnv, ''],
      ['${VAR:+alt} when unset', '${MISSING:+alt}', defaultEnv, ''],
      ['${VAR+alt} when set', '${USER+alt}', defaultEnv, 'alt'],
      ['${VAR+alt} when empty returns alt', '${EMPTY+alt}', defaultEnv, 'alt'],
      ['${VAR+alt} when unset', '${MISSING+alt}', defaultEnv, ''],
      [
        '${VAR+alt} when explicitly undefined',
        '${UNDEF+alt}',
        { UNDEF: undefined },
        '',
      ],
      ['escaped \\$VAR', '\\$USER', defaultEnv, '$USER'],
      ['escaped \\${VAR}', '\\${USER}', defaultEnv, '${USER}'],
      ['double backslash before $VAR', '\\\\$USER', defaultEnv, '\\$USER'],
      [
        'escaped \\$ inside default word',
        '${MISSING:-\\$USER}',
        defaultEnv,
        '$USER',
      ],
      [
        'escaped \\${VAR} inside default word',
        '${MISSING:-\\${USER}}',
        defaultEnv,
        '${USER}',
      ],
      [
        'nested unbraced fallback ${MISSING:-$FALLBACK}',
        '${MISSING:-$FALLBACK}',
        { FALLBACK: 'fb' },
        'fb',
      ],
      [
        'nested braced fallback ${MISSING:-${FALLBACK}}',
        '${MISSING:-${FALLBACK}}',
        { FALLBACK: 'fb' },
        'fb',
      ],
      [
        'deeply nested fallback',
        '${MISSING:-${ALSO_MISSING:-deep}}',
        defaultEnv,
        'deep',
      ],
      [
        'nested fallback whose host value contains $',
        '${MISSING:-$DATABASE_URL}',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
      [
        'nested braced fallback whose host value contains $',
        '${MISSING:-${DATABASE_URL}}',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
      [
        'alternate word referencing host value containing $',
        '${TOKEN:+Bearer $TOKEN}',
        { TOKEN: 'tok$en' },
        'Bearer tok$en',
      ],
      [
        'fallback host value containing closing brace }',
        '${MISSING:-${VAL}}',
        { VAL: 'a}b' },
        'a}b',
      ],
      [
        'balanced literal braces inside default word',
        '${MISSING:-{"user":"$USER"}}',
        defaultEnv,
        '{"user":"morty"}',
      ],
      [
        'default value containing operator characters',
        '${MISSING:-a:b-c+d}',
        defaultEnv,
        'a:b-c+d',
      ],
      ['bare $ at end of string', 'cost $', defaultEnv, 'cost $'],
      ['bare $ followed by space', '$ foo', defaultEnv, '$ foo'],
      ['bare $ followed by digit', '$1', defaultEnv, '$1'],
      ['literal $ before $VAR', '$$USER', defaultEnv, '$morty'],
      ['empty braces ${}', '${}', defaultEnv, '${}'],
      ['unclosed ${VAR', '${UNCLOSED', defaultEnv, '${UNCLOSED'],
      [
        'unclosed outer brace with valid $VAR after',
        '${UNCLOSED $USER',
        defaultEnv,
        '${UNCLOSED morty',
      ],
    ])('should handle POSIX syntax: %s', (_, input, env, expected) => {
      expect(expandEnvVars(input, env)).toBe(expected);
    });

    it('should not leak Object.prototype or inherited properties', () => {
      const inheritedEnv = Object.create({ INHERITED: 'leak' }) as Record<
        string,
        string | undefined
      >;
      inheritedEnv['OWN'] = 'safe';

      expect(expandEnvVars('$toString', {})).toBe('');
      expect(expandEnvVars('${toString}', {})).toBe('');
      expect(expandEnvVars('$valueOf', {})).toBe('');
      expect(expandEnvVars('${hasOwnProperty}', {})).toBe('');
      expect(expandEnvVars('$INHERITED', inheritedEnv)).toBe('');
      expect(expandEnvVars('${INHERITED}', inheritedEnv)).toBe('');
      expect(expandEnvVars('$OWN', inheritedEnv)).toBe('safe');

      const nullProtoEnv = Object.assign(Object.create(null), {
        USER: 'morty',
      }) as Record<string, string | undefined>;
      expect(expandEnvVars('$USER', nullProtoEnv)).toBe('morty');
    });

    it('should expand deeply nested braced defaults without overflowing the call stack', () => {
      const depth = 6000;
      const simpleNested = `${'${A:-'.repeat(depth)}x${'}'.repeat(depth)}`;
      expect(expandEnvVars(simpleNested, {})).toBe('x');

      const framedNested = `${'<${A:-'.repeat(depth)}x${'>}'.repeat(depth)}`;
      expect(expandEnvVars(framedNested, {})).toBe(
        `${'<'.repeat(depth)}x${'>'.repeat(depth)}`,
      );
    });

    it('should preserve large unmatched and invalid braced sequences', () => {
      const unmatched = `${'${'.repeat(20000)}}`;
      expect(expandEnvVars(unmatched, {})).toBe(unmatched);

      const invalidMatched = `${'${1:'.repeat(10000)}${'}'.repeat(10000)}`;
      expect(expandEnvVars(invalidMatched, {})).toBe(invalidMatched);
    });
  });

  describe('Windows behavior', () => {
    beforeEach(() => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ['$VAR (POSIX)', 'Hello $USER', defaultEnv, 'Hello morty'],
      [
        '${VAR} (POSIX)',
        'Welcome to ${HOME}',
        defaultEnv,
        'Welcome to /home/morty',
      ],
      [
        'should expand %VAR% on Windows',
        'Data in %TEMP%',
        defaultEnv,
        'Data in C:\\Temp',
      ],
      [
        'mixed formats (both expanded)',
        '$USER lives in ${HOME} on %TEMP%',
        defaultEnv,
        'morty lives in /home/morty on C:\\Temp',
      ],
      [
        'missing variables (all expanded to empty)',
        'Missing $UNDEFINED and ${NONE} and %MISSING%',
        defaultEnv,
        'Missing  and  and ',
      ],
      [
        '__GCLI_EXPAND_TARGET__ collision in env on Windows',
        '$USER uses %TEMP%',
        { ...defaultEnv, __GCLI_EXPAND_TARGET__: 'unexpected override' },
        'morty uses C:\\Temp',
      ],
      [
        'explicit %__GCLI_EXPAND_TARGET__% on Windows',
        'Target is %__GCLI_EXPAND_TARGET__%',
        { ...defaultEnv, __GCLI_EXPAND_TARGET__: 'win-target' },
        'Target is win-target',
      ],
      [
        '%VAR% with $ in host value (no second-pass stripping)',
        '%DATABASE_URL%',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
      [
        '%VAR% with $$, $&, and \\$ in host values',
        '%P2% %P3% %ESC%',
        { P2: 'pa$$w0rd', P3: 'pa$&w0rd', ESC: 'a\\$b' },
        'pa$$w0rd pa$&w0rd a\\$b',
      ],
      [
        '$VAR whose value looks like %TEMP% is not rescanned',
        '$WIN_LIKE',
        { ...defaultEnv, WIN_LIKE: '%TEMP%' },
        '%TEMP%',
      ],
      [
        'Windows path separator immediately before %VAR%',
        'C:\\Users\\%USER%',
        defaultEnv,
        'C:\\Users\\morty',
      ],
      [
        'POSIX fallback referencing %VAR% whose value contains $',
        '${MISSING:-%DATABASE_URL%}',
        { DATABASE_URL: 'postgres://app:pa$word@db/prod' },
        'postgres://app:pa$word@db/prod',
      ],
    ])('should handle %s', (_, input, env, expected) => {
      expect(expandEnvVars(input, env)).toBe(expected);
    });

    it('should not leak prototype properties through %VAR% on Windows', () => {
      const inheritedEnv = Object.create({ INHERITED: 'leak' }) as Record<
        string,
        string | undefined
      >;

      expect(expandEnvVars('%toString%', {})).toBe('');
      expect(expandEnvVars('%constructor%', {})).toBe('');
      expect(expandEnvVars('%INHERITED%', inheritedEnv)).toBe('');
    });
  });
});
