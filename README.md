# Claude Realtime Chat

Voice-native conversation with [Claude Code](https://docs.anthropic.com/en/docs/claude-code) via OpenAI's Realtime API.

Speak naturally and get audio responses — coding tasks are delegated to Claude Code CLI for the best of both worlds: natural voice conversation + Claude's coding capabilities.

## Architecture

```
Microphone → OpenAI Realtime API (WebSocket, GPT-4o) → Speaker
                    ↕ (function calls)
              claude -p CLI (coding tasks)
```

## Prerequisites

- **macOS** (uses `afplay` for audio playback and `avfoundation` for mic capture)
- **Node.js 20+** — `brew install node`
- **ffmpeg** — `brew install ffmpeg` (microphone capture)
- **Claude Code CLI** — `npm install -g @anthropic-ai/claude-code`
- **OpenAI API key** with Realtime API access

## Quick Start

```bash
# Clone
git clone https://github.com/Gazellia/claude-realtime-chat.git
cd claude-realtime-chat

# Install dependencies
npm install

# Set your OpenAI API key
cp .env.example .env
# Edit .env and add your key

# Run from any project directory
cd ~/your-project
/path/to/claude-realtime-chat/start.sh
```

## Usage

### From any project directory
```bash
~/claude-realtime-chat/start.sh
```

The bridge automatically:
- Uses your **current directory** as the working directory for Claude Code
- Shows Claude Code sessions scoped to the current project
- Loads `.env` from the current directory for API keys

### Session management
```bash
./start.sh                    # Interactive session picker
./start.sh --continue         # Continue most recent session
./start.sh --resume <id>      # Resume a specific session
```

### Install as Claude Code slash command
```bash
mkdir -p ~/.claude/commands
cat > ~/.claude/commands/realtime.md << 'CMD'
Launch OpenAI Realtime voice mode with Claude Code integration. Run: node ~/claude-realtime-chat/bridge.mjs
CMD
```

Then use `/realtime` from within Claude Code.

## How It Works

1. Connects to OpenAI's Realtime API via WebSocket
2. Captures microphone audio (PCM 16-bit, 24kHz mono via ffmpeg)
3. Streams audio to GPT-4o which processes it natively (no STT step)
4. GPT-4o responds with audio streamed back and played through speakers
5. Coding requests trigger the `run_claude_code` function tool
6. The bridge spawns `claude -p` with your request
7. Claude Code results are sent back to GPT-4o
8. GPT-4o summarizes the results conversationally in audio

## Configuration

| Env var | Description | Default |
|---------|-------------|---------|
| `OPENAI_API_KEY` | OpenAI API key (required) | — |
| `MIC_DEVICE` | Audio input device index | `0` |
| `VOICE_CWD` | Override working directory | Current directory |

### Finding your microphone device index

```bash
ffmpeg -f avfoundation -list_devices true -i "" 2>&1 | grep "audio"
```

## Cost Estimate

OpenAI Realtime API pricing:
- Audio input: ~$0.06/min
- Audio output: ~$0.24/min
- Typical 30-min session: ~$9

Claude Code usage is billed through your existing Anthropic subscription or API key.

## Troubleshooting

- **No audio input**: Check microphone permissions in System Settings → Privacy → Microphone
- **ffmpeg errors**: Ensure ffmpeg is installed: `brew install ffmpeg`
- **API key error**: Check `OPENAI_API_KEY` is set in `.env` or environment
- **Claude Code not found**: Install globally: `npm install -g @anthropic-ai/claude-code`
- **Permission denied on start.sh**: Run `chmod +x start.sh`
- **Wrong sessions showing**: The session picker scopes to your current working directory — make sure you launch from the right project

## License

MIT
