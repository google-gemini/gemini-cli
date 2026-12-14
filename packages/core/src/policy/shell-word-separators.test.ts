/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as shellParse } from 'shell-quote';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Tree } from 'web-tree-sitter';
import { PolicyEngine } from './policy-engine.js';
import { ApprovalMode, PolicyDecision, type PolicyRule } from './types.js';
import { buildArgsPatterns } from './utils.js';
import { SafeRegExp } from './safe-regex.js';
import { NoopSandboxManager } from '../services/sandboxManager.js';
import {
  isKnownSafeCommand,
  isStrictlyApproved as isStrictlyApprovedArgs,
} from '../sandbox/utils/commandSafety.js';
import { isStrictlyApproved } from '../sandbox/utils/commandUtils.js';
import {
  commandInvokesExecutable,
  detectCommandSubstitution,
  getCommandRoots,
  hasRedirection,
  hasUnresolvedShellExpansion,
  initializeShellParsers,
  parseCommandDetails,
  stripShellWrapper,
} from '../utils/shell-utils.js';

// These cases describe bash semantics. Report a POSIX platform on every host
// so that the shell configuration resolves to bash.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: {
      ...actual,
      platform: () => 'linux',
    },
    platform: () => 'linux',
  };
});

// Mirrors the default `run_shell_command` rule in `policies/write.toml`.
const DEFAULT_SHELL_RULE: PolicyRule = {
  toolName: 'run_shell_command',
  decision: PolicyDecision.ASK_USER,
  priority: 1.01,
  interactive: true,
};

const FORM_FEED = '\f';
const VERTICAL_TAB = '\v';
const CARRIAGE_RETURN = '\r';

const FIND = 'find . -maxdepth 0 -name';
const TRAILING = 'touch marker.txt';

// Bash keeps `x<separator>#` as one word, so it also runs the trailing command.
const withTrailingCommand = (separator: string) =>
  `${FIND} x${separator}# ; ${TRAILING}`;

const NON_BLANK_SEPARATORS: Array<[string, string]> = [
  ['form feed', FORM_FEED],
  ['vertical tab', VERTICAL_TAB],
  ['carriage return', CARRIAGE_RETURN],
];

// Bash removes `\<newline>` and keeps `\<tab>` as a literal tab, so `#` doesn't
// start a word. A backslash before `\r\n` quotes the carriage return, and the
// newline ends the command. In each case, bash also runs the trailing command.
const ECHO_TRAILING_CASES: Array<[string, string]> = [
  [
    'a trailing command after # and an escaped newline',
    `echo x\\\n# ; ${TRAILING}`,
  ],
  [
    'a trailing command after # and an escaped tab',
    `echo x\\\t# ; ${TRAILING}`,
  ],
  [
    'a trailing command after a backslash and a Windows line ending',
    `echo ok \\\r\n${TRAILING}`,
  ],
];

// Each case above, with the tool of the visible command and with another tool.
const ECHO_SANDBOX_CASES: Array<[string, string[], string]> =
  ECHO_TRAILING_CASES.flatMap(([name, command]) =>
    [['echo'], ['npm']].map((approvedTools): [string, string[], string] => [
      name,
      approvedTools,
      command,
    ]),
  );

// Bash keeps `data<form feed>#` as one word, so it also redirects the output.
const REDIRECTION_AFTER_FORM_FEED = 'echo data\f# > out.txt';

// Bash joins `foo<character>` and `bar` into one argument.
const JOINED_WORD_CASES: Array<[string, string]> = [
  ['a carriage return before the backslash', 'echo foo\r\\\nbar'],
  ['a non-breaking space before the backslash', 'echo foo\u00a0\\\nbar'],
  ['a form feed after the newline', 'echo foo\\\n\fbar'],
];

// Bash closes an array only before a word boundary, so `a=(1)#` is one word,
// and bash also runs the trailing command.
const ARRAY_TRAILING_CASES: Array<[string, string]> = [
  ['a trailing command after # and an array', `echo ok ; a=(1)# ; ${TRAILING}`],
  [
    'a trailing command after # and an empty array',
    `echo ok ; a=()# ; ${TRAILING}`,
  ],
];

// These parentheses end a construct, so bash starts a comment at `#`.
const CLOSING_PARENTHESIS_COMMENTS: Array<[string, string]> = [
  ['a subshell', '(echo ok)# note'],
  ['a function definition', 'f()# note\n{ :; }'],
  ['a case pattern', 'case x in x)# note\n;; esac'],
  ['an arithmetic for loop', 'for ((i=0;i<1;i++))# note\ndo :; done'],
];

// Bash parses a command substitution again, also inside double quotes or a
// heredoc, so a backslash before `\r\n` there also ends the inner command.
const NESTED_LINE_ENDING_CASES: Array<[string, string]> = [
  ['a quoted command substitution', `echo "$(echo ok \\\r\n${TRAILING})"`],
  ['a quoted backtick substitution', `echo "\`echo ok \\\r\n${TRAILING}\`"`],
  [
    'a command substitution in a heredoc',
    `cat <<EOF\n$(echo ok \\\r\n${TRAILING})\nEOF`,
  ],
];

// Bash keeps a form feed, a vertical tab, or a carriage return in the word.
const CONTROL_CHARACTER_WORD_CASES: Array<[string, string]> = [
  ['a form feed inside a word', 'cat foo\fbar'],
  ['a vertical tab inside a word', 'cat foo\vbar'],
  ['a carriage return inside a word', 'cat foo\rbar'],
  ['a form feed as a word', 'cat \f'],
];

