# @google/gemini-cli-sdk

The Gemini CLI SDK provides a programmatic interface to interact with Gemini
models and tools.

## Installation

```bash
npm install @google/gemini-cli-sdk
```

## Usage

```typescript
import { GeminiCliAgent } from '@google/gemini-cli-sdk';

async function main() {
  const agent = new GeminiCliAgent({
    instructions: 'You are a helpful assistant.',
  });

  const controller = new AbortController();
  const signal = controller.signal;

  // Stream responses from the agent
  const stream = agent.sendStream('Why is the sky blue?', signal);

  for await (const chunk of stream) {
    if (chunk.type === 'content') {
      process.stdout.write(chunk.value.text || '');
    }
  }
}

main().catch(console.error);
```

## Session lifecycle

Sessions are cheap to create: the underlying core configuration and its
process-wide event listeners are only created when the session is initialized,
either explicitly with `session.initialize()` or implicitly by the first
`sendStream()` call. Call `await session.close()` when you are finished with a
session to release those listeners and any background services it owns.
`close()` is idempotent and safe to call before initialization.