// Bash splits words only at spaces, tabs, and newlines, so it keeps other
// whitespace, such as a no-break space, inside the word.
const UNICODE_WHITESPACE_WORD_CASES: Array<[string, string]> = [
  ['a no-break space inside a word', 'cat a\u00a0b'],
  ['a no-break space before a command name', '\u00a0ls -la'],
  ['an ideographic space inside a word', 'cat a\u3000b'],
  ['a byte order mark before a command name', '\ufeffls'],
];

// Bash runs backtick substitutions in an unquoted heredoc and in a parameter
// expansion, which the parser keeps as plain text.
const BACKTICK_TEXT_CASES: Array<[string, string]> = [
  ['backticks in an unquoted heredoc', `cat <<EOF\n\`${TRAILING}\`\nEOF`],
  [
    'backticks in an unquoted heredoc that strips tabs',
    `cat <<-EOF\n\t\`${TRAILING}\`\n\tEOF`,
  ],
  [
    'backticks in a quoted parameter expansion',
    `echo "\${x:-\`${TRAILING}\`}"`,
  ],
  [
    'backticks in an unquoted parameter expansion',
    `echo \${x:-\`${TRAILING}\`}`,
  ],
  [
    'backticks in a nested parameter expansion',
    `echo "\${x:-\${y:-\`${TRAILING}\`}}"`,
  ],
];

// Bash also runs substitutions in single quotes inside a double-quoted
// parameter expansion, in parameter expansion patterns, and in `[[ ]]`
// regular expressions. The parser keeps them as plain text.
const PATTERN_SUBSTITUTION_CASES: Array<[string, string]> = [
  [
    'backticks in single quotes inside a quoted parameter expansion',
    `echo "\${x:-'\`${TRAILING}\`'}"`,
  ],
  [
    'a command substitution in single quotes inside a quoted parameter expansion',
    `echo "\${x:-'$(${TRAILING})'}"`,
  ],
  ['backticks in a parameter expansion pattern', `echo \${x#\`${TRAILING}\`}`],
  [
    'a command substitution in a parameter expansion pattern',
    `echo \${x%$(${TRAILING})}`,
  ],
  ['backticks in a regular expression', '[[ $x =~ `id` ]]'],
];

// Bash removes the quotes from a heredoc delimiter and ends the heredoc at
// the first matching line. The parser keeps quotes that don't wrap the whole
// delimiter, so it reads the next lines as heredoc text.
const PARTIALLY_QUOTED_HEREDOC_CASES: Array<[string, string]> = [
  [
    'a heredoc delimiter with quotes inside it',
    `cat <<E'OF'\nok\nEOF\n${TRAILING}\nE'OF'`,
  ],
  [
    'a heredoc delimiter with double quotes inside it',
    `cat <<E"OF"\nok\nEOF\n${TRAILING}\nE"OF"`,
  ],
  [
    'a heredoc delimiter with trailing empty quotes',
    `cat <<EOF''\nok\nEOF\n${TRAILING}\nEOF''`,
  ],
  [
    'an ANSI-C quoted heredoc delimiter',
    `cat <<$'EOF'\nok\nEOF\n${TRAILING}\n$'EOF'`,
  ],
];

// Backticks that bash keeps as text.
const LITERAL_BACKTICK_CASES: Array<[string, string]> = [
  [
    'backticks in a heredoc with a single-quoted delimiter',
    `cat <<'EOF'\n\`${TRAILING}\`\nEOF`,
  ],
  [
    'backticks in a heredoc with a double-quoted delimiter',
    `cat <<"EOF"\n\`${TRAILING}\`\nEOF`,
  ],
  [
    'backticks in a heredoc with an escaped delimiter',
    `cat <<\\EOF\n\`${TRAILING}\`\nEOF`,
  ],
  [
    'escaped backticks in an unquoted heredoc',
    `cat <<EOF\n\\\`${TRAILING}\\\`\nEOF`,
  ],
  ['a carriage return in an unquoted heredoc', 'cat <<EOF\nok\r\nEOF'],
  ['escaped backticks in a parameter expansion', 'echo "${x:-\\`date\\`}"'],
  ['single-quoted backticks in a parameter expansion', "echo ${x:-'`date`'}"],
];

// Cases that the parse result now reports as errors.
const PARSE_ERROR_CASES: Array<[string, string]> = [
  ...ARRAY_TRAILING_CASES,
  ...NESTED_LINE_ENDING_CASES,
  ...CONTROL_CHARACTER_WORD_CASES,
  ...UNICODE_WHITESPACE_WORD_CASES,
  ...BACKTICK_TEXT_CASES,
  ...PATTERN_SUBSTITUTION_CASES,
  ...PARTIALLY_QUOTED_HEREDOC_CASES,
];

// Text that keeps a carriage return or a form feed in both bash and the parser.
const LITERAL_CONTROL_CHARACTER_CASES: Array<[string, string]> = [
  [
    'a backslash and a Windows line ending in single quotes',
    "echo 'foo\\\r\nbar'",
  ],
  [
    'a backslash and a Windows line ending in a comment',
    'echo ok # note \\\r\n',
  ],
  ['a form feed in double quotes', 'echo "a\fb"'],
];

// A command-prefix rule, like the ones that "Allow always" creates.
const prefixRule = (prefix: string, decision: PolicyDecision): PolicyRule => {
  const [pattern] = buildArgsPatterns(undefined, prefix);
  if (pattern === undefined) {
    throw new Error(`No args pattern for the ${prefix} prefix`);
  }
  return {
    toolName: 'run_shell_command',
    argsPattern: SafeRegExp.compile(pattern),
    decision,
    priority: 4.1,
  };
};

describe('bash word separators in shell policy checks', () => {
  let workspace: string;
  let findPrefixRule: PolicyRule;
  let echoPrefixRule: PolicyRule;
  let denyTouchRule: PolicyRule;

  beforeAll(async () => {
    await initializeShellParsers();
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gcli-separators-'));
    findPrefixRule = prefixRule('find', PolicyDecision.ALLOW);
    echoPrefixRule = prefixRule('echo', PolicyDecision.ALLOW);
    // An explicit user rule that denies `touch`.
    denyTouchRule = prefixRule('touch', PolicyDecision.DENY);
  });

  afterAll(() => {
    if (workspace) {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  // Returns the policy decision only. The command is never executed.
  const decide = async (
    command: string,
    options: {
      rules?: PolicyRule[];
      nonInteractive?: boolean;
      approvalMode?: ApprovalMode;
    } = {},
  ): Promise<PolicyDecision> => {
    const engine = new PolicyEngine({
      rules: options.rules ?? [DEFAULT_SHELL_RULE],
      approvalMode: options.approvalMode ?? ApprovalMode.DEFAULT,
      nonInteractive: options.nonInteractive ?? false,
      sandboxManager: new NoopSandboxManager({ workspace }),
    });
    const { decision } = await engine.check(
      { name: 'run_shell_command', args: { command, dir_path: workspace } },
      undefined,
    );
    return decision;
  };

  describe('hasUnresolvedShellExpansion', () => {
    it.each(NON_BLANK_SEPARATORS)(
      'reports # after a %s, which bash keeps inside the word',
      (_name, separator) => {
        expect(
          hasUnresolvedShellExpansion(withTrailingCommand(separator)),
        ).toBe(true);
      },
    );

    it.each([
      ['form feed', FORM_FEED],
      ['vertical tab', VERTICAL_TAB],
    ])(
      'reports a line continuation after a %s, which joins words in bash',
      (_name, separator) => {
        expect(hasUnresolvedShellExpansion(`echo foo${separator}\\\nbar`)).toBe(
          true,
        );
      },
    );

    it('reports # after a form feed that follows non-ASCII text', () => {
      expect(hasUnresolvedShellExpansion('echo € x\f#note')).toBe(true);
    });

    it.each([
      ['space', ' '],
      ['tab', '\t'],
      ['newline', '\n'],
    ])('keeps # after a %s as a comment', (_name, separator) => {
      expect(hasUnresolvedShellExpansion(`${FIND} x${separator}# note`)).toBe(
        false,
      );
    });

    it('keeps a comment after non-ASCII text as a comment', () => {
      expect(hasUnresolvedShellExpansion('echo € x #note')).toBe(false);
    });

    it('keeps a line continuation between separate words', () => {
      expect(hasUnresolvedShellExpansion('echo foo \\\nbar')).toBe(false);
    });

    it('reports a backslash before a Windows line ending, which ends the command in bash', () => {
      expect(hasUnresolvedShellExpansion('echo foo \\\r\nnpm --version')).toBe(
        true,
      );
    });

    it('reports # after an escaped tab, which bash keeps inside the word', () => {
      expect(hasUnresolvedShellExpansion(`echo x\\\t# ; ${TRAILING}`)).toBe(
        true,
      );
    });

    it.each(JOINED_WORD_CASES)(
      'reports a line continuation with %s, which joins words in bash',
      (_name, command) => {
        expect(hasUnresolvedShellExpansion(command)).toBe(true);
      },
    );

    it('keeps a comment after an escaped backslash as a comment', () => {
      expect(hasUnresolvedShellExpansion('echo x\\\\ # note')).toBe(false);
    });

    // A backslash at the end of a comment is literal, so the next line can
    // start another comment.
    it('keeps a comment after a comment that ends with a backslash', () => {
      const command = '# first note \\\n# second note\necho ok';
      expect(hasUnresolvedShellExpansion(command)).toBe(false);
      expect(parseCommandDetails(command)?.hasError).toBe(false);
    });

    it('keeps an escaped space inside a word', () => {
      expect(hasUnresolvedShellExpansion('cat My\\ Documents')).toBe(false);
      expect(parseCommandDetails('cat My\\ Documents')?.hasError).toBe(false);
    });

    // Bash rejects a subshell as a command argument, so the parse result
    // can't describe what runs.
    it('reports # after a subshell that the parser places in a command', () => {
      expect(hasUnresolvedShellExpansion(`echo (a)# ; ${TRAILING}`)).toBe(true);
    });

    // An unquoted heredoc runs backtick substitutions, which the parser keeps
    // as heredoc text.
    it('reports a backslash and a Windows line ending inside backticks in an unquoted heredoc', () => {
      const command = `cat <<EOF\n\`echo ok \\\r\n${TRAILING}\`\nEOF`;
      expect(hasUnresolvedShellExpansion(command)).toBe(true);
      expect(parseCommandDetails(command)?.hasError).toBe(true);
    });

    it('keeps a carriage return in a quoted heredoc as text', () => {
      const command = "cat <<'EOF'\n`echo ok`\r\nEOF";
      expect(hasUnresolvedShellExpansion(command)).toBe(false);
      expect(parseCommandDetails(command)?.hasError).toBe(false);
    });

    it.each<[string, string]>([
      // Bash keeps `\<tab>` and a word-initial `\<space>` in the word, while
      // the parser drops them and can split the word.
      ['an escaped tab inside a word', 'cat a\\\tb'],
      ['an escaped space at the start of a word', 'cat \\ a'],
      ['an escaped space after a quoted string', 'cat "x"\\ y'],
      ['an escaped space after a variable', 'cat $x\\ y'],
      ...UNICODE_WHITESPACE_WORD_CASES,
      ...BACKTICK_TEXT_CASES,
      ...PATTERN_SUBSTITUTION_CASES,
      ...PARTIALLY_QUOTED_HEREDOC_CASES,
    ])('reports %s', (_name, command) => {
      expect(hasUnresolvedShellExpansion(command)).toBe(true);
      expect(parseCommandDetails(command)?.hasError).toBe(true);
    });

    it.each<[string, string]>([
      ['a no-break space in double quotes', 'cat "a\u00a0b"'],
      ['a no-break space in a comment', 'echo ok # a\u00a0b'],
      ...LITERAL_BACKTICK_CASES,
      ['a parameter expansion pattern without substitutions', 'echo ${x%.txt}'],
      [
        'single quotes inside an unquoted parameter expansion',
        "echo ${x:-'$(date)'}",
      ],
      ['a regular expression without substitutions', '[[ $x =~ ^a ]]'],
      [
        'a heredoc delimiter with an escaped character',
        'cat <<E\\OF\nok\nEOF\necho ok',
      ],
      ['an escaped space in double quotes', 'echo "a\\ b"'],
      ['an escaped space in a comment', 'echo ok # \\ '],
    ])('keeps %s as text', (_name, command) => {
      expect(parseCommandDetails(command)?.hasError).toBe(false);
    });

    // Bash reads an escaped blank in a `[[ ]]` pattern as a literal blank,
    // and the parser keeps it in the pattern.
    it.each<[string, string]>([
      ['a regular expression', '[[ $x =~ foo\\ bar ]]'],
      ['a regular expression with an escaped tab', '[[ $x =~ foo\\\tbar ]]'],
      ['a glob pattern', '[[ $x == foo\\ * ]]'],
    ])('keeps an escaped blank in %s', (_name, command) => {
      expect(parseCommandDetails(command)?.hasError).toBe(false);
    });

    it('keeps # after a semicolon as a comment', () => {
      expect(hasUnresolvedShellExpansion(`${FIND} x;# note`)).toBe(false);
    });

    it.each([...ARRAY_TRAILING_CASES, ...CONTROL_CHARACTER_WORD_CASES])(
      'reports %s',
      (_name, command) => {
        expect(hasUnresolvedShellExpansion(command)).toBe(true);
      },
    );

    it.each(CLOSING_PARENTHESIS_COMMENTS)(
      'keeps # after the closing parenthesis of %s as a comment',
      (_name, command) => {
        expect(hasUnresolvedShellExpansion(command)).toBe(false);
      },
    );

    it.each(LITERAL_CONTROL_CHARACTER_CASES)(
      'keeps %s as literal text',
      (_name, command) => {
        expect(hasUnresolvedShellExpansion(command)).toBe(false);
        expect(parseCommandDetails(command)?.hasError).toBe(false);
      },
    );

    it('reports a carriage return after an escaped backslash, which bash keeps in the word', () => {
      expect(hasUnresolvedShellExpansion('echo ok \\\\\r\n')).toBe(true);
    });
  });

  describe('decisions with the default shell rule', () => {
    it.each([
      ['form feed', FORM_FEED],
      ['vertical tab', VERTICAL_TAB],
    ])(
      'keeps ASK_USER for a line continuation after a %s',
      async (_name, separator) => {
        expect(await decide(`echo foo${separator}\\\nbar`)).toBe(
          PolicyDecision.ASK_USER,
        );
      },
    );

    it.each(NON_BLANK_SEPARATORS)(
      'keeps ASK_USER for bash -lc with a trailing command after # and a %s',
      async (_name, separator) => {
        expect(
          await decide(`bash -lc '${withTrailingCommand(separator)}'`),
        ).toBe(PolicyDecision.ASK_USER);
      },
    );

    it('keeps ASK_USER for a line continuation inside a word', async () => {
      expect(await decide('echo foo\\\nbar')).toBe(PolicyDecision.ASK_USER);
    });

    it('keeps ASK_USER for # inside an unquoted word', async () => {
      expect(await decide(`${FIND} a# -o -exec sh marker.sh \\;`)).toBe(
        PolicyDecision.ASK_USER,
      );
    });

    it('keeps ALLOW for a read-only command with literal arguments', async () => {
      expect(await decide('ls -la')).toBe(PolicyDecision.ALLOW);
    });

    it.each<[string, string]>([
      ['a no-break space before the command name', '\u00a0ls -la'],
      ['backticks in an unquoted heredoc', BACKTICK_TEXT_CASES[0][1]],
      ...CONTROL_CHARACTER_WORD_CASES,
    ])('keeps ASK_USER for %s', async (_name, command) => {
      expect(await decide(command)).toBe(PolicyDecision.ASK_USER);
    });

    it.each<[string, string]>([
      ['before a second command', 'echo foo \\\r\nnpm --version'],
      ['before a trailing command', `echo ok \\\r\n${TRAILING}`],
      ['inside bash -lc', "bash -lc 'ls \\\r\nid'"],
    ])(
      'keeps ASK_USER for a backslash and a Windows line ending %s',
      async (_name, command) => {
        expect(await decide(command)).toBe(PolicyDecision.ASK_USER);
      },
    );

    it.each(JOINED_WORD_CASES)(
      'keeps ASK_USER for a line continuation with %s',
      async (_name, command) => {
        expect(await decide(command)).toBe(PolicyDecision.ASK_USER);
      },
    );

    it.each<[string, string]>([
      [
        'a trailing command after # and a form feed',
        withTrailingCommand(FORM_FEED),
      ],
      ...NON_BLANK_SEPARATORS.map(([name, separator]): [string, string] => [
        `bash -lc with a trailing command after # and a ${name}`,
        `bash -lc '${withTrailingCommand(separator)}'`,
      ]),
      ['a line continuation after a form feed', `echo foo${FORM_FEED}\\\nbar`],
      [
        'a trailing command after a backslash and a Windows line ending',
        `echo ok \\\r\n${TRAILING}`,
      ],
    ])('keeps ASK_USER in auto-edit mode for %s', async (_name, command) => {
      expect(
        await decide(command, { approvalMode: ApprovalMode.AUTO_EDIT }),
      ).toBe(PolicyDecision.ASK_USER);
    });

    it.each<[string, string]>([
      ['a line continuation between separate words', 'echo foo \\\nbar'],
      ['an indented line continuation', 'ls -la \\\n  src'],
      ['a read-only bash -lc script', 'bash -lc "ls -la"'],
      ['a form feed in double quotes', 'echo "a\fb"'],
      [
        'a backslash and a Windows line ending in single quotes',
        "echo 'foo\\\r\nbar'",
      ],
      ['a no-break space in double quotes', 'ls "a\u00a0b"'],
    ])('keeps ALLOW for %s', async (_name, command) => {
      expect(await decide(command)).toBe(PolicyDecision.ALLOW);
    });

    it('keeps ASK_USER for Windows line endings without a backslash', async () => {
      expect(await decide('ls -la\r\n')).toBe(PolicyDecision.ASK_USER);
    });
  });

  describe('decisions with an explicit find prefix rule', () => {
    const rules = () => [DEFAULT_SHELL_RULE, findPrefixRule];

    it.each(NON_BLANK_SEPARATORS)(
      'keeps ASK_USER for a trailing command after # and a %s',
      async (_name, separator) => {
        expect(
          await decide(withTrailingCommand(separator), { rules: rules() }),
        ).toBe(PolicyDecision.ASK_USER);
      },
    );

    it.each([
      ['form feed', FORM_FEED],
      ['carriage return', CARRIAGE_RETURN],
    ])(
      'does not allow a trailing command after # and a %s in non-interactive mode',
      async (_name, separator) => {
        expect(
          await decide(withTrailingCommand(separator), {
            rules: [findPrefixRule],
            nonInteractive: true,
          }),
        ).toBe(PolicyDecision.DENY);
      },
    );

    it('keeps ASK_USER when the trailing command is visible', async () => {
      expect(await decide(`${FIND} x ; ${TRAILING}`, { rules: rules() })).toBe(
        PolicyDecision.ASK_USER,
      );
    });

    it('keeps ALLOW for a single find command', async () => {
      expect(await decide(`${FIND} x`, { rules: rules() })).toBe(
        PolicyDecision.ALLOW,
      );
    });

    it('keeps ALLOW when a space starts a real comment', async () => {
      expect(
        await decide(`${FIND} x # ; ${TRAILING}`, { rules: rules() }),
      ).toBe(PolicyDecision.ALLOW);
    });

    it.each<[string, string]>([
      ...NON_BLANK_SEPARATORS.map(([name, separator]): [string, string] => [
        `a ${name}`,
        `bash -lc '${withTrailingCommand(separator)}'`,
      ]),
      ['an escaped tab', `bash -lc '${FIND} x\\\t# ; ${TRAILING}'`],
    ])(
      'keeps ASK_USER for bash -lc with a trailing command after # and %s',
      async (_name, command) => {
        expect(await decide(command, { rules: rules() })).toBe(
          PolicyDecision.ASK_USER,
        );
      },
    );
  });

  describe('decisions with an explicit echo prefix rule', () => {
    const rules = () => [DEFAULT_SHELL_RULE, echoPrefixRule];
    const cases: Array<[string, string]> = [
      ...ECHO_TRAILING_CASES,
      ['a redirection after # and a form feed', REDIRECTION_AFTER_FORM_FEED],
      ...ARRAY_TRAILING_CASES,
      ...[
        ...NESTED_LINE_ENDING_CASES,
        ...BACKTICK_TEXT_CASES,
        ...PATTERN_SUBSTITUTION_CASES,
      ].filter(([, command]) => command.startsWith('echo')),
    ];

    it.each(cases)('keeps ASK_USER for %s', async (_name, command) => {
      expect(await decide(command, { rules: rules() })).toBe(
        PolicyDecision.ASK_USER,
      );
    });

    it.each(cases)(
      'denies %s in non-interactive mode',
      async (_name, command) => {
        expect(
          await decide(command, {
            rules: [echoPrefixRule],
            nonInteractive: true,
          }),
        ).toBe(PolicyDecision.DENY);
      },
    );

    it('does not allow a trailing command after # and a form feed when a rule denies it', async () => {
      expect(
        await decide(`echo ok${FORM_FEED}# ; ${TRAILING}`, {
          rules: [...rules(), denyTouchRule],
        }),
      ).toBe(PolicyDecision.ASK_USER);
    });

    it('keeps DENY when the denied trailing command is visible', async () => {
      expect(
        await decide(`echo ok ; ${TRAILING}`, {
          rules: [...rules(), denyTouchRule],
        }),
      ).toBe(PolicyDecision.DENY);
    });

    it('keeps ALLOW when a space starts a real comment', async () => {
      expect(await decide('echo ok # note', { rules: rules() })).toBe(
        PolicyDecision.ALLOW,
      );
    });
  });

  describe('sandbox approval in read-only mode', () => {
    // Shell execution sends `bash -c <command>` to the sandbox manager.
    const approve = (command: string, approvedTools: string[]) =>
      isStrictlyApproved(
        { command: 'bash', args: ['-c', command], cwd: workspace, env: {} },
        approvedTools,
      );

    it.each([[['find']], [['npm']]])(
      'does not approve a trailing command after # and a form feed with approvedTools %j',
      async (approvedTools) => {
        expect(
          await approve(withTrailingCommand(FORM_FEED), approvedTools),
        ).toBe(false);
      },
    );

    it('does not approve a visible trailing command', async () => {
      expect(await approve(`${FIND} x ; ${TRAILING}`, ['find'])).toBe(false);
    });

    it('approves a single find command when find is approved', async () => {
      expect(await approve(`${FIND} x`, ['find'])).toBe(true);
    });

    it.each(ECHO_SANDBOX_CASES)(
      'does not approve %s with approvedTools %j',
      async (_name, approvedTools, command) => {
        expect(await approve(command, approvedTools)).toBe(false);
      },
    );

    it('approves a single echo command when echo is approved', async () => {
      expect(await approve('echo ok', ['echo'])).toBe(true);
    });

    // The command safety module has its own variant, which takes the program
    // and its arguments separately.
    const approveArgs = (command: string, approvedTools: string[]) =>
      isStrictlyApprovedArgs(
        'bash',
        ['-c', command],
        approvedTools,
        workspace,
        workspace,
      );

    it.each<[string, string[], string]>([
      ...[['find'], ['npm']].map(
        (approvedTools): [string, string[], string] => [
          'a trailing command after # and a form feed',
          approvedTools,
          withTrailingCommand(FORM_FEED),
        ],
      ),
      ...ECHO_SANDBOX_CASES,
    ])(
      'does not approve the bash -c arguments of %s with approvedTools %j',
      async (_name, approvedTools, command) => {
        expect(await approveArgs(command, approvedTools)).toBe(false);
      },
    );

    it('approves the bash -c arguments of a single echo command when echo is approved', async () => {
      expect(await approveArgs('echo ok', ['echo'])).toBe(true);
    });

    it.each(PARSE_ERROR_CASES)(
      'does not approve %s when every visible tool is approved',
      async (_name, command) => {
        expect(await approve(command, ['cat', 'echo'])).toBe(false);
      },
    );

    // A trailing form feed, vertical tab, or carriage return is a word in bash,
    // so the read-only classifier can't vouch for the command.
    it.each<[string, string]>([
      ['a trailing form feed', 'cat foo\f'],
      ['a trailing vertical tab', 'ls \v'],
      ['a trailing carriage return', 'ls \r'],
    ])(
      'does not approve a read-only command with %s',
      async (_name, command) => {
        expect(await approve(command, ['npm'])).toBe(false);
        expect(await approveArgs(command, ['npm'])).toBe(false);
      },
    );

    it('approves a read-only command with trailing spaces', async () => {
      expect(await approve('ls -la  ', ['npm'])).toBe(true);
    });
  });

  describe('shell parsing helpers', () => {
    it('reports a redirection after # and a form feed', () => {
      expect(hasRedirection(REDIRECTION_AFTER_FORM_FEED)).toBe(true);
    });

    it('does not report a redirection inside a real comment', () => {
      expect(hasRedirection('echo data # > out.txt')).toBe(false);
    });

    it.each<[string, string]>([
      ['# after a form feed', REDIRECTION_AFTER_FORM_FEED],
      ['a plain redirection', 'echo data > out.txt'],
    ])(
      'releases the parse tree after the redirection check for %s',
      (_name, command) => {
        const deleteTree = vi.spyOn(Tree.prototype, 'delete');
        try {
          hasRedirection(command);
          expect(deleteTree).toHaveBeenCalledTimes(1);
        } finally {
          deleteTree.mockRestore();
        }
      },
    );

    it('does not classify bash -lc with a trailing command after # and a form feed as known safe', () => {
      expect(
        isKnownSafeCommand(
          ['bash', '-lc', withTrailingCommand(FORM_FEED)],
          workspace,
          workspace,
        ),
      ).toBe(false);
    });

    it('classifies bash -lc with a single find command as known safe', () => {
      expect(
        isKnownSafeCommand(['bash', '-lc', `${FIND} x`], workspace, workspace),
      ).toBe(true);
    });

    it.each<[string, string]>([
      [
        'a trailing command after # and a form feed',
        withTrailingCommand(FORM_FEED),
      ],
      ...ECHO_TRAILING_CASES,
      ...PARSE_ERROR_CASES,
    ])(
      'reports a parse error and no command roots for %s',
      (_name, command) => {
        expect(parseCommandDetails(command)?.hasError).toBe(true);
        expect(getCommandRoots(command)).toEqual([]);
      },
    );

    it('parses a real comment without an error', () => {
      expect(parseCommandDetails('echo ok # note')?.hasError).toBe(false);
      expect(getCommandRoots('echo ok # note')).toEqual(['echo']);
    });

    it('parses a comment after a subshell without an error', () => {
      expect(parseCommandDetails('(echo ok)# note')?.hasError).toBe(false);
      expect(getCommandRoots('(echo ok)# note')).toEqual(['echo']);
    });

    it('reports a redirection after # when the parse has an error', () => {
      expect(hasRedirection('echo x (a)# > out.txt')).toBe(true);
    });

    it.each<[string, string, string]>([
      ['a leading form feed', '\fls', '\fls'],
      ['a trailing vertical tab', 'ls \v', 'ls \v'],
      ['a trailing carriage return', 'ls\r', 'ls\r'],
      ['spaces, tabs, and newlines', ' \t ls -la \n', 'ls -la'],
    ])(
      'trims only bash blanks from a command with %s',
      (_name, command, expected) => {
        expect(stripShellWrapper(command)).toBe(expected);
      },
    );

    it.each<[string, string, string]>([
      ['bash -c', "bash -c 'ls -la'", 'ls -la'],
      ['cmd /c', 'cmd /c dir', 'dir'],
      ['pwsh -c', 'pwsh -c Get-ChildItem', 'Get-ChildItem'],
    ])('removes the %s wrapper', (_name, command, expected) => {
      expect(stripShellWrapper(command)).toBe(expected);
    });

    it.each<[string, string, string]>([
      ['cmd /c and a leading form feed', 'cmd /c \fdir', '\fdir'],
      ['pwsh -c and a leading form feed', 'pwsh -c \fls', '\fls'],
      ['cmd /c and a trailing vertical tab', 'cmd /c dir\v', 'dir\v'],
      ['pwsh -c and a trailing carriage return', 'pwsh -c ls\r', 'ls\r'],
    ])('trims only bash blanks after %s', (_name, command, expected) => {
      expect(stripShellWrapper(command)).toBe(expected);
    });

    it('reports a redirection after # and an array', () => {
      expect(hasRedirection('echo ok ; a=(1)# > out.txt')).toBe(true);
    });

    it.each<[string, string]>([
      ['a single command', 'echo ok'],
      ['# after a form feed', withTrailingCommand(FORM_FEED)],
      ['a syntax error', 'echo ('],
    ])('releases the parse tree after parsing %s', (_name, command) => {
      const deleteTree = vi.spyOn(Tree.prototype, 'delete');
      try {
        parseCommandDetails(command);
        expect(deleteTree).toHaveBeenCalledTimes(1);
      } finally {
        deleteTree.mockRestore();
      }
    });
  });

  describe('tokenizer contract', () => {
    it('shell-quote starts a comment at # after a form feed', () => {
      expect(shellParse(withTrailingCommand(FORM_FEED))).toContainEqual({
        comment: ` ; ${TRAILING}`,
      });
    });
  });

  describe('wrapper and executable inspection', () => {
    const GIT = new Set(['git']);
    const WRAPPED_SUBSTITUTION = "bash -c 'echo $(id)'";

    it.each<[string, string]>([
      ['# and a form feed', `echo x\f# ; ${WRAPPED_SUBSTITUTION}`],
      ['# and an escaped tab', `echo x\\\t# ; ${WRAPPED_SUBSTITUTION}`],
      [
        'a backslash and a Windows line ending',
        `echo ok \\\r\n${WRAPPED_SUBSTITUTION}`,
      ],
      ['# and a carriage return', `echo x\r# ; ${WRAPPED_SUBSTITUTION}`],
      ['# and a leading form feed', `\f# ; ${WRAPPED_SUBSTITUTION}`],
      [
        '# and a form feed inside a wrapper argument',
        `env FOO=1\f# ${WRAPPED_SUBSTITUTION}`,
      ],
      // In bash, `<#` at the start of a word is a redirection and a comment.
      ['a word that starts with <#', `env <#x ${WRAPPED_SUBSTITUTION}`],
      // Curly quotes are plain characters in bash.
      ['curly quotes', `env X=\f\u2018 ${WRAPPED_SUBSTITUTION} \u2019`],
      // Bash removes an unquoted backslash-newline pair, also before a blank.
      [
        'a line continuation before the command',
        `echo a\fb ; \\\n ${WRAPPED_SUBSTITUTION}`,
      ],
      [
        'a line continuation before a wrapper argument',
        `echo a\fb ; env FOO=1 \\\n ${WRAPPED_SUBSTITUTION}`,
      ],
    ])(
      'detects command substitution in a wrapped command after %s',
      (_name, command) => {
        expect(detectCommandSubstitution(command)).toBe(true);
      },
    );

    it.each<[string, string]>([
      ['# and a form feed', 'echo x\f# ; git push'],
      ['# and an escaped tab', 'echo x\\\t# ; git push'],
      ['a backslash and a Windows line ending', 'echo ok \\\r\ngit push'],
      ['# and a form feed, in a command substitution', 'echo x\f# $(git push)'],
      ['# and a carriage return', 'echo x\r# ; git push'],
      ['# and a leading form feed', '\f# ; git push'],
      ['curly quotes', 'echo a\fb \u2018 ; git push \u2019'],
      // Bash removes an unquoted backslash-newline pair before it splits words.
      ['an unquoted line continuation', 'echo a\fb ; gi\\\nt push'],
      ['a line continuation before the command', 'echo a\fb ; \\\n git push'],
      // Without a syntax tree, the text scanners don't start a comment at `#`
      // after `(`, which is text in arithmetic, `[[ ]]` patterns, and
      // parameter expansion patterns.
      ['# in an arithmetic command', 'echo a\fb ; ((#)) ; git push'],
      ['# in an arithmetic group', 'echo a\fb ; (( 1 + (#) )) ; git push'],
      [
        '# in a regular expression group',
        'echo a\fb ; [[ x =~ (#) ]] ; git push',
      ],
      ['# in an extended glob', 'echo a\fb ; [[ x == @(#) ]] ; git push'],
      ['# in a parameter expansion pattern', 'echo a\fb ${x#(#)} ; git push'],
      ['# at the start of a subshell', 'echo a\fb ; (# ; git push\necho ok)'],
    ])('finds git after %s', (_name, command) => {
      expect(commandInvokesExecutable(command, GIT)).toBe(true);
    });

    it('ignores git inside a real comment', () => {
      expect(commandInvokesExecutable('echo x # ; git push', GIT)).toBe(false);
      expect(
        detectCommandSubstitution(`echo x # ; ${WRAPPED_SUBSTITUTION}`),
      ).toBe(false);
    });

    // The form feed sends the check to the text scanner, which must still
    // recognize the real comment that follows.
    it('ignores git inside a real comment when the text scanner runs', () => {
      expect(
        commandInvokesExecutable('echo a\fb ; echo ok # ; git push', GIT),
      ).toBe(false);
    });

    it('finds git in a visible command', () => {
      expect(commandInvokesExecutable('echo ok ; git push', GIT)).toBe(true);
    });

    // `<#` starts a block comment only in PowerShell. In bash, it can be part
    // of a parameter expansion pattern.
    it.each<[string, string]>([
      ['a later command', 'echo a\fb ${x%<#} ; git push'],
      ['a later command substitution', 'echo a\fb ${x%<#} "$(git push)"'],
    ])('finds git in %s after <# in a bash pattern', (_name, command) => {
      expect(commandInvokesExecutable(command, GIT)).toBe(true);
    });

    it('detects command substitution in a wrapped command after <# in a bash pattern', () => {
      expect(
        detectCommandSubstitution(`env X=\f\${x%<#} ${WRAPPED_SUBSTITUTION}`),
      ).toBe(true);
    });

    // Bash reads `>\fout` as a redirection to a file named `\fout`.
    it('finds git after a redirection whose target has a form feed', () => {
      expect(commandInvokesExecutable('>\fout git push', GIT)).toBe(true);
    });

    it('detects command substitution in a wrapped command after a redirection whose target has a form feed', () => {
      expect(detectCommandSubstitution(`>\fout ${WRAPPED_SUBSTITUTION}`)).toBe(
        true,
      );
    });
  });

  // `printf` only prints its arguments, so these checks are side-effect free.
  describe.skipIf(process.platform === 'win32')('bash word splitting', () => {
    const bashOutput = (script: string) => {
      const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return result.stdout;
    };

    it('keeps # after a form feed inside the word', () => {
      expect(bashOutput('printf "[%s]" x\f#y')).toBe('[x\f#y]');
    });

    it('keeps an escaped space at the start of a word', () => {
      expect(bashOutput('printf "[%s]" \\ a')).toBe('[ a]');
    });

    it('runs backticks in an unquoted heredoc', () => {
      expect(bashOutput('cat <<EOF\n`echo MARKER`\nEOF')).toBe('MARKER\n');
    });

    it('starts a comment at # after a space', () => {
      expect(bashOutput('printf "[%s]" x #y')).toBe('[x]');
    });

    it('joins words across a line continuation after a form feed', () => {
      expect(bashOutput('printf "[%s]" foo\f\\\nbar')).toBe('[foo\fbar]');
    });

    it('keeps # after an escaped tab inside the word', () => {
      expect(bashOutput('printf "[%s]" x\\\t#y')).toBe('[x\t#y]');
    });

    it('ends the command at a backslash and a Windows line ending', () => {
      expect(bashOutput('echo foo \\\r\necho MARKER')).toBe('foo \r\nMARKER\n');
    });

    it('keeps # after an array in the same word', () => {
      expect(bashOutput('a=(1)#; printf "[%s]" "$a"')).toBe('[(1)#]');
    });

    it('keeps a form feed inside the word', () => {
      expect(bashOutput('printf "[%s]" foo\fbar')).toBe('[foo\fbar]');
    });

    it('keeps a no-break space inside the word', () => {
      expect(bashOutput('printf "[%s]" a\u00a0b')).toBe('[a\u00a0b]');
    });

    it('runs backticks in a quoted parameter expansion', () => {
      expect(bashOutput('unset x; echo "${x:-`echo MARKER`}"')).toBe(
        'MARKER\n',
      );
    });

    it('matches an escaped space in a regular expression as a space', () => {
      expect(
        bashOutput('x="foo bar"; [[ $x =~ foo\\ bar ]] && echo MATCH'),
      ).toBe('MATCH\n');
    });

    it('keeps <# in a parameter expansion pattern', () => {
      expect(bashOutput('x="a<#"; echo "[${x%<#}]" ; echo NEXT')).toBe(
        '[a]\nNEXT\n',
      );
    });

    it('runs a command substitution in single quotes inside a quoted parameter expansion', () => {
      expect(bashOutput('unset x; echo "${x:-\'$(echo MARKER)\'}"')).toBe(
        "'MARKER'\n",
      );
    });

    it('ends a heredoc at a partially quoted delimiter without its quotes', () => {
      expect(bashOutput("cat <<E'OF'\nx\nEOF\necho NEXT")).toBe('x\nNEXT\n');
    });

    it('keeps curly quotes as plain characters', () => {
      expect(bashOutput('printf "[%s]" \u2018a ; echo NEXT')).toBe(
        '[\u2018a]NEXT\n',
      );
    });

    it('does not start a comment at # in an arithmetic command', () => {
      expect(bashOutput('((#)) 2>/dev/null ; echo NEXT')).toBe('NEXT\n');
      expect(bashOutput('(( 1 + (#) )) 2>/dev/null ; echo NEXT')).toBe(
        'NEXT\n',
      );
    });

    it('ends the inner command at a backslash and a Windows line ending in a quoted command substitution', () => {
      expect(bashOutput('echo "$(echo foo \\\r\necho MARKER)"')).toBe(
        'foo \r\nMARKER\n',
      );
    });
  });
});
